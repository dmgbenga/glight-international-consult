'use strict';

const crypto = require('node:crypto');
const { sendJson, logApiError } = require('../../lib/http');
const { cleanupGoogleSheetsRateLimits } = require('../../lib/google-sheets');

function isAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.authorization || '';
  if (!secret || secret.length < 32 || !authorization.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

module.exports = async function cleanupRateLimits(req, res) {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' });
  }
  if (!isAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized.' });

  try {
    const result = await cleanupGoogleSheetsRateLimits(1800);
    return sendJson(res, 200, { ok: true, removed: result.deleted });
  } catch (error) {
    logApiError('rate-limit-cleanup', error);
    return sendJson(res, 503, { error: 'Rate-limit cleanup could not be completed.' });
  }
};
