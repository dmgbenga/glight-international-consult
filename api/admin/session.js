'use strict';

const {
  RequestError,
  sendJson,
  requireAllowedOrigin,
  readJsonBody,
  logApiError
} = require('../../lib/http');
const {
  getAdminConfiguration,
  authenticateCredentials,
  setSessionCookie,
  clearSessionCookie,
  getAdminSession
} = require('../../lib/admin-auth');
const { consumeGoogleSheetsRateLimit } = require('../../lib/google-sheets');
const { createRateLimitKey } = require('../../lib/registration');

const SESSION_ERROR = 'Administrator access is temporarily unavailable. Please try again.';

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

module.exports = async function adminSession(req, res) {
  if (!['GET', 'POST'].includes(req.method)) {
    return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST' });
  }

  try {
    requireAllowedOrigin(req, { allowMissingOrigin: req.method === 'GET' });
    if (req.method === 'GET') {
      const session = getAdminSession(req);
      return sendJson(res, 200, {
        authenticated: Boolean(session),
        user: session ? { email: session.email } : null
      });
    }

    const payload = readJsonBody(req, 4 * 1024);
    if (payload.action === 'logout') {
      clearSessionCookie(res);
      return sendJson(res, 200, { ok: true });
    }
    if (payload.action !== 'login' ||
        typeof payload.email !== 'string' ||
        typeof payload.password !== 'string' ||
        payload.email.length > 254 ||
        payload.password.length > 1024) {
      throw new RequestError(400, 'Enter a valid administrator email and password.');
    }

    const config = getAdminConfiguration();
    const rateLimitKey = createRateLimitKey(
      `admin-login:${getClientIp(req)}`,
      process.env.RATE_LIMIT_SECRET
    );
    const permitted = await consumeGoogleSheetsRateLimit(rateLimitKey, 5, 900);
    if (!permitted) {
      throw new RequestError(429, 'Too many sign-in attempts. Please wait and try again.');
    }
    if (!authenticateCredentials(payload.email, payload.password, config)) {
      return sendJson(res, 401, { error: 'The email or password is incorrect.' });
    }

    setSessionCookie(res, config.email, config);
    return sendJson(res, 200, { authenticated: true, user: { email: config.email } });
  } catch (error) {
    if (error instanceof RequestError) return sendJson(res, error.status, { error: error.message });
    logApiError('admin-session', error);
    return sendJson(res, 503, { error: SESSION_ERROR });
  }
};
