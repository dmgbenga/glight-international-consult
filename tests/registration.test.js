'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const test = require('node:test');
const register = require('../api/register');
const adminSession = require('../api/admin/session');
const registrations = require('../api/admin/registrations');
const {
  REGISTRATION_HEADERS,
  readRegistrationRows,
  consumeGoogleSheetsRateLimit,
  cleanupGoogleSheetsRateLimits
} = require('../lib/google-sheets');
const {
  validateRegistration,
  createRegistrationReference,
  createRateLimitKey
} = require('../lib/registration');
const { mapSupabaseRegistration } = require('../scripts/migrate-supabase-to-sheets');

const RATE_LIMIT_HEADERS = ['Key Digest', 'Window Started At (UTC)', 'Request Count'];
const validPayload = {
  parentName: 'Ada Okafor',
  parentEmail: 'parent@example.com',
  parentPhone: '+234 801 234 5678',
  studentName: 'Tobi Okafor',
  age: 11,
  className: 'Primary 6',
  additionalInformation: 'Please contact me after 3 pm.',
  programme: 'Scratch Programming',
  learningMode: 'online',
  guardianConsent: true,
  website: ''
};
const googleTestPrivateKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
}).privateKey;

function withEnvironment(values, callback) {
  const previous = {};
  Object.keys(values).forEach((key) => {
    previous[key] = process.env[key];
    if (values[key] === null) delete process.env[key];
    else process.env[key] = values[key];
  });
  return Promise.resolve()
    .then(callback)
    .finally(() => {
      Object.keys(values).forEach((key) => {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      });
    });
}

function mockResponse(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) }
  });
}

function invoke(handler, request) {
  return new Promise((resolve) => {
    const response = {
      headers: {},
      statusCode: 0,
      setHeader(name, value) { this.headers[name] = value; },
      end(body) {
        resolve({
          status: this.statusCode,
          headers: this.headers,
          body: typeof body === 'string' ? JSON.parse(body) : body
        });
      }
    };
    Promise.resolve(handler(request, response)).catch((error) => {
      resolve({ error });
    });
  });
}

function invokeRaw(handler, request) {
  return new Promise((resolve) => {
    const response = {
      headers: {},
      statusCode: 0,
      setHeader(name, value) { this.headers[name] = value; },
      end(body) { resolve({ status: this.statusCode, headers: this.headers, body }); }
    };
    Promise.resolve(handler(request, response)).catch((error) => {
      resolve({ error });
    });
  });
}

function sheetEnvironment(overrides) {
  return {
    NODE_ENV: 'test',
    PUBLIC_SITE_URL: 'http://localhost:3000',
    GOOGLE_SHEETS_SPREADSHEET_ID: 'sheet_id-123',
    GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL: 'registrations@example.iam.gserviceaccount.com',
    GOOGLE_SHEETS_PRIVATE_KEY: googleTestPrivateKey,
    GOOGLE_SHEETS_RANGE: 'Registrations!A:Q',
    GOOGLE_SHEETS_RATE_LIMIT_RANGE: 'RateLimits!A:C',
    RATE_LIMIT_SECRET: 'r'.repeat(32),
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'a-strong-test-password',
    ADMIN_SESSION_SECRET: 's'.repeat(32),
    CRON_SECRET: 'c'.repeat(32),
    RESEND_API_KEY: null,
    EMAIL_FROM: null,
    REGISTRATION_NOTIFICATION_EMAIL: null,
    ...overrides
  };
}

function row(reference, options) {
  const values = {
    reference,
    createdAt: '2026-05-01T10:00:00.000Z',
    parentName: 'Ada Okafor',
    parentEmail: 'parent@example.com',
    parentPhone: '+2348012345678',
    studentName: 'Tobi Okafor',
    age: 11,
    className: 'Primary 6',
    programme: 'Scratch Programming',
    mode: 'Online',
    additional: 'Please call after 3 pm.',
    consent: 'Yes',
    status: 'Pending',
    consentName: 'Ada Okafor',
    consentAt: '2026-05-01T10:00:00.000Z',
    consentVersion: 'guardian-registration-v1',
    updatedAt: '2026-05-01T10:00:00.000Z',
    ...(options || {})
  };
  return [
    values.reference,
    values.createdAt,
    values.parentName,
    values.parentEmail,
    values.parentPhone,
    values.studentName,
    values.age,
    values.className,
    values.programme,
    values.mode,
    values.additional,
    values.consent,
    values.status,
    values.consentName,
    values.consentAt,
    values.consentVersion,
    values.updatedAt
  ];
}

function columnNumber(column) {
  return column.split('').reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
}

function parseValuesPath(pathname) {
  const marker = '/values/';
  const start = pathname.indexOf(marker);
  if (start < 0) return null;
  const value = decodeURIComponent(pathname.slice(start + marker.length));
  const suffix = value.match(/:(append|clear)$/);
  return {
    range: suffix ? value.slice(0, -suffix[0].length) : value,
    action: suffix ? suffix[1] : 'read'
  };
}

function createSheetsFetch(options) {
  const spreadsheetId = options && options.spreadsheetId ? options.spreadsheetId : 'sheet_id-123';
  const sheets = {};
  const initialTitles = options && options.sheetNames
    ? options.sheetNames
    : ['Registrations', 'RateLimits'];
  initialTitles.forEach((title) => {
    if (title === 'Registrations') {
      sheets[title] = options && options.registrations
        ? options.registrations.map((values) => [...values])
        : [REGISTRATION_HEADERS];
    } else if (title === 'RateLimits') {
      sheets[title] = options && options.rateLimits
        ? options.rateLimits.map((values) => [...values])
        : [RATE_LIMIT_HEADERS];
    } else {
      sheets[title] = [];
    }
  });
  const requests = [];

  async function fetchMock(url, request) {
    const target = new URL(String(url));
    if (target.href === 'https://oauth2.googleapis.com/token') {
      return mockResponse({ access_token: 'test-google-access-token' });
    }
    if (target.origin === 'https://api.resend.com') {
      return mockResponse({ id: 'email-test' });
    }
    if (!target.origin.startsWith('https://sheets.googleapis.com')) {
      throw new Error(`Unexpected request to ${target.origin}.`);
    }

    requests.push({ url: target.href, method: request.method, body: request.body });
    const pathname = decodeURIComponent(target.pathname);
    if (pathname.endsWith(`/${spreadsheetId}`) && request.method === 'GET') {
      return mockResponse({
        sheets: Object.keys(sheets).map((title, index) => ({
          properties: { sheetId: index, title }
        }))
      });
    }
    if (pathname.endsWith(`/${spreadsheetId}:batchUpdate`) && request.method === 'POST') {
      const body = JSON.parse(request.body);
      body.requests.forEach((item) => {
        const title = item.addSheet.properties.title;
        if (!sheets[title]) sheets[title] = [];
      });
      return mockResponse({ replies: body.requests.map(() => ({ addSheet: {} })) });
    }
    if (pathname.endsWith('/values:batchClear')) {
      const body = JSON.parse(request.body);
      body.ranges.forEach((range) => {
        const match = range.match(/^([^!]+)!A(\d+):C(\d+)$/);
        if (match && sheets[match[1]]) sheets[match[1]][Number(match[2]) - 1] = [];
      });
      return mockResponse({ clearedRanges: body.ranges });
    }
    const parsed = parseValuesPath(target.pathname);
    if (!parsed) throw new Error('Unexpected Google Sheets API endpoint.');
    const [sheetName] = parsed.range.split('!');
    const sheet = sheets[sheetName];
    if (!sheet) throw new Error(`Unexpected sheet ${sheetName}.`);

    if (request.method === 'GET') return mockResponse({ values: sheet });

    const body = request.body ? JSON.parse(request.body) : {};
    if (parsed.action === 'append') {
      sheet.push(...body.values);
      return mockResponse({ updates: { updatedRows: body.values.length } });
    }
    if (parsed.action === 'clear') {
      const match = parsed.range.match(/^[^!]+!([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
      if (match) sheet[Number(match[2]) - 1] = [];
      return mockResponse({ clearedRange: parsed.range });
    }
    if (request.method === 'PUT') {
      const match = parsed.range.match(/^[^!]+!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
      if (!match) throw new Error(`Unexpected update range ${parsed.range}.`);
      const startColumn = columnNumber(match[1]);
      const startRow = Number(match[2]);
      body.values.forEach((values, rowIndex) => {
        const rowIndexInSheet = startRow + rowIndex - 1;
        if (!sheet[rowIndexInSheet]) sheet[rowIndexInSheet] = [];
        values.forEach((value, columnIndex) => {
          sheet[rowIndexInSheet][startColumn + columnIndex - 1] = value;
        });
      });
      return mockResponse({ updatedRows: body.values.length });
    }
    throw new Error(`Unexpected Google Sheets ${request.method} ${parsed.range}.`);
  }

  return { fetchMock, requests, sheets };
}

async function signIn(cookieRequest, fetchMock) {
  const response = await invoke(adminSession, {
    method: 'POST',
    url: '/api/admin/session',
    headers: {
      origin: process.env.PUBLIC_SITE_URL || 'http://localhost:3000',
      'content-type': 'application/json',
      'x-real-ip': '203.0.113.44'
    },
    body: {
      action: 'login',
      email: cookieRequest.email || 'admin@example.com',
      password: cookieRequest.password || 'a-strong-test-password'
    }
  });
  if (response.status !== 200) return { response, cookie: '' };
  return {
    response,
    cookie: response.headers['Set-Cookie'].split(';')[0]
  };
}

test('validates guardian consent, ages 3–18, delivery mode and listed programme', () => {
  assert.equal(validateRegistration(validPayload).valid, true);
  assert.equal(validateRegistration({ ...validPayload, guardianConsent: false }).fields.guardianConsent !== undefined, true);
  assert.equal(validateRegistration({ ...validPayload, age: 3 }).valid, true);
  assert.equal(validateRegistration({ ...validPayload, age: 2 }).fields.age !== undefined, true);
  assert.equal(validateRegistration({ ...validPayload, age: 19 }).fields.age !== undefined, true);
  assert.equal(validateRegistration({ ...validPayload, learningMode: 'hybrid' }).fields.learningMode !== undefined, true);
  assert.equal(validateRegistration({ ...validPayload, programme: 'STEM Education' }).fields.programme !== undefined, true);
  assert.equal(validateRegistration({ ...validPayload, additionalInformation: 'x'.repeat(1001) }).fields.additionalInformation !== undefined, true);
});

test('normalizes guardian email without altering student details', () => {
  const result = validateRegistration({ ...validPayload, parentEmail: ' PARENT@EXAMPLE.COM ' });
  assert.equal(result.valid, true);
  assert.equal(result.data.parentEmail, 'parent@example.com');
  assert.equal(result.data.studentName, validPayload.studentName);
});

test('creates a date-based registration reference using random bytes', () => {
  assert.equal(
    createRegistrationReference(new Date('2026-11-24T12:00:00Z'), Buffer.from('abcdef')),
    'GL-2026-616263646566'
  );
});

test('creates a keyed rate-limit digest without including the IP address', () => {
  const digest = createRateLimitKey('203.0.113.7', 'x'.repeat(32));
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest.includes('203.0.113.7'), false);
  assert.throws(() => createRateLimitKey('203.0.113.7', 'short'), /at least 32 characters/);
});

test('registration is stored in Google Sheets as the primary store', async () => {
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    const mock = createSheetsFetch();
    global.fetch = mock.fetchMock;
    try {
      const response = await invoke(register, {
        method: 'POST',
        url: '/api/register',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'x-real-ip': '203.0.113.7'
        },
        body: validPayload
      });
      assert.equal(response.status, 201);
      assert.match(response.body.reference, /^GL-\d{4}-[A-F0-9]{12}$/);
      assert.equal(response.body.sheetStatus, 'appended');
      assert.equal(response.body.emailStatus, 'not_configured');
      assert.equal(mock.sheets.Registrations.length, 2);
      const stored = mock.sheets.Registrations[1];
      assert.equal(stored[0], response.body.reference);
      assert.equal(stored[2], validPayload.parentName);
      assert.equal(stored[5], validPayload.studentName);
      assert.equal(stored[9], 'Online');
      assert.equal(stored[11], 'Yes');
      assert.equal(stored[12], 'Pending');
      assert.equal(stored.length, 17);
      assert.equal(mock.sheets.RateLimits.length, 2);
      assert.match(mock.sheets.RateLimits[1][0], /^[a-f0-9]{64}$/);
      assert.doesNotMatch(mock.sheets.RateLimits[1][0], /203\.0\.113\.7/);
      assert.equal(mock.requests.some((request) => request.url.includes('supabase')), false);
      assert.ok(mock.requests.every((request) => !request.url.includes('valueInputOption') || request.url.includes('valueInputOption=RAW')));
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('creates the registration and rate-limit tabs when first used', async () => {
  const spreadsheetId = 'new_sheet_456';
  await withEnvironment(sheetEnvironment({
    GOOGLE_SHEETS_SPREADSHEET_ID: spreadsheetId
  }), async () => {
    const originalFetch = global.fetch;
    const mock = createSheetsFetch({ spreadsheetId, sheetNames: ['Sheet1'] });
    global.fetch = mock.fetchMock;
    try {
      assert.deepEqual(await readRegistrationRows(), []);
      assert.equal(await consumeGoogleSheetsRateLimit('a'.repeat(64), 5, 900), true);
      assert.deepEqual(mock.sheets.Registrations[0], REGISTRATION_HEADERS);
      assert.deepEqual(mock.sheets.RateLimits[0], RATE_LIMIT_HEADERS);
      assert.equal(mock.sheets.RateLimits[1][0], 'a'.repeat(64));
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('extends existing A–M registration headers without losing legacy rows', async () => {
  const spreadsheetId = 'legacy_sheet_789';
  const oldHeaders = REGISTRATION_HEADERS.slice(0, 13);
  const legacyRow = row('GL-2025-ABCDEF012345').slice(0, 13);
  await withEnvironment(sheetEnvironment({
    GOOGLE_SHEETS_SPREADSHEET_ID: spreadsheetId,
    GOOGLE_SHEETS_RANGE: 'Registrations!A:M'
  }), async () => {
    const originalFetch = global.fetch;
    const mock = createSheetsFetch({
      spreadsheetId,
      registrations: [oldHeaders, legacyRow]
    });
    global.fetch = mock.fetchMock;
    try {
      const saved = await readRegistrationRows();
      assert.equal(saved.length, 1);
      assert.equal(saved[0].reference, 'GL-2025-ABCDEF012345');
      assert.equal(saved[0].guardian_consent_name, 'Ada Okafor');
      assert.deepEqual(mock.sheets.Registrations[0], REGISTRATION_HEADERS);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('registration rejects invalid submissions before contacting Google Sheets', async () => {
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('Invalid form data must not reach Sheets.'); };
    try {
      const response = await invoke(register, {
        method: 'POST',
        url: '/api/register',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: { ...validPayload, guardianConsent: false }
      });
      assert.equal(response.status, 400);
      assert.equal(response.body.fields.guardianConsent, 'Parent or guardian consent is required.');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('registration rejects oversized parsed bodies before contacting Google Sheets', async () => {
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('Oversized form data must not reach Sheets.'); };
    try {
      const response = await invoke(register, {
        method: 'POST',
        url: '/api/register',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: { ...validPayload, extra: 'x'.repeat(13 * 1024) }
      });
      assert.equal(response.status, 413);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('registration is stopped when its sheet-backed rate limit is exceeded', async () => {
  const key = createRateLimitKey('203.0.113.8', 'r'.repeat(32));
  const mock = createSheetsFetch({
    rateLimits: [RATE_LIMIT_HEADERS, [key, new Date().toISOString(), 5]]
  });
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    global.fetch = mock.fetchMock;
    try {
      const response = await invoke(register, {
        method: 'POST',
        url: '/api/register',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'x-real-ip': '203.0.113.8'
        },
        body: validPayload
      });
      assert.equal(response.status, 429);
      assert.equal(mock.sheets.Registrations.length, 1);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('scheduled cleanup clears expired sheet rate-limit digests only', async () => {
  const spreadsheetId = 'cleanup_sheet_001';
  const mock = createSheetsFetch({
    spreadsheetId,
    rateLimits: [
      RATE_LIMIT_HEADERS,
      ['a'.repeat(64), new Date(Date.now() - 60 * 60 * 1000).toISOString(), 1],
      ['b'.repeat(64), new Date().toISOString(), 2]
    ]
  });
  await withEnvironment(sheetEnvironment({
    GOOGLE_SHEETS_SPREADSHEET_ID: spreadsheetId
  }), async () => {
    const originalFetch = global.fetch;
    global.fetch = mock.fetchMock;
    try {
      const result = await cleanupGoogleSheetsRateLimits(1800);
      assert.deepEqual(result, { deleted: 1 });
      assert.deepEqual(mock.sheets.RateLimits[1], []);
      assert.equal(mock.sheets.RateLimits[2][0], 'b'.repeat(64));
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('registration fails explicitly when the primary sheet is not configured', async () => {
  await withEnvironment(sheetEnvironment({
    GOOGLE_SHEETS_SPREADSHEET_ID: null,
    GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL: null,
    GOOGLE_SHEETS_PRIVATE_KEY: null
  }), async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('No external call is expected without Sheets config.'); };
    try {
      const response = await invoke(register, {
        method: 'POST',
        url: '/api/register',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'x-real-ip': '203.0.113.10'
        },
        body: validPayload
      });
      assert.equal(response.status, 503);
      assert.match(response.body.error, /could not submit/);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('registration sends confirmation and reference-only alert after storing the row', async () => {
  await withEnvironment(sheetEnvironment({
    RESEND_API_KEY: 'test-resend-key',
    EMAIL_FROM: 'Glight <verified@example.com>',
    REGISTRATION_NOTIFICATION_EMAIL: 'team@example.com'
  }), async () => {
    const originalFetch = global.fetch;
    const mock = createSheetsFetch();
    const emailRequests = [];
    global.fetch = async (url, options) => {
      if (String(url) === 'https://api.resend.com/emails') {
        emailRequests.push(JSON.parse(options.body));
        return mockResponse({ id: `email-${emailRequests.length}` });
      }
      return mock.fetchMock(url, options);
    };
    try {
      const response = await invoke(register, {
        method: 'POST',
        url: '/api/register',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'x-real-ip': '203.0.113.9'
        },
        body: validPayload
      });
      assert.equal(response.status, 201);
      assert.equal(response.body.emailStatus, 'sent');
      assert.equal(emailRequests.length, 2);
      assert.deepEqual(emailRequests[0].to, [validPayload.parentEmail]);
      assert.match(emailRequests[0].text, /GL-\d{4}-[A-F0-9]{12}/);
      assert.deepEqual(emailRequests[1].to, ['team@example.com']);
      assert.doesNotMatch(emailRequests[1].text, /Tobi Okafor|parent@example.com/);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('email failures do not undo a registration already stored in Sheets', async () => {
  await withEnvironment(sheetEnvironment({
    RESEND_API_KEY: 'test-resend-key',
    EMAIL_FROM: 'Glight <verified@example.com>',
    REGISTRATION_NOTIFICATION_EMAIL: 'team@example.com'
  }), async () => {
    const originalFetch = global.fetch;
    const originalConsoleError = console.error;
    const mock = createSheetsFetch();
    global.fetch = async (url, options) => {
      if (String(url) === 'https://api.resend.com/emails') return mockResponse({}, 503);
      return mock.fetchMock(url, options);
    };
    console.error = () => {};
    try {
      const response = await invoke(register, {
        method: 'POST',
        url: '/api/register',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
          'x-real-ip': '203.0.113.12'
        },
        body: validPayload
      });
      assert.equal(response.status, 201);
      assert.equal(response.body.emailStatus, 'failed');
      assert.equal(mock.sheets.Registrations.length, 2);
    } finally {
      global.fetch = originalFetch;
      console.error = originalConsoleError;
    }
  });
});

test('administrator sign-in sets a protected session cookie and verifies it', async () => {
  await withEnvironment(sheetEnvironment({
    NODE_ENV: 'production',
    PUBLIC_SITE_URL: 'https://glight-international-consult.vercel.app'
  }), async () => {
    const originalFetch = global.fetch;
    const mock = createSheetsFetch();
    global.fetch = mock.fetchMock;
    try {
      const signedIn = await signIn({}, mock.fetchMock);
      assert.equal(signedIn.response.status, 200);
      assert.deepEqual(signedIn.response.body, {
        authenticated: true,
        user: { email: 'admin@example.com' }
      });
      assert.equal(typeof signedIn.response.headers['Set-Cookie'], 'string');
      assert.match(signedIn.response.headers['Set-Cookie'], /HttpOnly; SameSite=Strict; Path=\/api; Secure/);
      assert.doesNotMatch(JSON.stringify(signedIn.response.body), /password|sessionSecret/i);

      const session = await invoke(adminSession, {
        method: 'GET',
        url: '/api/admin/session',
        headers: {
          origin: 'https://glight-international-consult.vercel.app',
          cookie: signedIn.cookie
        }
      });
      assert.equal(session.status, 200);
      assert.equal(session.body.authenticated, true);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('administrator dashboard rejects unauthenticated access before reading Sheets', async () => {
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('Unauthenticated requests must not access Sheets.'); };
    try {
      const response = await invoke(registrations, {
        method: 'GET',
        url: '/api/admin/registrations?limit=25&offset=0',
        headers: {
          origin: 'http://localhost:3000',
          cookie: 'glight_admin_session=invalid-token'
        }
      });
      assert.equal(response.status, 401);
      assert.match(response.body.error, /authorised administrator/);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('administrator login rejects incorrect credentials', async () => {
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    const mock = createSheetsFetch();
    global.fetch = mock.fetchMock;
    try {
      const result = await signIn({ password: 'wrong-password-123' }, mock.fetchMock);
      assert.equal(result.response.status, 401);
      assert.equal(result.response.headers['Set-Cookie'], undefined);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('administrator dashboard filters sheet rows and calculates summary counts', async () => {
  const mock = createSheetsFetch({
    registrations: [
      REGISTRATION_HEADERS,
      row('GL-2026-ABCDEF012345', { status: 'Pending' }),
      row('GL-2026-ABCDEF012346', {
        parentName: 'Sam Other',
        studentName: 'Another Student',
        programme: 'Python Programming',
        mode: 'Physical',
        status: 'Approved'
      }),
      row('GL-2026-ABCDEF012347', {
        parentName: 'Ada Okafor',
        studentName: 'Tobi Okafor',
        status: 'Contacted',
        createdAt: '2026-05-02T10:00:00.000Z'
      })
    ]
  });
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    global.fetch = mock.fetchMock;
    try {
      const signedIn = await signIn({}, mock.fetchMock);
      const response = await invoke(registrations, {
        method: 'GET',
        url: '/api/admin/registrations?limit=25&offset=0&search=Tobi&programme=Scratch%20Programming&learningMode=Online',
        headers: {
          origin: 'http://localhost:3000',
          cookie: signedIn.cookie
        }
      });
      assert.equal(response.status, 200);
      assert.equal(response.body.total, 2);
      assert.deepEqual(response.body.summary, { totalRegistrations: 3, pendingApplications: 1 });
      assert.equal(response.body.registrations[0].reference, 'GL-2026-ABCDEF012347');
      assert.equal(response.body.registrations[0].id, response.body.registrations[0].reference);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('administrator can update and delete sheet registrations', async () => {
  const mock = createSheetsFetch({
    registrations: [REGISTRATION_HEADERS, row('GL-2026-ABCDEF012345')]
  });
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    global.fetch = mock.fetchMock;
    try {
      const signedIn = await signIn({}, mock.fetchMock);
      const base = {
        headers: {
          origin: 'http://localhost:3000',
          cookie: signedIn.cookie,
          'content-type': 'application/json'
        }
      };
      const updated = await invoke(registrations, {
        ...base,
        method: 'PATCH',
        url: '/api/admin/registrations?id=GL-2026-ABCDEF012345',
        body: { status: 'Approved' }
      });
      assert.equal(updated.status, 200);
      assert.equal(updated.body.registration.application_status, 'Approved');
      assert.equal(mock.sheets.Registrations[1][12], 'Approved');
      assert.equal(mock.sheets.Registrations[1][16], updated.body.registration.updated_at);

      const deleted = await invoke(registrations, {
        ...base,
        method: 'DELETE',
        url: '/api/admin/registrations?id=GL-2026-ABCDEF012345'
      });
      assert.equal(deleted.status, 200);
      assert.deepEqual(deleted.body, { deleted: true, reference: 'GL-2026-ABCDEF012345' });
      assert.deepEqual(mock.sheets.Registrations[1], []);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('administrator can export filtered registrations as spreadsheet-safe CSV', async () => {
  const mock = createSheetsFetch({
    registrations: [
      REGISTRATION_HEADERS,
      row('GL-2026-ABCDEF012345', {
        parentName: '=HYPERLINK("https://example.com")'
      })
    ]
  });
  await withEnvironment(sheetEnvironment(), async () => {
    const originalFetch = global.fetch;
    global.fetch = mock.fetchMock;
    try {
      const signedIn = await signIn({}, mock.fetchMock);
      const response = await invokeRaw(registrations, {
        method: 'GET',
        url: '/api/admin/registrations?format=csv&programme=Scratch%20Programming',
        headers: {
          origin: 'http://localhost:3000',
          cookie: signedIn.cookie
        }
      });
      assert.equal(response.status, 200);
      assert.match(response.headers['Content-Type'], /text\/csv/);
      assert.match(response.body, /"'=HYPERLINK\(""https:\/\/example\.com""\)"/);
      assert.match(response.body, /"Yes","Ada Okafor"/);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('historical migration mapping retains consent audit details', () => {
  const mapped = mapSupabaseRegistration({
    reference: 'GL-2024-ABCDEF012345',
    created_at: '2024-08-03T10:00:00.000Z',
    parent_name: 'Ada Okafor',
    parent_email: 'parent@example.com',
    parent_phone: '+2348012345678',
    student_name: 'Tobi Okafor',
    age: 11,
    class_name: 'Primary 6',
    programme: 'Scratch Programming',
    learning_mode: 'online',
    guardian_consent: true,
    guardian_consent_name: 'Ada Okafor',
    guardian_consent_at: '2024-08-03T10:00:00.000Z',
    guardian_consent_version: 'guardian-registration-v1',
    status: 'Registered'
  });
  assert.equal(mapped.length, 17);
  assert.equal(mapped[9], 'Online');
  assert.equal(mapped[11], 'Yes');
  assert.equal(mapped[12], 'Registered');
  assert.equal(mapped[14], '2024-08-03T10:00:00.000Z');
  assert.equal(mapped[15], 'guardian-registration-v1');
});
