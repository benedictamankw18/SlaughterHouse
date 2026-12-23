const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const Module = require('node:module');
const { Pool } = require('pg');
const express = require('express');
const cors = require('cors');
const { applyMigrations } = require('../services/migrations');
const { runInTransaction } = require('../services/transaction');
const { configureRequestBodyParsing } = require('../middleware/request-body');
const { requestValidation, sendError } = require('../middleware/validate');
const { isAllowedOrigin } = require('../services/cors-origin');
const { DEFAULT_LICENSE_RIGHTS } = require('../services/license-rights');
const storage = require('../services/storage');
const { summarizeResult, toPostgresQuery, withReturningId } = require('../services/postgres');
const { encryptSecret, generateTotpSecret } = require('../services/admin-mfa');
const { clearSuggestionCache } = require('../services/fx');

// The FX suggestion routes call the public rate service. Keep integration tests
// deterministic and offline-safe by answering only that URL; every other fetch
// (including requests to the in-process test server) keeps using the real one.
const realFetch = globalThis.fetch;
const SUGGESTION_SERVICE_URL = 'https://open.er-api.com/v6/latest/USD';
const SUGGESTION_SERVICE_PAYLOAD = {
  result: 'success',
  rates: { GHS: 12, USD: 1, NGN: 1500, GBP: 0.8, EUR: 0.9 }
};

test.before(() => {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url;
    if (url === SUGGESTION_SERVICE_URL) {
      return new Response(JSON.stringify(SUGGESTION_SERVICE_PAYLOAD), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return realFetch(input, init);
  };
});

test.after(() => {
  globalThis.fetch = realFetch;
});

const TEST_SCHEMA = 'slaughterhouse_route_test';
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const routeFiles = [
  'auth',
  'public',
  'admin',
  'requests',
  'bookings',
  'payments',
  'downloads',
  'certificates',
  'cart'
];

function assertSafeTestDatabase(connectionString) {
  const url = new URL(connectionString);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol), 'TEST_DATABASE_URL must use a PostgreSQL protocol.');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(url.hostname), 'Integration tests are restricted to a local PostgreSQL server.');
  assert.equal(decodeURIComponent(url.pathname.slice(1)), TEST_SCHEMA, `Integration tests may only clear the ${TEST_SCHEMA} schema.`);
  return url;
}

function createDatabaseAdapter(pool, promisePool) {
  return {
    run(query, parameters = [], callback) {
      if (typeof parameters === 'function') {
        callback = parameters;
        parameters = [];
      }
      const operation = promisePool.execute(query, parameters).then(([result]) => {
        const summary = { lastID: result.insertId, changes: result.affectedRows };
        callback?.call(summary, null, result);
        return summary;
      }, error => {
        if (callback) {
          callback(error);
          return { lastID: undefined, changes: 0 };
        }
        throw error;
      });
      return operation;
    },
    get(query, parameters = [], callback) {
      if (typeof parameters === 'function') {
        callback = parameters;
        parameters = [];
      }
      const operation = promisePool.execute(query, parameters).then(([rows]) => rows?.[0]);
      if (callback) operation.then(row => callback(null, row), callback);
      return operation;
    },
    all(query, parameters = [], callback) {
      if (typeof parameters === 'function') {
        callback = parameters;
        parameters = [];
      }
      const operation = promisePool.execute(query, parameters).then(([rows]) => rows);
      if (callback) operation.then(rows => callback(null, rows), callback);
      return operation;
    },
    async transaction(callback) {
      const connection = await pool.connect();
      try {
        return await runInTransaction(connection, callback);
      } finally {
        connection.release();
      }
    }
  };
}

async function clearTestTables(pool) {
  const { rows: tables } = await pool.query(
    'SELECT tablename FROM pg_tables WHERE schemaname = current_schema()'
  );
  const names = tables
    .map(row => row.tablename)
    .filter(name => !['schema_migrations', 'settings', 'license_rights', 'license_definition_status', 'stream_releases', 'license_purchase_counter'].includes(name));
  if (!names.length) return;
  const tablesToClear = names.map(name => `"${String(name).replace(/"/g, '""')}"`).join(', ');
  await pool.query(`TRUNCATE TABLE ${tablesToClear} RESTART IDENTITY CASCADE`);
}

function createPromisePoolAdapter(pool) {
  return {
    async execute(query, parameters = []) {
      const result = await pool.query(toPostgresQuery(withReturningId(query)), parameters);
      if (/^\s*(SELECT|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query)) {
        return [result.rows, result.fields];
      }
      return [summarizeResult(result), result.fields];
    }
  };
}

test('PostgreSQL adapter exposes rows from INSERT RETURNING queries', async () => {
  const expected = { request_count: 1, retry_after_seconds: 0 };
  const adapter = createPromisePoolAdapter({
    async query() {
      return { rows: [expected], fields: [] };
    }
  });

  const [rows] = await adapter.execute(
    'INSERT INTO rate_limit_buckets (bucket_key) VALUES (?) RETURNING request_count, retry_after_seconds',
    ['a'.repeat(64)]
  );
  assert.deepEqual(rows, [expected]);
});

function testConfig() {
  return {
    port: 3000,
    isProduction: false,
    frontendOrigin: 'http://localhost:5500',
    frontendOrigins: ['http://localhost:5500'],
    trustProxy: false,
    apiPublicUrl: 'http://localhost:3000',
    paymentCallbackUrl: new URL('http://localhost:5500/payment-success.html'),
    databaseConfigured: true,
    emailApiKey: null,
    emailFrom: null,
    uploadDirectory: path.join(__dirname, '..', 'data', 'uploads'),
    certificateDirectory: path.join(__dirname, '..', 'data', 'certificates'),
    certificateSigningSecret: 'integration-certificate-secret-32-bytes',
    paystackSecretKey: 'integration-only-not-a-real-paystack-key',
    downloadSigningSecret: 'integration-download-secret-32-bytes',
    sessionDurationMs: 60 * 60 * 1000,
    adminMfaEncryptionKey: 'integration-admin-mfa-encryption-key-32-bytes',
    sessionCookieNames: { customer: 'customer_session', admin: 'admin_session' },
    secureCookies: false,
    bookingServiceLabels: {
      mixtape: 'Mixtape',
      'full-production': 'Full production',
      'beat-production': 'Beat production',
      'adverts-promos': 'Adverts and promos',
      'ep-album': 'EP / Album'
    },
    beatRequestLicenseLabels: {
      basic: 'Basic',
      premium: 'Premium',
      unlimited: 'Unlimited',
      exclusive: 'Exclusive'
    }
  };
}

function csrfTokenForSession(token) {
  return crypto.createHmac('sha256', token).update('ultbigboy-csrf-v1').digest('hex');
}

function sessionHeaders(token, role) {
  const cookieName = role === 'customer' ? 'customer_session' : 'admin_session';
  return {
    Cookie: `${cookieName}=${token}`,
    'X-CSRF-Token': csrfTokenForSession(token),
    Connection: 'close'
  };
}

function loadRouteRouters(database) {
  const databaseId = require.resolve('../database');
  const configId = require.resolve('../config');
  const loggerId = require.resolve('../services/logger');
  const originals = new Map([
    [databaseId, require.cache[databaseId]],
    [configId, require.cache[configId]],
    [loggerId, require.cache[loggerId]]
  ]);
  const databaseModule = new Module(databaseId);
  databaseModule.filename = databaseId;
  databaseModule.loaded = true;
  databaseModule.exports = database;
  require.cache[databaseId] = databaseModule;

  const configModule = new Module(configId);
  configModule.filename = configId;
  configModule.loaded = true;
  configModule.exports = testConfig();
  require.cache[configId] = configModule;

  const loggerModule = new Module(loggerId);
  loggerModule.filename = loggerId;
  loggerModule.loaded = true;
  loggerModule.exports = { debug() {}, error() {}, info() {}, warn() {} };
  require.cache[loggerId] = loggerModule;

  // These modules capture the injected database when they are first required.
  // Drop them so a second mount in the same process cannot keep using the
  // previous (already closed) pool.
  for (const modulePath of ['../session-store', '../services/rate-limit']) {
    const id = require.resolve(modulePath);
    originals.set(id, require.cache[id]);
    delete require.cache[id];
  }

  const routeModules = routeFiles.map(name => {
    const id = require.resolve(`../routes/${name}`);
    originals.set(id, require.cache[id]);
    delete require.cache[id];
    return { id, router: require(id) };
  });

  return {
    routeModules,
    restore() {
      for (const { id } of routeModules) delete require.cache[id];
      for (const [id, original] of originals) {
        if (original) require.cache[id] = original;
        else delete require.cache[id];
      }
    }
  };
}

function routeCases(routeModules) {
  const cases = [];
  for (const { id, router } of routeModules) {
    for (const layer of router.stack) {
      if (!layer.route) continue;
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      const methods = Object.keys(layer.route.methods).filter(method => !['head', 'options'].includes(method));
      for (const routePath of paths) {
        assert.equal(typeof routePath, 'string', `Route paths must be strings in ${path.basename(id)}.`);
        for (const method of methods) cases.push({ file: path.basename(id), method, path: routePath });
      }
    }
  }
  assert.ok(cases.length > 0, 'At least one route must be registered for integration coverage.');
  return cases;
}

function requestPath(routePath, method, routeFixtures = {}) {
  if (method === 'get' && ['/admin/reports', '/admin/reports.csv'].includes(routePath)) {
    return `/api${routePath}?from=2026-01-01&to=2026-01-31`;
  }
  if (method === 'delete' && routePath === '/admin/stream-releases/:id') {
    return '/api/admin/stream-releases/2147483647';
  }
  const concretePath = routePath.replace(/:([A-Za-z0-9_]+)(?:\([^)]*\))?\??/g, (_, name) => {
    if (routeFixtures[name] !== undefined) return String(routeFixtures[name]);
    if (name === 'filename') return 'missing-integration-file.wav';
    if (name === 'reference') return 'UBB-INTEGRATION-NOT-FOUND';
    if (name === 'token') return 'invalid-integration-token';
    if (name === 'type') return 'basic';
    return '1';
  });
  return `/api${concretePath.startsWith('/') ? concretePath : `/${concretePath}`}`;
}

function mountIntegrationApp(routeModules, database, config) {
  const app = express();
  const { requestContext } = require('../middleware/request-context');
  const { securityHeaders } = require('../middleware/security-headers');
  const { createCsrfProtection } = require('../middleware/csrf');

  app.use(requestContext);
  app.use(securityHeaders);
  app.use(cors({
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Request-ID', 'X-Cart-Id'],
    exposedHeaders: ['X-Request-ID'],
    maxAge: 600,
    origin(origin, callback) {
      if (isAllowedOrigin(origin, config.frontendOrigins, true)) return callback(null, true);
      return callback(new Error('Origin is not allowed.'));
    }
  }));
  configureRequestBodyParsing(app);
  app.use(requestValidation);
  app.use(createCsrfProtection({ database, config }));
  app.disable('x-powered-by');
  for (const { router } of routeModules) app.use('/api', router);
  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    if (error?.type === 'entity.parse.failed') {
      return sendError(response, 400, 'The JSON request body could not be parsed.', { code: 'INVALID_JSON' });
    }
    if (error?.type === 'entity.too.large') {
      return sendError(response, 413, 'Request payload is too large.', { code: 'PAYLOAD_TOO_LARGE' });
    }
    response.status(500).json({ error: 'Unexpected integration-test error.' });
  });
  return app;
}

async function postSignedWebhook(baseUrl, event, secret) {
  const rawBody = JSON.stringify(event);
  const signature = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  const response = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-paystack-signature': signature,
      Connection: 'close'
    },
    body: rawBody
  });
  return { status: response.status, body: await response.json() };
}

async function insertPaidOrderCandidate(pool, { reference, amount, item }) {
  await pool.execute(
    'INSERT INTO orders (reference, customer_name, customer_email, amount, currency, items_json) VALUES (?, ?, ?, ?, ?, ?)',
    [reference, 'Integration Customer', 'integration-customer@example.test', amount, 'GHS', JSON.stringify([item])]
  );
}

async function seedSessions(pool) {
  const users = [
    { name: 'Integration Customer', email: 'integration-customer@example.test', role: 'customer' },
    { name: 'Integration Admin', email: 'integration-admin@example.test', role: 'super_admin' }
  ];
  const sessions = { logoutTokens: {} };
  for (const user of users) {
    const [result] = await pool.execute(
      `INSERT INTO users (
        name, email, first_name, last_name, phone, role, password_hash,
        email_verified_at, admin_mfa_secret, admin_mfa_enabled_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)`,
      [
        user.name,
        user.email,
        user.name.split(' ')[1],
        user.role,
        user.role === 'customer' ? '+233240000001' : '+233240000002',
        user.role,
        'integration-test-hash',
        user.role === 'super_admin' ? encryptSecret(generateTotpSecret(), 'integration-admin-mfa-encryption-key-32-bytes') : null,
        user.role === 'super_admin' ? new Date() : null
      ]
    );
    const token = crypto.randomBytes(32).toString('hex');
    const csrfToken = csrfTokenForSession(token);
    await pool.execute(
      'INSERT INTO user_sessions (user_id, token_hash, csrf_token_hash, role, expires_at) VALUES (?, ?, ?, ?, ?)',
      [result.insertId, crypto.createHash('sha256').update(token).digest('hex'), crypto.createHash('sha256').update(csrfToken).digest('hex'), user.role, new Date(Date.now() + 60 * 60 * 1000)]
    );
    sessions[user.role] = token;
    sessions.csrfTokens ||= {};
    sessions.csrfTokens[user.role] = csrfToken;
    const logoutToken = crypto.randomBytes(32).toString('hex');
    const logoutCsrfToken = csrfTokenForSession(logoutToken);
    await pool.execute(
      'INSERT INTO user_sessions (user_id, token_hash, csrf_token_hash, role, expires_at) VALUES (?, ?, ?, ?, ?)',
      [result.insertId, crypto.createHash('sha256').update(logoutToken).digest('hex'), crypto.createHash('sha256').update(logoutCsrfToken).digest('hex'), user.role, new Date(Date.now() + 60 * 60 * 1000)]
    );
    sessions.logoutTokens[user.role] = logoutToken;
    sessions.csrfTokens[`logout:${user.role}`] = logoutCsrfToken;
  }
  return sessions;
}

async function seedSettings(pool) {
  const settings = [
    ['booking_fee_mixtape_ghs', '700'],
    ['booking_fee_full_production_ghs', '1000'],
    ['booking_fee_beat_production_ghs', '500'],
    ['booking_fee_adverts_promos_ghs', '1000'],
    ['booking_ep_album_discount_percent', '20'],
    ['beat_request_license_basic_ghs', '500'],
    ['beat_request_license_premium_ghs', '1000'],
    ['beat_request_license_unlimited_ghs', '2000'],
    ['beat_request_license_exclusive_ghs', '4700'],
    ['beat_default_basic_usd', '25'],
    ['beat_default_premium_usd', '45'],
    ['beat_default_unlimited_usd', '150'],
    ['beat_default_exclusive_usd', '420'],
    ['usd_to_ghs_rate', '10']
  ];
  for (const [key, value] of settings) {
    await pool.execute(
      'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = CURRENT_TIMESTAMP',
      [key, value]
    );
  }
  await pool.execute(
    `INSERT INTO license_purchase_counter (id, count) VALUES (1, 0)
     ON CONFLICT (id) DO UPDATE SET count = 0`
  );
}

async function invokeRoute(baseUrl, route, sessions, routeFixtures) {
  const methodsWithBody = new Set(['post', 'put', 'patch']);
  const requestBody = methodsWithBody.has(route.method) ? '{}' : undefined;
  const url = `${baseUrl}${requestPath(route.path, route.method, routeFixtures)}`;
  const logoutRole = route.path.startsWith('/admin/') ? 'super_admin' : 'customer';
  const candidates = route.path.endsWith('/logout')
    ? [null, { token: sessions.logoutTokens[logoutRole], role: logoutRole }]
    : [null, { token: sessions.customer, role: 'customer' }, { token: sessions.super_admin, role: 'super_admin' }];
  let response;
  let responseText;

  for (const candidate of candidates) {
    response = await fetch(url, {
      method: route.method.toUpperCase(),
      headers: {
        ...(requestBody === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(candidate ? sessionHeaders(candidate.token, candidate.role) : { Connection: 'close' })
      },
      body: requestBody
    });
    responseText = await response.text();
    if (![401, 403].includes(response.status)) break;
  }
  return { response, responseText, url };
}

test('all registered API route methods execute against an isolated PostgreSQL test database', {
  skip: !testDatabaseUrl && 'Set TEST_DATABASE_URL to the dedicated local slaughterhouse_route_test database.'
}, async t => {
  assertSafeTestDatabase(testDatabaseUrl);
  const pool = new Pool({ connectionString: testDatabaseUrl });
  const promisePool = createPromisePoolAdapter(pool);
  let loaded;
  let server;
  try {
    await applyMigrations(pool);
    await clearTestTables(pool);
    await seedSettings(promisePool);
    const database = createDatabaseAdapter(pool, promisePool);
    const config = testConfig();
    loaded = loadRouteRouters(database);
    const routes = routeCases(loaded.routeModules).sort((left, right) =>
      Number(left.path.endsWith('/logout')) - Number(right.path.endsWith('/logout')));
    t.diagnostic(`Exercising ${routes.length} registered API route methods against PostgreSQL.`);
    const [routeBeat] = await promisePool.execute(
      `INSERT INTO beats (title, catalog_status) VALUES (?, 'published')`,
      [`Integration route beat ${crypto.randomUUID()}`]
    );
    const routeFixtures = { beatId: routeBeat.insertId };
    const sessions = await seedSessions(promisePool);
    const app = mountIntegrationApp(loaded.routeModules, database, config);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const failures = [];

    for (const route of routes) {
      const { response, responseText, url } = await invokeRoute(baseUrl, route, sessions, routeFixtures);
      const contentType = response.headers.get('content-type') || '';
      if (response.status >= 500) {
        failures.push(`${route.method.toUpperCase()} ${url}: ${response.status} ${responseText.slice(0, 250)}`);
      } else if (response.status === 404 && contentType.includes('text/html')) {
        failures.push(`${route.method.toUpperCase()} ${url}: route was not reached`);
      }
    }

    assert.deepEqual(failures, [], `${routes.length} route methods were exercised; failures:\n${failures.join('\n')}`);

    const coverFile = `cover-integration-${crypto.randomBytes(6).toString('hex')}.webp`;
    const previewFile = `preview-integration-${crypto.randomBytes(6).toString('hex')}.mp3`;
    const [beatInsert] = await promisePool.execute(
      `INSERT INTO beats (title, cover_art, preview_file, preview_duration_seconds, catalog_status)
       VALUES (?, ?, ?, ?, 'published')`,
      [`Integration cover ${crypto.randomUUID()}`, coverFile, previewFile, 30]
    );
    const beatsResponse = await fetch(`${baseUrl}/api/beats`);
    assert.equal(beatsResponse.status, 200);
    const { beats } = await beatsResponse.json();
    const publicBeat = beats.find(beat => beat.id === beatInsert.insertId);
    assert.ok(publicBeat, 'The newly published beat appears in the customer catalog.');
    assert.equal(publicBeat.coverArt, coverFile, 'Beat cover art uses the frontend camelCase field.');
    assert.equal(publicBeat.previewFile, previewFile, 'Beat preview file uses the frontend camelCase field.');
    assert.equal(publicBeat.previewDurationSeconds, 30, 'Beat preview duration uses the frontend camelCase field.');
    assert.equal(publicBeat.previewUrl, `http://localhost:3000/api/uploads/${previewFile}`);

    const beatDetailsResponse = await fetch(`${baseUrl}/api/beats/${beatInsert.insertId}`);
    assert.equal(beatDetailsResponse.status, 200);
    const { beat: publicBeatDetails } = await beatDetailsResponse.json();
    assert.equal(publicBeatDetails.coverArt, coverFile);
    assert.equal(publicBeatDetails.previewFile, previewFile);

    const staffResponse = await fetch(`${baseUrl}/api/admin/staff`, {
      headers: sessionHeaders(sessions.super_admin, 'super_admin')
    });
    assert.equal(staffResponse.status, 200, 'Staff accounts can be listed by a super-admin.');
    const { staff } = await staffResponse.json();
    assert.equal(staff[0]?.role, 'super_admin', 'Super-admin accounts appear first in the staff list.');

    const profileResponse = await fetch(`${baseUrl}/api/auth/profile`, {
      headers: sessionHeaders(sessions.customer, 'customer')
    });
    assert.equal(profileResponse.status, 200, 'Verified customers retain access to their profile.');

    const [{ id: customerId }] = await promisePool.execute(
      'SELECT id FROM users WHERE email = ?',
      ['integration-customer@example.test']
    ).then(([rows]) => rows);
    const downloadCustomerToken = crypto.randomBytes(32).toString('hex');
    const downloadCustomerTokenHash = crypto.createHash('sha256').update(downloadCustomerToken).digest('hex');
    const downloadCustomerCsrfToken = csrfTokenForSession(downloadCustomerToken);
    await promisePool.execute(
      'INSERT INTO user_sessions (user_id, token_hash, csrf_token_hash, role, expires_at) VALUES (?, ?, ?, ?, ?)',
      [customerId, downloadCustomerTokenHash, crypto.createHash('sha256').update(downloadCustomerCsrfToken).digest('hex'), 'customer', new Date(Date.now() + 60 * 60 * 1000)]
    );
    const downloadFile = `integration-download-${crypto.randomBytes(6).toString('hex')}.mp3`;
    const downloadReferences = {
      paid: `UBB-INTEGRATION-DOWNLOAD-PAID-${crypto.randomBytes(4).toString('hex')}`,
      legacy: `UBB-INTEGRATION-DOWNLOAD-LEGACY-${crypto.randomBytes(4).toString('hex')}`,
      pending: `UBB-INTEGRATION-DOWNLOAD-PENDING-${crypto.randomBytes(4).toString('hex')}`,
      partial: `UBB-INTEGRATION-DOWNLOAD-PARTIAL-${crypto.randomBytes(4).toString('hex')}`,
      expired: `UBB-INTEGRATION-DOWNLOAD-EXPIRED-${crypto.randomBytes(4).toString('hex')}`
    };
    let downloadBeatId;
    let otherCustomerId;
    let storedDownload;
    const downloadOrderIds = [];
    try {
      const [beatResult] = await promisePool.execute(
        `INSERT INTO beats (title, mp3_file, basic_price, catalog_status)
         VALUES (?, ?, ?, 'published')`,
        [`Integration download beat ${crypto.randomUUID()}`, downloadFile, 1]
      );
      downloadBeatId = beatResult.insertId;
      storedDownload = await storage.save(Buffer.from('integration audio bytes'), { area: 'uploads', key: downloadFile });
      const downloadItem = { type: 'beat', productId: downloadBeatId, name: 'Integration download beat', license: 'basic' };
      for (const [key, reference] of Object.entries(downloadReferences)) {
        const status = key === 'pending' ? 'pending' : key === 'partial' ? 'partially_refunded' : 'paid';
        const [orderResult] = await promisePool.execute(
          'INSERT INTO orders (reference, customer_name, customer_email, amount, currency, items_json, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [reference, 'Integration Customer', 'integration-customer@example.test', 1, 'GHS', JSON.stringify([downloadItem]), status]
        );
        downloadOrderIds.push(orderResult.insertId);
        const expirySql = key === 'legacy' ? 'NULL' : key === 'expired' ? "CURRENT_TIMESTAMP - INTERVAL '1 second'" : "CURRENT_TIMESTAMP + INTERVAL '1 day'";
        await promisePool.execute(
          `INSERT INTO licenses (user_id, beat_id, order_id, license_type, rights_json, expires_at)
           VALUES (?, ?, ?, 'basic', ?, ${expirySql})`,
          [customerId, downloadBeatId, orderResult.insertId, JSON.stringify(DEFAULT_LICENSE_RIGHTS.basic)]
        );
      }

      const [otherCustomerResult] = await promisePool.execute(
        `INSERT INTO users (name, email, role, password_hash)
         VALUES (?, ?, 'customer', ?)`,
        ['Other Integration Customer', `other-${crypto.randomUUID()}@example.test`, 'integration-test-hash']
      );
      otherCustomerId = otherCustomerResult.insertId;
      const otherCustomerToken = crypto.randomBytes(32).toString('hex');
      await promisePool.execute(
        'INSERT INTO user_sessions (user_id, token_hash, csrf_token_hash, role, expires_at) VALUES (?, ?, ?, ?, ?)',
        [otherCustomerId, crypto.createHash('sha256').update(otherCustomerToken).digest('hex'), crypto.createHash('sha256').update(csrfTokenForSession(otherCustomerToken)).digest('hex'), 'customer', new Date(Date.now() + 60 * 60 * 1000)]
      );

      const customerLicensesResponse = await fetch(`${baseUrl}/api/customer/licenses`, {
        headers: sessionHeaders(downloadCustomerToken, 'customer')
      });
      const customerLicensesBody = await customerLicensesResponse.json();
      assert.equal(customerLicensesResponse.status, 200, `A customer can view active and expired paid licenses: ${customerLicensesBody.error || ''}`);
      const { licenses: customerLicenses } = customerLicensesBody;
      const activeLicense = customerLicenses.find(license => license.order_reference === downloadReferences.paid);
      const legacyLicense = customerLicenses.find(license => license.order_reference === downloadReferences.legacy);
      const expiredLicense = customerLicenses.find(license => license.order_reference === downloadReferences.expired);
      assert.ok(activeLicense?.expires_at, 'License records include their expiry date.');
      assert.ok(activeLicense.downloads.some(file => file.format === 'MP3'), 'Customers can obtain fresh download links throughout the license term.');
      assert.equal(legacyLicense.expires_at, null, 'Existing licenses without an expiry keep their original duration.');
      assert.equal(legacyLicense.certificate_status, 'valid', 'Existing licenses without an expiry remain valid.');
      assert.ok(legacyLicense.downloads.some(file => file.format === 'MP3'), 'Existing licenses without an expiry retain download access.');
      assert.equal(expiredLicense.certificate_status, 'expired', 'Expired licenses are identified in the account.');
      assert.deepEqual(expiredLicense.downloads, [], 'Expired licenses do not receive download links.');

      const { createDownloadToken } = require('../services/downloads');
      const requestDownload = (reference, token, sessionToken = downloadCustomerToken) => fetch(
        `${baseUrl}/api/orders/${reference}/downloads/${downloadBeatId}?license=basic&format=mp3&token=${encodeURIComponent(token)}`,
        { headers: sessionHeaders(sessionToken, 'customer') }
      );
      for (const key of ['pending', 'partial', 'expired']) {
        const token = createDownloadToken(downloadReferences[key], downloadBeatId, 'basic', 'mp3');
        const response = await requestDownload(downloadReferences[key], token);
        assert.equal(response.status, 403, `${key} orders and expired licenses cannot download files.`);
      }

      const paidToken = createDownloadToken(downloadReferences.paid, downloadBeatId, 'basic', 'mp3');
      const otherAccountResponse = await requestDownload(downloadReferences.paid, paidToken, otherCustomerToken);
      assert.equal(otherAccountResponse.status, 403, 'A different customer account cannot use a paid order download.');
      const paidDownload = await requestDownload(downloadReferences.paid, paidToken);
      assert.equal(paidDownload.status, 200, 'A fully paid, unexpired license can download its included file.');
      assert.equal(await paidDownload.text(), 'integration audio bytes');
      const legacyToken = createDownloadToken(downloadReferences.legacy, downloadBeatId, 'basic', 'mp3');
      const legacyDownload = await requestDownload(downloadReferences.legacy, legacyToken);
      assert.equal(legacyDownload.status, 200, 'A fully paid legacy license without an expiry retains download access.');
    } finally {
      await promisePool.execute('DELETE FROM user_sessions WHERE token_hash = ?', [downloadCustomerTokenHash]);
      if (downloadBeatId) {
        const orderPlaceholders = downloadOrderIds.map(() => '?').join(', ');
        if (downloadOrderIds.length) {
          await promisePool.execute(
            `DELETE FROM license_certificate_history WHERE certificate_id IN
             (SELECT id FROM license_certificates WHERE order_id IN (${orderPlaceholders}))`,
            downloadOrderIds
          );
          await promisePool.execute(`DELETE FROM license_certificates WHERE order_id IN (${orderPlaceholders})`, downloadOrderIds);
        }
        await promisePool.execute('DELETE FROM licenses WHERE beat_id = ?', [downloadBeatId]);
        await promisePool.execute('DELETE FROM orders WHERE reference = ANY(?)', [Object.values(downloadReferences)]);
        await promisePool.execute('DELETE FROM beats WHERE id = ?', [downloadBeatId]);
      }
      if (otherCustomerId) await promisePool.execute('DELETE FROM users WHERE id = ?', [otherCustomerId]);
      if (storedDownload) await storage.delete(downloadFile, { area: 'uploads' });
    }

    const [adminUsers] = await promisePool.execute(
      'SELECT id FROM users WHERE email = ? AND role = ?',
      ['integration-admin@example.test', 'super_admin']
    );
    const streamReleaseAdminToken = crypto.randomBytes(32).toString('hex');
    const streamReleaseAdminCsrfToken = csrfTokenForSession(streamReleaseAdminToken);
    await promisePool.execute(
      'INSERT INTO user_sessions (user_id, token_hash, csrf_token_hash, role, expires_at) VALUES (?, ?, ?, ?, ?)',
      [adminUsers[0].id, crypto.createHash('sha256').update(streamReleaseAdminToken).digest('hex'), crypto.createHash('sha256').update(streamReleaseAdminCsrfToken).digest('hex'), 'super_admin', new Date(Date.now() + 60 * 60 * 1000)]
    );
    const streamReleaseTitle = `Integration stream release ${crypto.randomUUID()}`;
    let streamReleaseId;
    const adminRequest = (route, method, body) => fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        ...sessionHeaders(streamReleaseAdminToken, 'super_admin'),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const streamReleasePayload = {
      title: streamReleaseTitle,
      artist: 'Integration Artist',
      credits: ['Producer: Integration'],
      coverUrl: 'Images/integration-cover.jpg',
      links: [{ platform: 'Spotify', url: 'https://open.spotify.com/track/integration', label: 'Listen on Spotify' }]
    };
    try {
      let response = await adminRequest('/api/admin/stream-releases', 'POST', streamReleasePayload);
      assert.equal(response.status, 201, 'A stream release can be created.');
      streamReleaseId = (await response.json()).id;

      response = await adminRequest(`/api/admin/stream-releases/${streamReleaseId}`, 'PATCH', {
        ...streamReleasePayload,
        title: `${streamReleaseTitle} updated`,
        artist: 'Updated Integration Artist'
      });
      assert.equal(response.status, 200, 'A stream release can be updated.');

      response = await adminRequest(`/api/admin/stream-releases/${streamReleaseId}/status`, 'PATCH', { status: 'published' });
      assert.equal(response.status, 200, 'A stream release can be activated.');
      response = await fetch(`${baseUrl}/api/stream-releases`);
      let publicReleases = await response.json();
      const publicRelease = publicReleases.releases.find(release => release.id === streamReleaseId);
      assert.ok(publicRelease, 'An activated release appears publicly.');
      assert.equal(publicRelease.coverUrl, streamReleasePayload.coverUrl);
      assert.deepEqual(publicRelease.credits, streamReleasePayload.credits);
      assert.deepEqual(publicRelease.links, streamReleasePayload.links);

      response = await adminRequest(`/api/admin/stream-releases/${streamReleaseId}/status`, 'PATCH', { status: 'unpublished' });
      assert.equal(response.status, 200, 'A stream release can be deactivated.');
      response = await fetch(`${baseUrl}/api/stream-releases`);
      publicReleases = await response.json();
      assert.ok(!publicReleases.releases.some(release => release.id === streamReleaseId), 'A deactivated release is hidden publicly.');

      response = await adminRequest(`/api/admin/stream-releases/${streamReleaseId}`, 'DELETE');
      assert.equal(response.status, 200, 'A stream release can be deleted.');
      streamReleaseId = null;
    } finally {
      if (streamReleaseId) await adminRequest(`/api/admin/stream-releases/${streamReleaseId}`, 'DELETE');
    }

    const bookingReferences = ['UBB-CONCURRENT-BOOKING-A', 'UBB-CONCURRENT-BOOKING-B'];
    await promisePool.execute(
      `INSERT INTO booking_availability (slot_date, start_time, end_time, status)
       VALUES (?, ?, ?::time + INTERVAL '2 hours 20 minutes', 'available')
       ON CONFLICT (slot_date, start_time) DO UPDATE SET status = 'available', booking_id = NULL`,
      ['2030-01-08', '11:00', '11:00']
    );
    await promisePool.execute(
      `INSERT INTO booking_availability (slot_date, start_time, end_time, status)
       VALUES (?, ?, ?::time + INTERVAL '2 hours 20 minutes', 'available')
       ON CONFLICT (slot_date, start_time) DO UPDATE SET status = 'available', booking_id = NULL`,
      ['2030-01-09', '11:00', '11:00']
    );
    const bookingItem = {
      type: 'booking',
      name: 'Mixtape',
      service: 'mixtape',
      feeGhs: 700,
      booking: {
        name: 'Integration Customer',
        email: 'integration-customer@example.test',
        phone: '+233240000001',
        artistCount: 1,
        timezone: 'Africa/Accra',
        durationMinutes: 140,
        sessionSlots: [{ date: '2030-01-08', time: '11:00' }],
        details: 'Concurrent booking integration test'
      }
    };
    for (const reference of bookingReferences) {
      await insertPaidOrderCandidate(promisePool, { reference, amount: 700, item: bookingItem });
    }
    await promisePool.execute(
      `UPDATE booking_availability
       SET status = 'reserved', booking_order_reference = ?, hold_expires_at = CURRENT_TIMESTAMP + INTERVAL '30 minutes'
       WHERE slot_date = ? AND start_time = ?`,
      [bookingReferences[0], '2030-01-08', '11:00']
    );
    const bookingResults = await Promise.all(bookingReferences.map(reference => postSignedWebhook(baseUrl, {
      event: 'charge.success',
      data: { reference, status: 'success', amount: 70000, currency: 'GHS' }
    }, config.paystackSecretKey)));
    assert.ok(bookingResults.every(result => result.status === 200), 'Both booking webhook deliveries are acknowledged.');
    assert.equal(bookingResults.filter(result => result.body.conflict === 'booking_slot_unavailable').length, 1);
    assert.equal(bookingResults.filter(result => result.body.received === true && !result.body.conflict).length, 1);
    const [bookingCounts] = await promisePool.execute(
      `SELECT
        (SELECT COUNT(*) FROM booking_availability WHERE slot_date = '2030-01-08' AND start_time = '11:00') AS slots,
        (SELECT COUNT(*) FROM bookings WHERE payment_reference IN (?, ?)) AS bookings`,
      bookingReferences
    );
    assert.equal(Number(bookingCounts[0].slots), 1);
    assert.equal(Number(bookingCounts[0].bookings), 1);
    const reconciliationReference = bookingReferences[bookingResults.findIndex(result => result.body.conflict === 'booking_slot_unavailable')];
    const resolutionResponse = await fetch(`${baseUrl}/api/admin/orders/${reconciliationReference}/booking-resolution`, {
      method: 'POST',
      headers: {
        ...sessionHeaders(sessions.super_admin, 'super_admin'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'assign_slot', slots: [{ date: '2030-01-09', time: '11:00' }] })
    });
    assert.equal(resolutionResponse.status, 200, 'An administrator can assign an available alternative slot.');
    const resolution = await resolutionResponse.json();
    assert.equal(resolution.resolution, 'assigned');
    const [reviewOrder] = await promisePool.execute(
      'SELECT fulfillment_review_required FROM orders WHERE reference = ?',
      [reconciliationReference]
    ).then(([rows]) => rows);
    assert.equal(reviewOrder.fulfillment_review_required, false, 'Successful reassignment clears the fulfillment review.');

    const [inventoryResult] = await promisePool.execute(
      `INSERT INTO merchandise (title, description, price, stock_quantity, catalog_status)
       VALUES (?, ?, ?, ?, 'published')`,
      ['Concurrent inventory item', 'Integration-only inventory', 25, 1]
    );
    const merchandiseItem = {
      type: 'merchandise',
      productId: inventoryResult.insertId,
      name: 'Concurrent inventory item',
      priceGhs: 25
    };
    const inventoryReferences = ['UBB-CONCURRENT-INVENTORY-A', 'UBB-CONCURRENT-INVENTORY-B'];
    for (const reference of inventoryReferences) {
      await insertPaidOrderCandidate(promisePool, { reference, amount: 25, item: merchandiseItem });
    }
    const inventoryResults = await Promise.all(inventoryReferences.map(reference => postSignedWebhook(baseUrl, {
      event: 'charge.success',
      data: { reference, status: 'success', amount: 2500, currency: 'GHS' }
    }, config.paystackSecretKey)));
    assert.ok(inventoryResults.every(result => result.status === 200), `Both inventory webhook deliveries are acknowledged: ${JSON.stringify(inventoryResults)}`);
    assert.equal(inventoryResults.filter(result => result.body.conflict === 'merchandise_out_of_stock').length, 1);
    assert.equal(inventoryResults.filter(result => result.body.received === true && !result.body.conflict).length, 1);
    const [inventoryRows] = await promisePool.execute(
      `SELECT m.stock_quantity,
        (SELECT COUNT(*) FROM orders WHERE reference IN (?, ?) AND status = 'paid') AS paid_orders
       FROM merchandise m WHERE m.id = ?`,
      [...inventoryReferences, inventoryResult.insertId]
    );
    assert.equal(Number(inventoryRows[0].stock_quantity), 0, 'Concurrent purchases must not oversell inventory.');
    assert.equal(Number(inventoryRows[0].paid_orders), 2, 'Both paid orders are recorded as paid; the second is flagged for fulfillment review.');
    const [reviewOrders] = await promisePool.execute(
      `SELECT reference, status, fulfillment_review_reason FROM orders
       WHERE reference IN (?, ?) AND fulfillment_review_required = TRUE`,
      inventoryReferences
    );
    assert.equal(reviewOrders.length, 1, 'Exactly one concurrent order needs fulfillment review.');
    const reviewReference = reviewOrders[0].reference;
    assert.equal(reviewOrders[0].status, 'paid', 'The order that could not be fulfilled is still recorded as paid.');
    assert.equal(reviewOrders[0].fulfillment_review_reason, 'merchandise_out_of_stock');
    const [adminNotifications] = await promisePool.execute(
      'SELECT id FROM notifications WHERE dedupe_key LIKE ?',
      [`payment-reconciliation:${reviewReference}:merchandise_out_of_stock:%`]
    );
    assert.ok(adminNotifications.length >= 1, 'Administrators are notified about the paid order that needs review.');
    const [customerNotifications] = await promisePool.execute(
      `SELECT n.id FROM notifications n JOIN users u ON u.id = n.user_id
       WHERE u.email = ? AND n.type = ?`,
      ['integration-customer@example.test', 'merchandise_payment_review']
    );
    assert.ok(customerNotifications.length >= 1, 'The customer is told their paid order needs follow-up.');

    const [conflictInventory] = await promisePool.execute(
      `INSERT INTO merchandise (title, description, price, stock_quantity, catalog_status)
       VALUES (?, ?, ?, ?, 'published')`,
      ['Reference conflict item', 'Integration-only inventory', 25, 5]
    );
    const conflictItem = {
      type: 'merchandise',
      productId: conflictInventory.insertId,
      name: 'Reference conflict item',
      priceGhs: 25
    };
    const conflictReferenceA = `UBB-CONFLICT-REF-OWNER-${crypto.randomUUID()}`;
    const conflictReferenceB = `UBB-CONFLICT-REF-SETTLE-${crypto.randomUUID()}`;
    await insertPaidOrderCandidate(promisePool, { reference: conflictReferenceA, amount: 25, item: conflictItem });
    await insertPaidOrderCandidate(promisePool, { reference: conflictReferenceB, amount: 25, item: conflictItem });
    const [conflictOrders] = await promisePool.execute(
      'SELECT id, reference FROM orders WHERE reference IN (?, ?)',
      [conflictReferenceA, conflictReferenceB]
    );
    const ownerOrderId = conflictOrders.find(order => order.reference === conflictReferenceA).id;
    await promisePool.execute(
      'INSERT INTO payments (order_id, provider, provider_reference, status, amount, currency) VALUES (?, ?, ?, ?, ?, ?)',
      [ownerOrderId, 'paystack', conflictReferenceB, 'pending', 25, 'GHS']
    );
    const conflictWebhook = await postSignedWebhook(baseUrl, {
      event: 'charge.success',
      data: { id: 7101, reference: conflictReferenceB, status: 'success', amount: 2500, currency: 'GHS' }
    }, config.paystackSecretKey);
    assert.equal(conflictWebhook.status, 409, 'A conflicting payment reference is rejected.');
    assert.equal(conflictWebhook.body.error, 'This payment reference is already recorded for another order.');
    const [settledOrder] = await promisePool.execute('SELECT status FROM orders WHERE reference = ?', [conflictReferenceB]);
    assert.equal(settledOrder[0].status, 'pending', 'A reference conflict leaves the order unpaid.');
    const [conflictPayments] = await promisePool.execute(
      'SELECT order_id, provider FROM payments WHERE provider_reference = ?',
      [conflictReferenceB]
    );
    assert.equal(conflictPayments.length, 1);
    assert.equal(Number(conflictPayments[0].order_id), Number(ownerOrderId), 'A payment reference is never reassigned.');
    assert.equal(conflictPayments[0].provider, 'paystack');
    const [conflictStock] = await promisePool.execute('SELECT stock_quantity FROM merchandise WHERE id = ?', [conflictInventory.insertId]);
    assert.equal(Number(conflictStock[0].stock_quantity), 5, 'Stock changes roll back with the rejected payment.');
    const [conflictNotifications] = await promisePool.execute(
      'SELECT id FROM notifications WHERE dedupe_key LIKE ?',
      [`payment-reference-conflict:${conflictReferenceB}:%`]
    );
    assert.equal(conflictNotifications.length, 1, 'Administrators are told to reconcile the conflicting payment.');

    // Cart scoping, isolation, guest merging, concurrency, and removed endpoints.
    const cartItemFixture = (overrides = {}) => ({
      type: 'beat',
      productId: 901,
      name: 'Integration cart beat',
      license: 'basic',
      price: 10,
      priceCurrency: 'USD',
      cover: '',
      selected: true,
      ...overrides
    });
    const guestCartRequest = (cartId, method = 'GET', body) => fetch(`${baseUrl}/api/cart`, {
      method,
      headers: {
        ...(cartId ? { 'X-Cart-Id': cartId } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const customerCartRequest = (cartId, method = 'GET', body) => fetch(`${baseUrl}/api/cart`, {
      method,
      headers: {
        ...sessionHeaders(sessions.customer, 'customer'),
        ...(cartId ? { 'X-Cart-Id': cartId } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const guestA = crypto.randomUUID();
    const guestB = crypto.randomUUID();
    const itemA = cartItemFixture({ productId: 901, name: 'Guest A item' });
    const itemB = cartItemFixture({ productId: 902, name: 'Guest B item' });
    const customerItem = cartItemFixture({ productId: 903, name: 'Customer item' });

    let cartResponse = await guestCartRequest(guestA, 'POST', { item: itemA });
    assert.equal(cartResponse.status, 200);
    cartResponse = await guestCartRequest(guestB, 'POST', { item: itemB });
    assert.equal(cartResponse.status, 200);
    assert.deepEqual((await (await guestCartRequest(guestA)).json()).items.map(item => item.name), ['Guest A item']);
    assert.deepEqual((await (await guestCartRequest(guestB)).json()).items.map(item => item.name), ['Guest B item']);
    assert.deepEqual((await (await guestCartRequest(crypto.randomUUID())).json()).items, []);
    assert.equal((await guestCartRequest('not a valid cart id')).status, 400);
    assert.equal((await guestCartRequest(null, 'POST', { item: itemA })).status, 400);

    // A customer cannot read or write another cart by supplying its id.
    cartResponse = await customerCartRequest(guestB, 'POST', { item: customerItem });
    assert.equal(cartResponse.status, 200);
    const customerCart = await (await customerCartRequest(guestB)).json();
    assert.deepEqual(customerCart.items.map(item => item.name), ['Customer item']);
    assert.deepEqual((await (await guestCartRequest(guestB)).json()).items.map(item => item.name), ['Guest B item']);

    // Concurrent guest writes to the same new cart are all retained.
    const concurrentGuest = crypto.randomUUID();
    const concurrentItems = Array.from({ length: 6 }, (_, index) => cartItemFixture({ productId: 910 + index, name: `Concurrent item ${index}` }));
    const concurrentResponses = await Promise.all(concurrentItems.map(item => guestCartRequest(concurrentGuest, 'POST', { item })));
    assert.ok(concurrentResponses.every(result => result.status === 200));
    const concurrentCart = await (await guestCartRequest(concurrentGuest)).json();
    assert.equal(concurrentCart.items.length, concurrentItems.length, 'Concurrent cart writes must not be lost.');

    // Cart writes never consume license purchase numbers.
    const [counterBeforePayment] = await promisePool.execute('SELECT count FROM license_purchase_counter WHERE id = 1');
    assert.equal(Number(counterBeforePayment[0].count), 0, 'Cart writes must not consume license purchase numbers.');

    // Public pending-payment and counter endpoints no longer exist.
    for (const [method, route] of [
      ['GET', '/api/cart/pending-payments'],
      ['POST', '/api/cart/pending-payments/UBB-REF'],
      ['DELETE', '/api/cart/pending-payments/UBB-REF'],
      ['GET', '/api/cart/license-purchase-counter'],
      ['POST', '/api/cart/license-purchase-counter/increment']
    ]) {
      const removed = await fetch(`${baseUrl}${route}`, {
        method,
        headers: sessionHeaders(sessions.customer, 'customer')
      });
      assert.equal(removed.status, 404, `${method} ${route} must not be publicly available.`);
    }

    // A guest cart merges into an existing customer cart on login.
    const { hashPassword } = require('../services/security');
    const loginPassword = 'Integration-cart-Password-1!';
    await promisePool.execute(
      'UPDATE users SET password_hash = ? WHERE email = ?',
      [await hashPassword(loginPassword), 'integration-customer@example.test']
    );
    const guestMerge = crypto.randomUUID();
    const mergeItem = cartItemFixture({ productId: 930, name: 'Merged guest item' });
    assert.equal((await guestCartRequest(guestMerge, 'POST', { item: mergeItem })).status, 200);
    cartResponse = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cart-Id': guestMerge },
      body: JSON.stringify({ identifier: 'integration-customer@example.test', password: loginPassword })
    });
    assert.equal(cartResponse.status, 200, 'The customer can sign in with the guest cart header.');
    const loginCookie = String(cartResponse.headers.get('set-cookie') || '').split(';')[0];
    const mergedCart = await fetch(`${baseUrl}/api/cart`, { headers: { Cookie: loginCookie } }).then(result => result.json());
    assert.deepEqual(
      mergedCart.items.map(item => item.name).sort(),
      ['Customer item', 'Merged guest item'],
      'Guest and customer carts merge without losing either side.'
    );
    assert.deepEqual((await (await guestCartRequest(guestMerge)).json()).items, [], 'The guest cart is removed after merging.');

    // Router-level limiters are scoped to their own routes: the administrator
    // and certificate limiters must not consume the cart request budget.
    await promisePool.execute('DELETE FROM rate_limit_buckets');
    const cartBurst = await Promise.all(Array.from({ length: 61 }, () => guestCartRequest(guestA)));
    assert.ok(
      cartBurst.every(result => result.status === 200),
      'Cart requests are limited only by the cart limiter, not by administrator or certificate limits.'
    );

    // A guest cart is reassigned when the customer has no cart yet.
    const freshEmail = `cart-login-${crypto.randomUUID()}@example.test`;
    const [freshUser] = await promisePool.execute(
      `INSERT INTO users (name, email, phone, role, password_hash, email_verified_at)
       VALUES (?, ?, ?, 'customer', ?, CURRENT_TIMESTAMP)`,
      ['Fresh Cart Customer', freshEmail, `+23324${crypto.randomInt(1000000, 9999999)}`, await hashPassword(loginPassword)]
    );
    const freshGuest = crypto.randomUUID();
    const freshItem = cartItemFixture({ productId: 931, name: 'Fresh guest item' });
    assert.equal((await guestCartRequest(freshGuest, 'POST', { item: freshItem })).status, 200);
    cartResponse = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cart-Id': freshGuest },
      body: JSON.stringify({ identifier: freshEmail, password: loginPassword })
    });
    assert.equal(cartResponse.status, 200);
    const freshCookie = String(cartResponse.headers.get('set-cookie') || '').split(';')[0];
    const freshCart = await fetch(`${baseUrl}/api/cart`, { headers: { Cookie: freshCookie } }).then(result => result.json());
    assert.deepEqual(freshCart.items.map(item => item.name), ['Fresh guest item']);
    const [reassignedCart] = await promisePool.execute(
      'SELECT user_id, cart_id FROM carts WHERE user_id = ?',
      [freshUser.insertId]
    );
    assert.equal(reassignedCart.length, 1);
    assert.equal(reassignedCart[0].cart_id, null, 'An empty customer cart receives the guest cart row.');

    // Purchase numbers are assigned by the backend only after confirmed payment.
    const purchaseBeatId = (await promisePool.execute(
      `INSERT INTO beats (title, basic_price, catalog_status) VALUES (?, 25, 'published')`,
      [`Integration purchase beat ${crypto.randomUUID()}`]
    ))[0].insertId;
    const purchaseReference = `UBB-LICENSE-NUMBER-${crypto.randomUUID()}`;
    await insertPaidOrderCandidate(promisePool, {
      reference: purchaseReference,
      amount: 25,
      item: { type: 'beat', productId: purchaseBeatId, name: 'Integration purchase beat', license: 'basic', priceGhs: 25 }
    });
    const purchaseWebhook = await postSignedWebhook(baseUrl, {
      event: 'charge.success',
      data: { reference: purchaseReference, status: 'success', amount: 2500, currency: 'GHS' }
    }, config.paystackSecretKey);
    assert.equal(purchaseWebhook.status, 200);
    const [issuedLicenses] = await promisePool.execute(
      'SELECT l.purchase_number FROM licenses l JOIN orders o ON o.id = l.order_id WHERE o.reference = ?',
      [purchaseReference]
    );
    assert.equal(issuedLicenses.length, 1);
    assert.equal(Number(issuedLicenses[0].purchase_number), 1, 'Paid webhooks assign the first authoritative purchase number.');
    const [counterAfterPayment] = await promisePool.execute('SELECT count FROM license_purchase_counter WHERE id = 1');
    assert.equal(Number(counterAfterPayment[0].count), 1);

    const replayWebhook = await postSignedWebhook(baseUrl, {
      event: 'charge.success',
      data: { reference: purchaseReference, status: 'success', amount: 2500, currency: 'GHS' }
    }, config.paystackSecretKey);
    assert.equal(replayWebhook.status, 200);
    const [licensesAfterReplay] = await promisePool.execute(
      'SELECT purchase_number FROM licenses WHERE beat_id = ?',
      [purchaseBeatId]
    );
    assert.equal(licensesAfterReplay.length, 1, 'Replayed webhooks never issue duplicate licenses.');
    assert.equal(Number(licensesAfterReplay[0].purchase_number), 1);
    const [counterAfterReplay] = await promisePool.execute('SELECT count FROM license_purchase_counter WHERE id = 1');
    assert.equal(Number(counterAfterReplay[0].count), 1, 'Replayed webhooks never consume a purchase number.');
  } finally {
    if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    loaded?.restore();
    await pool.end();
  }
});

test('PostgreSQL rejects duplicate provider transaction ids', {
  skip: !testDatabaseUrl && 'Set TEST_DATABASE_URL to the dedicated local slaughterhouse_route_test database.'
}, async () => {
  assertSafeTestDatabase(testDatabaseUrl);
  const pool = new Pool({ connectionString: testDatabaseUrl });
  const transactionId = `itx-${crypto.randomUUID()}`;
  const insertPayment = reference => pool.query(
    `INSERT INTO payments (provider, provider_reference, provider_transaction_id, status, amount, currency)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    ['paystack', reference, transactionId, 'failed', 1, 'GHS']
  );
  try {
    await applyMigrations(pool);
    await insertPayment(`UBB-PAYMENT-UNIQUE-A-${transactionId}`);
    await assert.rejects(
      insertPayment(`UBB-PAYMENT-UNIQUE-B-${transactionId}`),
      error => error.code === '23505'
    );
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS total FROM payments WHERE provider = $1 AND provider_transaction_id = $2',
      ['paystack', transactionId]
    );
    assert.equal(rows[0].total, 1, 'Only one payment row may own a provider transaction id.');
  } finally {
    await pool.query('DELETE FROM payments WHERE provider = $1 AND provider_transaction_id = $2', ['paystack', transactionId]).catch(() => {});
    await pool.end();
  }
});

test('PostgreSQL never reassigns a payment reference to another order or provider', {
  skip: !testDatabaseUrl && 'Set TEST_DATABASE_URL to the dedicated local slaughterhouse_route_test database.'
}, async () => {
  assertSafeTestDatabase(testDatabaseUrl);
  const { recordPayment } = require('../services/payment-records');
  const pool = new Pool({ connectionString: testDatabaseUrl });
  const reference = `UBB-PAYMENT-OWNER-${crypto.randomUUID()}`;
  const otherReference = `UBB-PAYMENT-OTHER-${crypto.randomUUID()}`;
  const orderIds = [];
  const run = async (query, parameters = []) => {
    const result = await pool.query(toPostgresQuery(query), parameters);
    return { changes: result.rowCount };
  };
  const insertOrder = async orderReference => {
    const { rows } = await pool.query(
      `INSERT INTO orders (reference, customer_name, customer_email, amount, currency, items_json)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [orderReference, 'Integration Customer', 'integration-customer@example.test', 25, 'GHS', '[]']
    );
    orderIds.push(rows[0].id);
    return rows[0].id;
  };
  try {
    await applyMigrations(pool);
    const ownerId = await insertOrder(reference);
    const otherId = await insertOrder(otherReference);
    const payment = { status: 'pending', amount: 25, currency: 'GHS', amountGhs: 25 };
    await recordPayment(run, { ...payment, orderId: ownerId, provider: 'paystack', reference });

    await assert.rejects(
      recordPayment(run, { ...payment, orderId: otherId, provider: 'paystack', reference }),
      error => error.code === 'PAYMENT_REFERENCE_CONFLICT'
    );
    await assert.rejects(
      recordPayment(run, { ...payment, orderId: otherId, provider: 'flutterwave', reference }),
      error => error.code === 'PAYMENT_REFERENCE_CONFLICT'
    );

    await recordPayment(run, { ...payment, orderId: ownerId, provider: 'paystack', reference, status: 'paid', verified: true });
    const { rows } = await pool.query(
      'SELECT order_id, provider, status FROM payments WHERE provider_reference = $1',
      [reference]
    );
    assert.equal(rows.length, 1, 'A payment reference keeps a single owning row.');
    assert.equal(Number(rows[0].order_id), Number(ownerId), 'The owning order is never replaced.');
    assert.equal(rows[0].provider, 'paystack', 'The owning provider is never replaced.');
    assert.equal(rows[0].status, 'paid', 'The owning order may still update its own payment.');
  } finally {
    if (orderIds.length) {
      await pool.query('DELETE FROM payments WHERE order_id = ANY($1::int[])', [orderIds]).catch(() => {});
      await pool.query('DELETE FROM orders WHERE id = ANY($1::int[])', [orderIds]).catch(() => {});
    }
    await pool.end();
  }
});

test('PostgreSQL rejects unsupported payment and order providers', {
  skip: !testDatabaseUrl && 'Set TEST_DATABASE_URL to the dedicated local slaughterhouse_route_test database.'
}, async () => {
  assertSafeTestDatabase(testDatabaseUrl);
  const pool = new Pool({ connectionString: testDatabaseUrl });
  const paymentReference = `UBB-PROVIDER-CHECK-${crypto.randomUUID()}`;
  let paymentId = null;
  try {
    await applyMigrations(pool);

    await assert.rejects(
      pool.query(
        `INSERT INTO payments (provider, provider_reference, status, amount, currency)
         VALUES ($1, $2, 'pending', 1, 'GHS')`,
        ['stripe', paymentReference]
      ),
      error => error.code === '23514'
    );

    const { rows } = await pool.query(
      `INSERT INTO payments (provider, provider_reference, status, amount, currency)
       VALUES ($1, $2, 'pending', 1, 'GHS') RETURNING id`,
      ['paystack', paymentReference]
    );
    paymentId = rows[0].id;

    await assert.rejects(
      pool.query('UPDATE payments SET provider = $1 WHERE id = $2', ['stripe', paymentId]),
      error => error.code === '23514'
    );

    for (const provider of ['stripe', 'paypal']) {
      await assert.rejects(
        pool.query(
          `INSERT INTO orders (reference, customer_name, customer_email, amount, currency, items_json, provider)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [`UBB-PROVIDER-CHECK-ORDER-${crypto.randomUUID()}`, 'Integration Customer', 'integration-customer@example.test', 1, 'GHS', '[]', provider]
        ),
        error => error.code === '23514'
      );
    }
  } finally {
    if (paymentId !== null) await pool.query('DELETE FROM payments WHERE id = $1', [paymentId]).catch(() => {});
    await pool.end();
  }
});

test('FX approval stays behind the dedicated endpoint and suggestions never approve', {
  skip: !testDatabaseUrl && 'Set TEST_DATABASE_URL to the dedicated local slaughterhouse_route_test database.'
}, async () => {
  assertSafeTestDatabase(testDatabaseUrl);
  const pool = new Pool({ connectionString: testDatabaseUrl });
  const promisePool = createPromisePoolAdapter(pool);
  let loaded;
  let server;
  try {
    await applyMigrations(pool);
    await clearTestTables(pool);
    await seedSettings(promisePool);
    await promisePool.execute(
      'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = CURRENT_TIMESTAMP',
      ['multi_currency_charge_enabled', '0']
    );
    await promisePool.execute(
      'DELETE FROM settings WHERE setting_key IN (?, ?, ?, ?)',
      ['usd_to_ngn_rate', 'usd_to_gbp_rate', 'usd_to_eur_rate', 'fx_markup_percent']
    );

    const database = createDatabaseAdapter(pool, promisePool);
    loaded = loadRouteRouters(database);
    const sessions = await seedSessions(promisePool);

    // A plain admin may read admin data but must never be able to approve rates.
    const [adminUser] = await promisePool.execute(
      `INSERT INTO users (name, email, role, password_hash, email_verified_at, admin_mfa_secret, admin_mfa_enabled_at)
       VALUES (?, ?, 'admin', ?, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP)`,
      [
        'Integration Staff',
        'integration-staff@example.test',
        'integration-test-hash',
        encryptSecret(generateTotpSecret(), 'integration-admin-mfa-encryption-key-32-bytes')
      ]
    );
    const staffToken = crypto.randomBytes(32).toString('hex');
    await promisePool.execute(
      'INSERT INTO user_sessions (user_id, token_hash, csrf_token_hash, role, expires_at) VALUES (?, ?, ?, ?, ?)',
      [
        adminUser.insertId,
        crypto.createHash('sha256').update(staffToken).digest('hex'),
        crypto.createHash('sha256').update(csrfTokenForSession(staffToken)).digest('hex'),
        'admin',
        new Date(Date.now() + 60 * 60 * 1000)
      ]
    );

    const app = mountIntegrationApp(loaded.routeModules, database, testConfig());
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const adminHeaders = sessionHeaders(sessions.super_admin, 'super_admin');
    const jsonHeaders = { ...adminHeaders, 'Content-Type': 'application/json' };
    const send = (method, route, body, headers = jsonHeaders) => fetch(`${baseUrl}${route}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const settingValue = async key => {
      const { rows } = await pool.query('SELECT setting_value FROM settings WHERE setting_key = $1', [key]);
      return rows[0]?.setting_value ?? null;
    };
    const fxRow = async currency => {
      const { rows } = await pool.query(
        `SELECT currency, ghs_per_unit, suggested_ghs_per_unit, suggested_source, suggested_at, approved_by, approved_at
         FROM fx_rates WHERE currency = $1`,
        [currency]
      );
      return rows[0] || null;
    };

    // 1. Legacy settings cannot approve rates or enable charging.
    const legacyBypass = await send('PUT', '/api/admin/settings', {
      settings: {
        usd_to_ghs_rate: '99',
        usd_to_ngn_rate: '1500',
        usd_to_gbp_rate: '0.8',
        usd_to_eur_rate: '0.9',
        multi_currency_charge_enabled: '1'
      }
    });
    assert.equal(legacyBypass.status, 200);
    const legacyBody = await legacyBypass.json();
    assert.deepEqual(legacyBody.settings, []);
    assert.deepEqual(new Set(legacyBody.ignoredSettings), new Set([
      'usd_to_ghs_rate',
      'usd_to_ngn_rate',
      'usd_to_gbp_rate',
      'usd_to_eur_rate',
      'multi_currency_charge_enabled'
    ]));
    assert.equal(await settingValue('usd_to_ghs_rate'), '10');
    assert.equal(await settingValue('multi_currency_charge_enabled'), '0');
    assert.equal(await fxRow('USD'), null);

    // 2. The deprecated refresh endpoint stores suggestions only.
    const legacyRefresh = await send('POST', '/api/admin/settings/refresh-rate', {});
    assert.equal(legacyRefresh.status, 200);
    const legacyRefreshBody = await legacyRefresh.json();
    assert.equal(legacyRefreshBody.deprecated, true);
    assert.equal(legacyRefreshBody.approvedRatesUnchanged, true);
    assert.equal(await settingValue('usd_to_ghs_rate'), '10');
    const usdSuggestion = await fxRow('USD');
    assert.equal(usdSuggestion.ghs_per_unit, null);
    assert.equal(usdSuggestion.approved_at, null);
    assert.equal(Number(usdSuggestion.suggested_ghs_per_unit), 12);

    // Public storefront display uses fresh suggestions without approving them.
    clearSuggestionCache();
    const freshDisplayResponse = await send('GET', '/api/exchange-rate', undefined, {});
    assert.equal(freshDisplayResponse.status, 200);
    const freshDisplay = await freshDisplayResponse.json();
    assert.equal(freshDisplay.usdToGhsRate, 12);
    assert.equal(freshDisplay.usdToGhsRateSource, 'suggested');
    assert.equal(freshDisplay.usdToGhsRateApproved, false);
    assert.equal((await fxRow('USD')).approved_at, null);

    // A provider outage falls back to the stored suggestion, still unapproved.
    const originalFetch = globalThis.fetch;
    try {
      clearSuggestionCache();
      globalThis.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url;
        if (url === SUGGESTION_SERVICE_URL) throw new Error('Simulated provider outage');
        return realFetch(input, init);
      };
      const storedDisplayResponse = await send('GET', '/api/exchange-rate', undefined, {});
      assert.equal(storedDisplayResponse.status, 200);
      const storedDisplay = await storedDisplayResponse.json();
      assert.equal(storedDisplay.usdToGhsRate, 12);
      assert.equal(storedDisplay.usdToGhsRateSource, 'suggested_stored');
      assert.equal(storedDisplay.usdToGhsRateApproved, false);
    } finally {
      globalThis.fetch = originalFetch;
      clearSuggestionCache();
    }

    // 3. Non-super-admin staff cannot approve.
    const staffApproval = await send('PUT', '/api/admin/fx-rates', { rates: { USD: '50' } }, {
      ...sessionHeaders(staffToken, 'admin'),
      'Content-Type': 'application/json'
    });
    assert.equal(staffApproval.status, 403);
    assert.equal((await fxRow('USD')).ghs_per_unit, null);

    // 4. Refreshing suggestions persists every currency without approving any.
    const refresh = await send('POST', '/api/admin/fx-rates/suggestions/refresh', {});
    assert.equal(refresh.status, 200);
    const expectedSuggestions = { USD: 12, NGN: 0.008, GBP: 15, EUR: 13.33333333 };
    for (const [currency, expected] of Object.entries(expectedSuggestions)) {
      const row = await fxRow(currency);
      assert.ok(row, `${currency} suggestion row must exist`);
      assert.equal(row.ghs_per_unit, null, `${currency} must not be approved by a suggestion refresh`);
      assert.equal(row.approved_at, null);
      assert.ok(Math.abs(Number(row.suggested_ghs_per_unit) - expected) < 1e-9, `${currency} suggestion persisted`);
    }

    // 5. Reading stored suggestions is read-only.
    const beforeRead = await fxRow('USD');
    const suggestionsRead = await send('GET', '/api/admin/fx-rates/suggestions', undefined, adminHeaders);
    assert.equal(suggestionsRead.status, 200);
    const suggestionsBody = await suggestionsRead.json();
    assert.equal(Number(suggestionsBody.rates.USD), 12);
    assert.equal(Number(suggestionsBody.rates.NGN), 0.008);
    const afterRead = await fxRow('USD');
    assert.equal(
      new Date(afterRead.suggested_at).getTime(),
      new Date(beforeRead.suggested_at).getTime(),
      'GET must not rewrite stored suggestions'
    );

    // With no USD suggestion, a stale legacy setting is display-only.
    await pool.query("DELETE FROM fx_rates WHERE currency = 'USD'");
    await pool.query(
      "UPDATE settings SET updated_at = CURRENT_TIMESTAMP - INTERVAL '2 days' WHERE setting_key = 'usd_to_ghs_rate'"
    );
    const originalFetchForFallback = globalThis.fetch;
    try {
      clearSuggestionCache();
      globalThis.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url;
        if (url === SUGGESTION_SERVICE_URL) throw new Error('Simulated provider outage');
        return realFetch(input, init);
      };

      const staleDisplayResponse = await send('GET', '/api/exchange-rate', undefined, {});
      assert.equal(staleDisplayResponse.status, 200);
      const staleDisplay = await staleDisplayResponse.json();
      assert.equal(staleDisplay.usdToGhsRate, 10);
      assert.equal(staleDisplay.usdToGhsRateSource, 'stale_legacy_display_fallback');
      assert.equal(staleDisplay.usdToGhsRateApproved, false);

      // With neither a USD suggestion nor a legacy display value, report unavailable.
      await pool.query("DELETE FROM settings WHERE setting_key = 'usd_to_ghs_rate'");
      const unavailableResponse = await send('GET', '/api/exchange-rate', undefined, {});
      assert.equal(unavailableResponse.status, 200);
      const unavailable = await unavailableResponse.json();
      assert.equal(unavailable.usdToGhsRate, null);
      assert.equal(unavailable.usdToGhsRateSource, 'unavailable');
      assert.equal(unavailable.usdToGhsRateApproved, false);
    } finally {
      globalThis.fetch = originalFetchForFallback;
      clearSuggestionCache();
      await pool.query(
        `INSERT INTO settings (setting_key, setting_value)
         VALUES ('usd_to_ghs_rate', '10')
         ON CONFLICT (setting_key) DO UPDATE
         SET setting_value = EXCLUDED.setting_value, updated_at = CURRENT_TIMESTAMP`
      );
    }

    // 6. Only the dedicated endpoint approves, and it mirrors legacy display settings.
    const approval = await send('PUT', '/api/admin/fx-rates', {
      rates: { USD: '12.5', NGN: '0.008', GBP: '15', EUR: '13.33333333' }
    });
    assert.equal(approval.status, 200);
    const approvedUsd = await fxRow('USD');
    assert.equal(Number(approvedUsd.ghs_per_unit), 12.5);
    assert.ok(approvedUsd.approved_at);
    assert.ok(approvedUsd.approved_by);
    assert.equal(await settingValue('usd_to_ghs_rate'), '12.500000');
    assert.equal(await settingValue('usd_to_ngn_rate'), '1562.500000');
    assert.equal(await settingValue('usd_to_gbp_rate'), '0.833333');
    assert.equal(await settingValue('usd_to_eur_rate'), '0.937500');
    assert.equal(await settingValue('multi_currency_charge_enabled'), '0');

    // An approved rate is the only source marked as approved by the public endpoint.
    clearSuggestionCache();
    const approvedDisplayResponse = await send('GET', '/api/exchange-rate', undefined, {});
    assert.equal(approvedDisplayResponse.status, 200);
    const approvedDisplay = await approvedDisplayResponse.json();
    assert.equal(approvedDisplay.usdToGhsRate, 12.5);
    assert.equal(approvedDisplay.usdToGhsRateSource, 'approved');
    assert.equal(approvedDisplay.usdToGhsRateApproved, true);

    // 7. A markup-only save never re-approves or moves the approval timestamp.
    const approvedAtBefore = new Date(approvedUsd.approved_at).toISOString();
    const markupOnly = await send('PUT', '/api/admin/fx-rates', { settings: { markupPercent: '3.25' } });
    assert.equal(markupOnly.status, 200);
    const approvedUsdAfter = await fxRow('USD');
    assert.equal(new Date(approvedUsdAfter.approved_at).toISOString(), approvedAtBefore);
    assert.equal(Number(approvedUsdAfter.ghs_per_unit), 12.5);
    assert.equal(await settingValue('fx_markup_percent'), '3.25');
  } finally {
    if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    loaded?.restore();
    await pool.end();
  }
});

test('PostgreSQL 16+ enforces cart ownership and license purchase numbering constraints', {
  skip: !testDatabaseUrl && 'Set TEST_DATABASE_URL to the dedicated local slaughterhouse_route_test database.'
}, async () => {
  assertSafeTestDatabase(testDatabaseUrl);
  const pool = new Pool({ connectionString: testDatabaseUrl });
  const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const userIds = [];
  const cartIds = [];
  const licenseIds = [];
  const orderIds = [];
  const beatIds = [];
  try {
    await applyMigrations(pool);
    const versionResult = await pool.query(`SELECT current_setting('server_version_num')::int AS version`);
    assert.ok(
      Number(versionResult.rows[0].version) >= 160000,
      'The migration suite must be exercised against PostgreSQL 16 or newer.'
    );

    const insertUser = async label => {
      const { rows } = await pool.query(
        `INSERT INTO users (name, email, phone, role, password_hash)
         VALUES ($1, $2, $3, 'customer', 'integration-hash') RETURNING id`,
        [`Cart Constraint ${label}`, `cart-constraint-${label}-${suffix}@example.test`, `+23320${suffix.slice(0, 7)}${label}`]
      );
      userIds.push(rows[0].id);
      return rows[0].id;
    };
    const firstUserId = await insertUser('a');
    const secondUserId = await insertUser('b');

    const insertCart = async (userId, cartId) => {
      const { rows } = await pool.query(
        `INSERT INTO carts (user_id, cart_id, items_json) VALUES ($1, $2, '[]') RETURNING id`,
        [userId, cartId]
      );
      cartIds.push(rows[0].id);
      return rows[0].id;
    };

    // A user may only own one cart.
    await insertCart(firstUserId, null);
    await assert.rejects(
      insertCart(firstUserId, null),
      error => error.code === '23505',
      'A second cart for the same user must be rejected.'
    );

    // A guest cart id may only identify one cart.
    const guestCartId = `guest-${suffix}`;
    await insertCart(null, guestCartId);
    await assert.rejects(
      insertCart(null, guestCartId),
      error => error.code === '23505',
      'A second cart for the same guest cart id must be rejected.'
    );

    // Every cart row must be either user-owned or guest-owned, not both or neither.
    for (const [userId, cartId, label] of [[null, null, 'neither'], [secondUserId, `guest-${suffix}-both`, 'both']]) {
      await assert.rejects(
        pool.query(`INSERT INTO carts (user_id, cart_id, items_json) VALUES ($1, $2, '[]')`, [userId, cartId]),
        error => error.code === '23514',
        `Cart rows with ${label} user and guest scope must be rejected.`
      );
    }

    // Issued licenses must never share an authoritative purchase number.
    const insertOrder = async label => {
      const { rows } = await pool.query(
        `INSERT INTO orders (reference, customer_name, customer_email, amount, currency, items_json)
         VALUES ($1, 'Integration Customer', 'integration-customer@example.test', 1, 'GHS', '[]') RETURNING id`,
        [`UBB-CART-CONSTRAINT-${label}-${suffix}`]
      );
      orderIds.push(rows[0].id);
      return rows[0].id;
    };
    const insertLicense = async (userId, label, purchaseNumber) => {
      const beatResult = await pool.query(
        `INSERT INTO beats (title, catalog_status) VALUES ($1, 'published') RETURNING id`,
        [`Constraint beat ${label} ${suffix}`]
      );
      beatIds.push(beatResult.rows[0].id);
      const orderId = await insertOrder(label);
      const { rows } = await pool.query(
        `INSERT INTO licenses (user_id, beat_id, order_id, license_type, rights_json, purchase_number)
         VALUES ($1, $2, $3, 'basic', '{}', $4) RETURNING id`,
        [userId, beatResult.rows[0].id, orderId, purchaseNumber]
      );
      licenseIds.push(rows[0].id);
      return rows[0].id;
    };
    const purchaseNumber = 900000 + crypto.randomInt(1000, 9000);
    await insertLicense(firstUserId, 'a', purchaseNumber);
    const secondLicenseId = await insertLicense(secondUserId, 'b', purchaseNumber + 1);
    await assert.rejects(
      pool.query('UPDATE licenses SET purchase_number = $1 WHERE id = $2', [purchaseNumber, secondLicenseId]),
      error => error.code === '23505',
      'Two licenses must never share a purchase number.'
    );
  } finally {
    if (licenseIds.length) await pool.query('DELETE FROM licenses WHERE id = ANY($1::int[])', [licenseIds]).catch(() => {});
    if (orderIds.length) await pool.query('DELETE FROM orders WHERE id = ANY($1::int[])', [orderIds]).catch(() => {});
    if (beatIds.length) await pool.query('DELETE FROM beats WHERE id = ANY($1::int[])', [beatIds]).catch(() => {});
    if (cartIds.length) await pool.query('DELETE FROM carts WHERE id = ANY($1::int[])', [cartIds]).catch(() => {});
    if (userIds.length) await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [userIds]).catch(() => {});
    await pool.end();
  }
});
