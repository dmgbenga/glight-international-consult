'use strict';

const {
  RequestError,
  sendJson,
  requireAllowedOrigin,
  readJsonBody,
  logApiError
} = require('../lib/http');
const { sendRegistrationNotifications } = require('../lib/email');
const {
  appendRegistrationToGoogleSheet,
  consumeGoogleSheetsRateLimit
} = require('../lib/google-sheets');
const {
  validateRegistration,
  createRegistrationReference,
  createRateLimitKey
} = require('../lib/registration');

const REGISTRATION_ERROR = 'We could not submit this registration right now. Please try again later or contact Glight by phone or email.';

function getClientIp(req) {
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.length > 0) return realIp.trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',').pop().trim();
  }
  if (req.socket && typeof req.socket.remoteAddress === 'string') return req.socket.remoteAddress;
  return 'unknown';
}

async function consumeRateLimit(key) {
  return consumeGoogleSheetsRateLimit(key, 5, 900);
}

async function saveRegistration(data) {
  const reference = createRegistrationReference();
  const result = await appendRegistrationToGoogleSheet(reference, data);
  if (!result || result.status !== 'appended') {
    throw new Error('Registration could not be saved to Google Sheets.');
  }
  return reference;
}

module.exports = async function register(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
  }

  try {
    requireAllowedOrigin(req);
    const payload = readJsonBody(req, 12 * 1024);
    const validation = validateRegistration(payload);
    if (!validation.valid) {
      return sendJson(res, 400, { error: 'Please check the highlighted fields.', fields: validation.fields });
    }

    const rateLimitKey = createRateLimitKey(getClientIp(req), process.env.RATE_LIMIT_SECRET);
    const permitted = await consumeRateLimit(rateLimitKey);
    if (!permitted) return sendJson(res, 429, { error: 'Too many registration attempts. Please wait and try again.' });

    const reference = await saveRegistration(validation.data);
    const emailStatusPromise = sendRegistrationNotifications(reference, validation.data)
      .then((emailResult) => {
        emailResult.failures.forEach(({ target, error }) => {
          logApiError(`registration-email-${target}`, error);
        });
        return emailResult.status;
      })
      .catch((error) => {
        logApiError('registration-email', error);
        return 'failed';
      });
    const emailStatus = await emailStatusPromise;
    const sheetStatus = 'appended';
    return sendJson(res, 201, { reference, emailStatus, sheetStatus });
  } catch (error) {
    if (error instanceof RequestError) return sendJson(res, error.status, { error: error.message });
    logApiError('registration', error);
    return sendJson(res, 503, { error: REGISTRATION_ERROR });
  }
};
