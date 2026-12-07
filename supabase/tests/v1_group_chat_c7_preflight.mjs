import fs from 'node:fs/promises';
import pg from 'pg';

const { Client } = pg;

const EXPECTED_DISPOSABLE_REF = 'kofundhejbubpvspllhf';
const FORBIDDEN_PRODUCTION_REF = 'kofhqrljewzcplsmetdn';
const PID_FILE = '/app/.dev.pid';
const REQUIRED_ENV_KEYS = new Set([
  'BHARDE_C7_TEST_DATABASE_URL',
]);

async function loadAiStudioRuntimeEnv() {
  const loaded = {};
  const pid = (await fs.readFile(PID_FILE, 'utf8')).trim();
  if (!/^\d+$/.test(pid)) {
    throw new Error('Invalid runtime PID');
  }
  const raw = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
  for (const entry of raw.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (REQUIRED_ENV_KEYS.has(key)) {
      loaded[key] = entry.slice(eq + 1);
    }
  }
  return loaded;
}

function validateTargetUrl(connectionString) {
  const checks = {
    project: 'FAIL',
    host: 'FAIL',
    username: 'FAIL',
  };

  if (!connectionString || !String(connectionString).trim()) {
    return { valid: false, checks, reason: 'BHARDE_C7_TEST_DATABASE_URL is missing or empty' };
  }

  let parsed;
  try {
    parsed = new URL(String(connectionString).trim());
  } catch {
    return { valid: false, checks, reason: 'Malformed connection URL' };
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return { valid: false, checks, reason: 'Unsupported URL scheme' };
  }

  const host = (parsed.hostname || '').toLowerCase();
  const port = parsed.port ? Number(parsed.port) : 5432;
  const user = decodeURIComponent(parsed.username || '');
  const database = parsed.pathname ? parsed.pathname.replace(/^\//, '') || 'postgres' : 'postgres';
  const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  const pgbouncer = (parsed.searchParams.get('pgbouncer') || '').toLowerCase();

  if (
    host.includes(FORBIDDEN_PRODUCTION_REF)
    || user.toLowerCase().includes(FORBIDDEN_PRODUCTION_REF)
    || database.toLowerCase().includes(FORBIDDEN_PRODUCTION_REF)
  ) {
    return { valid: false, checks, reason: 'Forbidden production project reference detected' };
  }

  if (sslMode === 'disable') {
    return { valid: false, checks, reason: 'Non-TLS sslmode=disable is forbidden' };
  }

  if (!host || !Number.isInteger(port) || port === 6543 || port !== 5432 || pgbouncer === 'true') {
    return {
      valid: false,
      checks,
      reason: port === 6543 || pgbouncer === 'true'
        ? 'Transaction-mode port 6543 / pgbouncer=true is rejected; port 5432 is required'
        : 'Invalid or non-5432 port; port 5432 is required',
    };
  }

  const isDirectHost =
    host === `db.${EXPECTED_DISPOSABLE_REF}.supabase.co`
    || host === `${EXPECTED_DISPOSABLE_REF}.supabase.co`;
  const isPoolerHost = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(host);

  if (!isDirectHost && !isPoolerHost) {
    return { valid: false, checks, reason: 'Unknown or unauthorized database host' };
  }
  checks.host = 'PASS';

  const isUsernameValid = isDirectHost
    ? (user === '' || user === 'postgres')
    : user === `postgres.${EXPECTED_DISPOSABLE_REF}`;

  if (!isUsernameValid) {
    return { valid: false, checks, reason: 'Mismatched database username for target host' };
  }
  checks.username = 'PASS';

  let extractedRef = null;
  if (isDirectHost) {
    extractedRef = EXPECTED_DISPOSABLE_REF;
  } else {
    const match = user.match(/^postgres\.([a-z0-9-]+)$/i);
    extractedRef = match ? match[1].toLowerCase() : null;
  }

  if (extractedRef !== EXPECTED_DISPOSABLE_REF) {
    return { valid: false, checks, reason: 'Target project ref does not match authorized disposable project' };
  }
  checks.project = 'PASS';

  return {
    valid: true,
    checks,
    clientConfig: {
      host,
      port: 5432,
      database,
      user: user || 'postgres',
      password: decodeURIComponent(parsed.password || ''),
      ssl: { rejectUnauthorized: false },
      application_name: 'bharde-c7-preflight',
      connectionTimeoutMillis: 15_000,
    },
  };
}

function printReport({
  project,
  host,
  username,
  tls,
  dbIdentity,
  pgVersion,
  readOnlyStatus,
  detail,
}) {
  console.log(`Project (${EXPECTED_DISPOSABLE_REF}): ${project}`);
  console.log(`Host (port 5432): ${host}`);
  console.log(`Username: ${username}`);
  console.log(`TLS: ${tls}`);
  console.log(`Database identity: ${dbIdentity}`);
  console.log(`PostgreSQL version: ${pgVersion}`);
  console.log(`Read-only status: ${readOnlyStatus}`);
  if (detail) {
    console.log(`Detail: ${detail}`);
  }
}

async function main() {
  const report = {
    project: 'FAIL',
    host: 'FAIL',
    username: 'FAIL',
    tls: 'FAIL',
    dbIdentity: 'FAIL',
    pgVersion: 'FAIL (N/A)',
    readOnlyStatus: 'FAIL (N/A)',
    detail: '',
  };

  let dbUrl = (process.env.BHARDE_C7_TEST_DATABASE_URL || '').trim();
  if (!dbUrl) {
    try {
      const runtimeEnv = await loadAiStudioRuntimeEnv();
      dbUrl = (runtimeEnv.BHARDE_C7_TEST_DATABASE_URL || '').trim();
    } catch {
      report.detail = 'Unable to read runtime process environment';
      printReport(report);
      process.exitCode = 1;
      return;
    }
  }

  const target = validateTargetUrl(dbUrl);
  report.project = target.checks.project;
  report.host = target.checks.host;
  report.username = target.checks.username;

  if (!target.valid) {
    report.detail = target.reason;
    printReport(report);
    process.exitCode = 1;
    return;
  }

  const client = new Client(target.clientConfig);
  try {
    await client.connect();

    const stream = client.connection?.stream;
    const isEncrypted = Boolean(stream?.encrypted);
    if (!isEncrypted) {
      report.detail = 'Connection is not TLS-encrypted';
      printReport(report);
      process.exitCode = 1;
      return;
    }
    report.tls = 'PASS';

    const res = await client.query({
      text: "SELECT current_database(), current_user, current_setting('server_version'), current_setting('transaction_read_only');",
      rowMode: 'array',
    });
    const row = res.rows?.[0];
    if (!row || row.length < 4) {
      report.detail = 'Empty database identity query result';
      printReport(report);
      process.exitCode = 1;
      return;
    }

    const [dbName, dbUser, serverVersion, txReadOnly] = row;

    if (dbName !== 'postgres' || dbUser !== 'postgres' || !serverVersion) {
      report.detail = 'Unexpected database name or role';
      printReport(report);
      process.exitCode = 1;
      return;
    }

    report.dbIdentity = `PASS (db=${dbName}, role=${dbUser})`;
    report.pgVersion = `PASS (${String(serverVersion)})`;
    report.readOnlyStatus =
      String(txReadOnly) === 'off'
        ? 'PASS (transaction_read_only=off)'
        : `FAIL (transaction_read_only=${String(txReadOnly)})`;

    if (String(txReadOnly) !== 'off') {
      report.detail = 'Session is read-only';
      printReport(report);
      process.exitCode = 1;
      return;
    }

    printReport(report);
  } catch (err) {
    const code = typeof err?.code === 'string' ? err.code : 'UNKNOWN';
    report.detail = `Connection or query failed (code: ${code})`;
    printReport(report);
    process.exitCode = 1;
  } finally {
    try {
      await client.end();
    } catch {}
  }
}

await main();
