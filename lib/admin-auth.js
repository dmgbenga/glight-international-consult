'use strict';

const crypto = require('node:crypto');
const { parseCookies } = require('./http');

const SESSION_COOKIE = 'glight_admin_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60;

function base64Url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function getAdminConfiguration() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  const sessionSecret = process.env.ADMIN_SESSION_SECRET || '';
  if (!email || !password || !sessionSecret) {
    throw new Error('Administrator login configuration is incomplete.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      password.length < 12 || password.length > 1024 ||
      sessionSecret.length < 32) {
    throw new Error('Administrator login configuration is invalid.');
  }
  return { email, password, sessionSecret };
}

function constantTimeMatches(left, right, secret) {
  const leftDigest = crypto.createHmac('sha256', secret).update(left).digest();
  const rightDigest = crypto.createHmac('sha256', secret).update(right).digest();
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

function passwordTag(config) {
  return crypto.createHmac('sha256', config.sessionSecret)
    .update(config.password)
    .digest('hex');
}

function signPayload(payload, secret) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function createSessionToken(email, config, now) {
  const issuedAt = Math.floor((now || Date.now()) / 1000);
  const payload = base64Url(JSON.stringify({
    email,
    exp: issuedAt + SESSION_TTL_SECONDS,
    passwordTag: passwordTag(config)
  }));
  return `${payload}.${signPayload(payload, config.sessionSecret)}`;
}

function verifySessionToken(token, config, now) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[a-f0-9]{64}$/.test(parts[1])) {
    return null;
  }
  const expected = signPayload(parts[0], config.sessionSecret);
  const suppliedBytes = Buffer.from(parts[1], 'hex');
  const expectedBytes = Buffer.from(expected, 'hex');
  if (suppliedBytes.length !== expectedBytes.length ||
      !crypto.timingSafeEqual(suppliedBytes, expectedBytes)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (error) {
    return null;
  }
  const currentTime = Math.floor((now || Date.now()) / 1000);
  if (!payload || payload.email !== config.email ||
      !Number.isInteger(payload.exp) || payload.exp <= currentTime ||
      payload.passwordTag !== passwordTag(config)) return null;
  return { email: config.email };
}

function authenticateCredentials(email, password, config) {
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const submittedPassword = typeof password === 'string' ? password : '';
  return constantTimeMatches(normalizedEmail, config.email, config.sessionSecret) &&
    constantTimeMatches(submittedPassword, config.password, config.sessionSecret);
}

function setSessionCookie(res, email, config) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const expires = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toUTCString();
  const value = createSessionToken(email, config);
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(value)}; Max-Age=${SESSION_TTL_SECONDS}; Expires=${expires}; HttpOnly; SameSite=Strict; Path=/api${secure}`
  );
}

function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict; Path=/api${secure}`
  );
}

function getAdminSession(req) {
  const config = getAdminConfiguration();
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  return verifySessionToken(token, config);
}

module.exports = {
  getAdminConfiguration,
  authenticateCredentials,
  setSessionCookie,
  clearSessionCookie,
  getAdminSession
};
