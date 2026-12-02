'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  appendRegistrationRows,
  readRegistrationRows
} = require('../lib/google-sheets');

const PAGE_SIZE = 500;
const APPEND_SIZE = 100;

function loadLocalEnvironment() {
  const file = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(file)) return;
  const content = fs.readFileSync(file, 'utf8');
  content.split(/\r?\n/).forEach((line) => {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || process.env[match[1]] !== undefined) return;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value.replace(/\\n/g, '\n');
  });
}

function getSupabaseMigrationConfig() {
  const projectUrl = (process.env.SUPABASE_URL || '').trim();
  const apiKey = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!projectUrl || !apiKey) {
    throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) in .env.local for this one-time migration.');
  }
  let baseUrl;
  try {
    const parsed = new URL(projectUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error();
    baseUrl = parsed.origin;
  } catch (error) {
    throw new Error('SUPABASE_URL must be an HTTPS project URL.');
  }
  return { baseUrl, apiKey };
}

async function fetchSupabasePage(config, offset) {
  const endpoint = new URL(`${config.baseUrl}/rest/v1/student_registrations`);
  endpoint.searchParams.set('select', '*');
  endpoint.searchParams.set('order', 'created_at.asc');
  endpoint.searchParams.set('limit', String(PAGE_SIZE));
  endpoint.searchParams.set('offset', String(offset));
  const headers = {
    apikey: config.apiKey,
    Accept: 'application/json'
  };
  if (config.apiKey.split('.').length === 3) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  const response = await fetch(endpoint, {
    headers,
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`Supabase export returned HTTP ${response.status}.`);
  let rows;
  try {
    rows = await response.json();
  } catch (cause) {
    throw new Error('Supabase export returned an invalid response.');
  }
  if (!Array.isArray(rows)) throw new Error('Supabase export returned an invalid registration list.');
  return rows;
}

async function fetchAllSupabaseRows(config) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await fetchSupabasePage(config, offset);
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

function booleanConsent(value) {
  return value === true || ['yes', 'true', '1'].includes(String(value || '').toLowerCase());
}

function mapSupabaseRegistration(registration) {
  const reference = String(registration.reference || '').trim();
  if (!reference) return null;
  const createdAt = String(registration.created_at || '');
  const parentName = String(registration.parent_name || registration.guardian_consent_name || '');
  const mode = String(registration.learning_mode || '');
  const consent = registration.parental_consent === undefined
    ? registration.guardian_consent
    : registration.parental_consent;
  const status = String(registration.application_status || registration.status || 'Pending');
  return [
    reference,
    createdAt,
    parentName,
    String(registration.parent_email || ''),
    String(registration.parent_phone || ''),
    String(registration.student_name || ''),
    registration.student_age === undefined ? registration.age || '' : registration.student_age,
    String(registration.student_class || registration.class_name || ''),
    String(registration.programme || ''),
    mode.toLowerCase() === 'physical' ? 'Physical' : mode.toLowerCase() === 'online' ? 'Online' : mode,
    String(registration.additional_information || ''),
    booleanConsent(consent) ? 'Yes' : 'No',
    status,
    String(registration.guardian_consent_name || parentName),
    String(registration.guardian_consent_at || ''),
    String(registration.guardian_consent_version || ''),
    String(registration.updated_at || createdAt)
  ];
}

async function migrate() {
  loadLocalEnvironment();
  const sourceConfig = getSupabaseMigrationConfig();
  const existing = await readRegistrationRows();
  const references = new Set(existing.map((registration) => registration.reference));
  const sourceRows = await fetchAllSupabaseRows(sourceConfig);
  let skipped = 0;
  const pending = [];

  sourceRows.forEach((registration) => {
    const row = mapSupabaseRegistration(registration);
    if (!row) {
      skipped += 1;
      return;
    }
    if (references.has(row[0])) {
      skipped += 1;
      return;
    }
    references.add(row[0]);
    pending.push(row);
  });

  for (let offset = 0; offset < pending.length; offset += APPEND_SIZE) {
    await appendRegistrationRows(pending.slice(offset, offset + APPEND_SIZE));
  }

  console.log(`Migration complete. Copied ${pending.length} registration(s); skipped ${skipped} missing or already-copied record(s).`);
}

if (require.main === module) {
  migrate().catch((error) => {
    console.error(`Migration failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { mapSupabaseRegistration };
