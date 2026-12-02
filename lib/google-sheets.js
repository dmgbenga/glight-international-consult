'use strict';

const { createSign } = require('node:crypto');

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const REGISTRATION_HEADERS = [
  'Reference',
  'Received At (UTC)',
  'Parent/Guardian Name',
  'Parent/Guardian Email',
  'Parent/Guardian Phone',
  'Student Name',
  'Age',
  'Class/Year',
  'Programme',
  'Learning Mode',
  'Additional Information',
  'Guardian Consent',
  'Status',
  'Guardian Consent Name',
  'Guardian Consent At (UTC)',
  'Guardian Consent Version',
  'Updated At (UTC)'
];
const RATE_LIMIT_HEADERS = ['Key Digest', 'Window Started At (UTC)', 'Request Count'];
const initializedSpreadsheets = new Map();

function base64Url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function validateRange(range, columns, variable) {
  const separator = range.lastIndexOf('!');
  if (separator < 1 || range.slice(separator + 1) !== `A:${columns}` ||
      /[\u0000-\u001f\u007f]/.test(range.slice(0, separator))) {
    const error = new Error(`${variable} must be a sheet range ending in A:${columns}.`);
    error.code = 'google_sheets_configuration_invalid';
    throw error;
  }
}

function getConfiguration() {
  const config = {
    spreadsheetId: (process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '').trim(),
    clientEmail: (process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL || '').trim(),
    privateKey: (process.env.GOOGLE_SHEETS_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim(),
    range: (process.env.GOOGLE_SHEETS_RANGE || 'Registrations!A:Q').trim(),
    rateLimitRange: (process.env.GOOGLE_SHEETS_RATE_LIMIT_RANGE || 'RateLimits!A:C').trim()
  };
  const credentials = [config.spreadsheetId, config.clientEmail, config.privateKey];
  if (!credentials.some(Boolean)) return null;
  if (credentials.some((value) => !value)) {
    const error = new Error('Google Sheets configuration is incomplete.');
    error.code = 'google_sheets_configuration_incomplete';
    throw error;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(config.spreadsheetId) ||
      config.range.length > 200 || config.rateLimitRange.length > 200) {
    const error = new Error('Google Sheets spreadsheet ID or range is invalid.');
    error.code = 'google_sheets_configuration_invalid';
    throw error;
  }
  if (config.range.endsWith('!A:M')) config.range = `${sheetPrefix(config.range)}!A:Q`;
  validateRange(config.range, 'Q', 'GOOGLE_SHEETS_RANGE');
  validateRange(config.rateLimitRange, 'C', 'GOOGLE_SHEETS_RATE_LIMIT_RANGE');
  return config;
}

function requireConfiguration() {
  const config = getConfiguration();
  if (!config) {
    const error = new Error('Google Sheets is not configured.');
    error.code = 'google_sheets_not_configured';
    throw error;
  }
  return config;
}

function createServiceAccountAssertion(config) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64Url(JSON.stringify({
    iss: config.clientEmail,
    scope: SHEETS_SCOPE,
    aud: TOKEN_ENDPOINT,
    iat: now,
    exp: now + 3600
  }));
  const unsignedAssertion = `${header}.${claims}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsignedAssertion);
  signer.end();
  return `${unsignedAssertion}.${base64Url(signer.sign(config.privateKey))}`;
}

async function getAccessToken(config) {
  const response = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: createServiceAccountAssertion(config)
    }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    const error = new Error(`Google OAuth token request returned HTTP ${response.status}.`);
    error.code = `google_sheets_auth_http_${response.status}`;
    throw error;
  }

  let token;
  try {
    token = await response.json();
  } catch (cause) {
    const error = new Error('Google OAuth token response was invalid.');
    error.code = 'google_sheets_auth_invalid_response';
    throw error;
  }
  if (!token || typeof token.access_token !== 'string' || token.access_token.length === 0) {
    const error = new Error('Google OAuth token response did not contain an access token.');
    error.code = 'google_sheets_auth_invalid_response';
    throw error;
  }
  return token.access_token;
}

async function sheetsRequest(config, method, path, body, query) {
  const accessToken = await getAccessToken(config);
  const endpoint = new URL(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(config.spreadsheetId)}${path}`
  );
  Object.entries(query || {}).forEach(([key, value]) => endpoint.searchParams.set(key, value));
  const response = await fetch(endpoint, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    const error = new Error(`Google Sheets request returned HTTP ${response.status}.`);
    error.code = `google_sheets_http_${response.status}`;
    throw error;
  }
  if (response.status === 204) return null;
  try {
    return await response.json();
  } catch (cause) {
    const error = new Error('Google Sheets returned an invalid response.');
    error.code = 'google_sheets_invalid_response';
    throw error;
  }
}

function sheetPrefix(range) {
  return range.slice(0, range.lastIndexOf('!'));
}

function sheetTitle(range) {
  const prefix = sheetPrefix(range);
  if (prefix.startsWith("'") && prefix.endsWith("'")) {
    return prefix.slice(1, -1).replace(/''/g, "'");
  }
  return prefix;
}

async function ensureRequiredSheets(config) {
  const titles = [sheetTitle(config.range), sheetTitle(config.rateLimitRange)];
  const cacheKey = `${config.spreadsheetId}:${titles.join('|')}`;
  if (initializedSpreadsheets.has(cacheKey)) return initializedSpreadsheets.get(cacheKey);

  const initialization = (async () => {
    const fields = 'sheets.properties(sheetId,title)';
    const metadata = await sheetsRequest(config, 'GET', '', undefined, { fields });
    if (!metadata || !Array.isArray(metadata.sheets)) {
      throw new Error('Google Sheets returned invalid spreadsheet metadata.');
    }
    const existing = new Set(metadata.sheets.map((sheet) => sheet.properties && sheet.properties.title));
    const missing = titles.filter((title) => !existing.has(title));
    if (missing.length === 0) return;
    try {
      await sheetsRequest(config, 'POST', ':batchUpdate', {
        requests: missing.map((title) => ({ addSheet: { properties: { title } } }))
      });
    } catch (error) {
      const current = await sheetsRequest(config, 'GET', '', undefined, { fields });
      const currentTitles = new Set((current.sheets || [])
        .map((sheet) => sheet.properties && sheet.properties.title));
      if (titles.some((title) => !currentTitles.has(title))) throw error;
    }
  })();
  initializedSpreadsheets.set(cacheKey, initialization);
  try {
    await initialization;
  } catch (error) {
    initializedSpreadsheets.delete(cacheKey);
    throw error;
  }
}

async function readValues(config, range) {
  const result = await sheetsRequest(
    config,
    'GET',
    `/values/${encodeURIComponent(range)}`,
    undefined,
    { valueRenderOption: 'UNFORMATTED_VALUE' }
  );
  if (!result || (result.values !== undefined && !Array.isArray(result.values))) {
    throw new Error('Google Sheets returned an invalid values range.');
  }
  return result.values || [];
}

async function updateValues(config, range, values) {
  const result = await sheetsRequest(
    config,
    'PUT',
    `/values/${encodeURIComponent(range)}`,
    { values },
    { valueInputOption: 'RAW' }
  );
  if (!result || !result.updatedRows || result.updatedRows !== values.length) {
    throw new Error('Google Sheets did not confirm the requested row update.');
  }
}

async function appendValues(config, range, values) {
  const result = await sheetsRequest(
    config,
    'POST',
    `/values/${encodeURIComponent(range)}:append`,
    { values },
    { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' }
  );
  if (!result || !result.updates || result.updates.updatedRows !== values.length) {
    throw new Error('Google Sheets did not confirm the requested row append.');
  }
}

async function clearValues(config, range) {
  const result = await sheetsRequest(config, 'POST', `/values/${encodeURIComponent(range)}:clear`, {});
  if (!result || typeof result.clearedRange !== 'string') {
    throw new Error('Google Sheets did not confirm the requested row deletion.');
  }
}

function isBlankRow(row) {
  return !Array.isArray(row) || row.every((cell) => cell === '' || cell === null || cell === undefined);
}

async function ensureHeaders(config, range, headers) {
  await ensureRequiredSheets(config);
  const values = await readValues(config, range);
  if (values.length === 0 || (values.length === 1 && isBlankRow(values[0]))) {
    await updateValues(config, `${sheetPrefix(range)}!A1:${String.fromCharCode(64 + headers.length)}1`, [headers]);
    return [headers];
  }
  const firstRow = values[0] || [];
  const existingHeadersMatch = firstRow.every((header, index) => headers[index] === header);
  if (!existingHeadersMatch || firstRow.length > headers.length) {
    const error = new Error(`The first row of ${sheetPrefix(range)} does not match the required headers.`);
    error.code = 'google_sheets_headers_invalid';
    throw error;
  }
  if (firstRow.length < headers.length) {
    const firstNewColumn = String.fromCharCode(65 + firstRow.length);
    const lastColumn = String.fromCharCode(64 + headers.length);
    await updateValues(
      config,
      `${sheetPrefix(range)}!${firstNewColumn}1:${lastColumn}1`,
      [headers.slice(firstRow.length)]
    );
    values[0] = headers;
  }
  return values;
}

function toSheetRow(reference, data) {
  const receivedAt = new Date().toISOString();
  return [
    reference,
    receivedAt,
    data.parentName,
    data.parentEmail,
    data.parentPhone,
    data.studentName,
    data.age,
    data.className,
    data.programme,
    data.learningMode === 'physical' ? 'Physical' : 'Online',
    data.additionalInformation,
    'Yes',
    'Pending',
    data.parentName,
    receivedAt,
    'guardian-registration-v1',
    receivedAt
  ];
}

function toRegistrationRecord(row) {
  const reference = String(row[0] || '').trim();
  if (!reference) return null;
  const consent = String(row[11] || '').toLowerCase();
  const age = Number(row[6]);
  return {
    id: reference,
    reference,
    created_at: String(row[1] || ''),
    parent_name: String(row[2] || ''),
    parent_email: String(row[3] || ''),
    parent_phone: String(row[4] || ''),
    student_name: String(row[5] || ''),
    student_age: row[6] !== '' && row[6] !== undefined && Number.isFinite(age) ? age : String(row[6] || ''),
    student_class: String(row[7] || ''),
    programme: String(row[8] || ''),
    learning_mode: String(row[9] || ''),
    additional_information: String(row[10] || ''),
    parental_consent: ['yes', 'true', '1'].includes(consent),
    application_status: String(row[12] || 'Pending'),
    guardian_consent_name: String(row[13] || row[2] || ''),
    guardian_consent_at: String(row[14] || ''),
    guardian_consent_version: String(row[15] || ''),
    updated_at: String(row[16] || row[1] || '')
  };
}

async function appendRegistrationToGoogleSheet(reference, data) {
  const config = getConfiguration();
  if (!config) return { status: 'not_configured' };
  await ensureHeaders(config, config.range, REGISTRATION_HEADERS);
  await appendValues(config, config.range, [toSheetRow(reference, data)]);
  return { status: 'appended' };
}

async function readRegistrationRows() {
  const config = requireConfiguration();
  const values = await ensureHeaders(config, config.range, REGISTRATION_HEADERS);
  return values.slice(1).map(toRegistrationRecord).filter(Boolean);
}

async function appendRegistrationRows(rows) {
  if (!Array.isArray(rows) || rows.some((row) => !Array.isArray(row) || row.length !== REGISTRATION_HEADERS.length)) {
    throw new Error('Registration rows must contain exactly 17 sheet values.');
  }
  if (rows.length === 0) return;
  const config = requireConfiguration();
  await ensureHeaders(config, config.range, REGISTRATION_HEADERS);
  await appendValues(config, config.range, rows);
}

async function updateRegistrationStatus(reference, status) {
  const config = requireConfiguration();
  const values = await ensureHeaders(config, config.range, REGISTRATION_HEADERS);
  const rowIndex = values.slice(1).findIndex((row) => String(row[0] || '').trim() === reference);
  if (rowIndex < 0) return null;
  const rowNumber = rowIndex + 2;
  const row = values[rowIndex + 1];
  const updatedAt = new Date().toISOString();
  await updateValues(config, `${sheetPrefix(config.range)}!M${rowNumber}:Q${rowNumber}`, [[
    status,
    row[13] || row[2] || '',
    row[14] || '',
    row[15] || '',
    updatedAt
  ]]);
  return { ...toRegistrationRecord(row), application_status: status, updated_at: updatedAt };
}

async function deleteRegistration(reference) {
  const config = requireConfiguration();
  const values = await ensureHeaders(config, config.range, REGISTRATION_HEADERS);
  const rowIndex = values.slice(1).findIndex((row) => String(row[0] || '').trim() === reference);
  if (rowIndex < 0) return null;
  const rowNumber = rowIndex + 2;
  await clearValues(config, `${sheetPrefix(config.range)}!A${rowNumber}:Q${rowNumber}`);
  return toRegistrationRecord(values[rowIndex + 1]);
}

async function consumeGoogleSheetsRateLimit(key, limit, windowSeconds) {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) ||
      !Number.isInteger(limit) || limit < 1 || limit > 20 ||
      !Number.isInteger(windowSeconds) || windowSeconds < 60 || windowSeconds > 86400) {
    throw new Error('Google Sheets rate-limit arguments are invalid.');
  }
  const config = requireConfiguration();
  const values = await ensureHeaders(config, config.rateLimitRange, RATE_LIMIT_HEADERS);
  const rowIndex = values.slice(1).findIndex((row) => String(row[0] || '') === key);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  if (rowIndex < 0) {
    await appendValues(config, config.rateLimitRange, [[key, nowIso, 1]]);
    return true;
  }

  const rowNumber = rowIndex + 2;
  const row = values[rowIndex + 1];
  const windowStartedAt = Date.parse(row[1]);
  const requestCount = Number(row[2]);
  const sameWindow = Number.isFinite(windowStartedAt) &&
    now - windowStartedAt < windowSeconds * 1000 &&
    Number.isInteger(requestCount) && requestCount > 0;
  if (sameWindow && requestCount >= limit) return false;
  const nextRow = sameWindow ? [key, row[1], requestCount + 1] : [key, nowIso, 1];
  await updateValues(
    config,
    `${sheetPrefix(config.rateLimitRange)}!A${rowNumber}:C${rowNumber}`,
    [nextRow]
  );
  return true;
}

async function cleanupGoogleSheetsRateLimits(maxAgeSeconds) {
  const ageSeconds = maxAgeSeconds || 1800;
  const config = requireConfiguration();
  const values = await ensureHeaders(config, config.rateLimitRange, RATE_LIMIT_HEADERS);
  const cutoff = Date.now() - ageSeconds * 1000;
  const prefix = sheetPrefix(config.rateLimitRange);
  const ranges = [];
  values.slice(1).forEach((row, index) => {
    const timestamp = Date.parse(row[1]);
    if (!Number.isFinite(timestamp) || timestamp < cutoff) {
      const rowNumber = index + 2;
      ranges.push(`${prefix}!A${rowNumber}:C${rowNumber}`);
    }
  });
  if (ranges.length > 0) {
    const result = await sheetsRequest(config, 'POST', '/values:batchClear', { ranges });
    if (!result || !Array.isArray(result.clearedRanges) || result.clearedRanges.length !== ranges.length) {
      throw new Error('Google Sheets did not confirm rate-limit cleanup.');
    }
  }
  return { deleted: ranges.length };
}

module.exports = {
  REGISTRATION_HEADERS,
  appendRegistrationToGoogleSheet,
  appendRegistrationRows,
  readRegistrationRows,
  updateRegistrationStatus,
  deleteRegistration,
  consumeGoogleSheetsRateLimit,
  cleanupGoogleSheetsRateLimits
};
