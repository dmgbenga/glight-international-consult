'use strict';

const {
  RequestError,
  sendJson,
  requireAllowedOrigin,
  readJsonBody,
  logApiError
} = require('../../lib/http');
const {
  readRegistrationRows,
  updateRegistrationStatus,
  deleteRegistration
} = require('../../lib/google-sheets');
const { PROGRAMMES } = require('../../lib/registration');
const { getAdminSession } = require('../../lib/admin-auth');

const STATUSES = ['Pending', 'Contacted', 'Approved', 'Rejected'];
const FILTER_STATUSES = [...STATUSES, 'Registered', 'Closed'];
const LEARNING_MODES = ['Physical', 'Online'];
const CSV_COLUMNS = [
  ['Reference', 'reference'],
  ['Received at', 'created_at'],
  ['Parent name', 'parent_name'],
  ['Parent email', 'parent_email'],
  ['Parent phone', 'parent_phone'],
  ['Student name', 'student_name'],
  ['Student age', 'student_age'],
  ['Student class', 'student_class'],
  ['Programme', 'programme'],
  ['Learning mode', 'learning_mode'],
  ['Additional information', 'additional_information'],
  ['Parental consent', 'parental_consent'],
  ['Guardian consent name', 'guardian_consent_name'],
  ['Guardian consent date', 'guardian_consent_at'],
  ['Guardian consent version', 'guardian_consent_version'],
  ['Application status', 'application_status'],
  ['Last updated', 'updated_at']
];

function requireAdministrator(req) {
  const session = getAdminSession(req);
  if (!session) {
    throw new RequestError(401, 'Please sign in with an authorised administrator account.');
  }
  return session;
}

function parseFilters(query) {
  const filters = {
    status: query.get('status') || '',
    programme: query.get('programme') || '',
    learningMode: query.get('learningMode') || '',
    search: (query.get('search') || '').trim().toLocaleLowerCase()
  };
  if (filters.status && !FILTER_STATUSES.includes(filters.status)) {
    throw new RequestError(400, 'Select a valid application status.');
  }
  if (filters.programme && !PROGRAMMES.includes(filters.programme)) {
    throw new RequestError(400, 'Select a valid programme.');
  }
  if (filters.learningMode && !LEARNING_MODES.includes(filters.learningMode)) {
    throw new RequestError(400, 'Select a valid learning mode.');
  }
  if (filters.search.length > 80 || (filters.search && !/^[\p{L}\p{M}\d .'-]+$/u.test(filters.search))) {
    throw new RequestError(400, 'Search names using letters, numbers, spaces, apostrophes, periods or hyphens.');
  }
  return filters;
}

function matchesFilters(registration, filters) {
  if (filters.status && registration.application_status !== filters.status) return false;
  if (filters.programme && registration.programme !== filters.programme) return false;
  if (filters.learningMode && registration.learning_mode !== filters.learningMode) return false;
  if (!filters.search) return true;
  return `${registration.student_name} ${registration.parent_name}`
    .toLocaleLowerCase()
    .includes(filters.search);
}

function sortNewestFirst(left, right) {
  const leftTime = Date.parse(left.created_at) || 0;
  const rightTime = Date.parse(right.created_at) || 0;
  return rightTime - leftTime;
}

async function getFilteredRegistrations(filters) {
  const registrations = await readRegistrationRows();
  return registrations.filter((registration) => matchesFilters(registration, filters)).sort(sortNewestFirst);
}

async function listRegistrations(res, query) {
  const filters = parseFilters(query);
  const limit = Number(query.get('limit') || 25);
  const offset = Number(query.get('offset') || 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isInteger(offset) || offset < 0 || offset > 100000) {
    throw new RequestError(400, 'Select a valid registration page.');
  }

  const registrations = await readRegistrationRows();
  const matching = registrations.filter((registration) => matchesFilters(registration, filters)).sort(sortNewestFirst);
  return sendJson(res, 200, {
    registrations: matching.slice(offset, offset + limit),
    total: matching.length,
    offset,
    limit,
    summary: {
      totalRegistrations: registrations.length,
      pendingApplications: registrations.filter((registration) => registration.application_status === 'Pending').length
    }
  });
}

function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^\s*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

async function exportRegistrations(res, filters) {
  const registrations = await getFilteredRegistrations(filters);
  const lines = [
    CSV_COLUMNS.map(([label]) => csvCell(label)).join(','),
    ...registrations.map((registration) => CSV_COLUMNS.map(([, key]) => {
      if (key === 'parental_consent') return csvCell(registration[key] ? 'Yes' : 'No');
      return csvCell(registration[key]);
    }).join(','))
  ];
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="glight-registrations-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.end(lines.join('\r\n'));
}

function parseRegistrationReference(req) {
  const id = new URL(req.url, 'https://local.invalid').searchParams.get('id') || '';
  if (!/^GL-\d{4}-[A-F0-9]{12}$/i.test(id)) {
    throw new RequestError(400, 'Select a valid registration.');
  }
  return id;
}

async function updateRegistration(req, res) {
  const reference = parseRegistrationReference(req);
  const payload = readJsonBody(req, 2 * 1024);
  if (typeof payload.status !== 'string' || !STATUSES.includes(payload.status)) {
    throw new RequestError(400, 'Select a valid application status.');
  }
  const registration = await updateRegistrationStatus(reference, payload.status);
  if (!registration) throw new RequestError(404, 'Registration was not found.');
  return sendJson(res, 200, { registration });
}

async function removeRegistration(req, res) {
  const reference = parseRegistrationReference(req);
  const deleted = await deleteRegistration(reference);
  if (!deleted) throw new RequestError(404, 'Registration was not found.');
  return sendJson(res, 200, { deleted: true, reference: deleted.reference });
}

module.exports = async function registrations(req, res) {
  if (!['GET', 'PATCH', 'DELETE'].includes(req.method)) {
    return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, PATCH, DELETE' });
  }
  try {
    requireAllowedOrigin(req, { allowMissingOrigin: req.method === 'GET' });
    requireAdministrator(req);
    if (req.method === 'GET') {
      const query = new URL(req.url, 'https://local.invalid').searchParams;
      if (query.get('format') === 'csv') return await exportRegistrations(res, parseFilters(query));
      if (query.has('format')) throw new RequestError(400, 'Select a valid export format.');
      return await listRegistrations(res, query);
    }
    if (req.method === 'PATCH') return await updateRegistration(req, res);
    return await removeRegistration(req, res);
  } catch (error) {
    if (error instanceof RequestError) return sendJson(res, error.status, { error: error.message });
    logApiError('admin-registrations', error);
    return sendJson(res, 503, { error: 'Registrations could not be loaded or updated right now. Please try again.' });
  }
};
