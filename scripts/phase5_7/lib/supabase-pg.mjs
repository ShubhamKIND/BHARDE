import fs from 'node:fs/promises';
import pg from 'pg';

const { Client } = pg;

export const AUTHORIZED_DISPOSABLE_REF = 'kofundhejbubpvspllhf';
export const FORBIDDEN_PRODUCTION_REF = 'kofhqrljewzcplsmetdn';

export function normalizeApplicationName(applicationName) {
  return String(applicationName || 'bharde-p57-observer').slice(0, 63);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatCell(value, dataTypeID) {
  if (value === null || value === undefined) return '';
  if (dataTypeID === 114 || dataTypeID === 3802) return JSON.stringify(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return `{${value.map((v) => formatCell(v)).join(',')}}`;
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export function formatPgResultsLikePsql(results) {
  const list = Array.isArray(results) ? results : [results];
  const lines = [];
  for (const res of list) {
    if (!res || !Array.isArray(res.rows) || !Array.isArray(res.fields) || res.fields.length === 0) {
      continue;
    }
    for (const row of res.rows) {
      lines.push(res.fields.map((field) => formatCell(row[field.name], field.dataTypeID)).join('|'));
    }
  }
  return lines.join('\n');
}

export function formatPgError(error) {
  const sqlState = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code
    : null;
  const message = error?.message ? String(error.message).trim() : String(error);
  const parts = [
    sqlState ? `ERROR: ${sqlState}: ${message}` : `ERROR: ${message}`,
    error?.detail ? `DETAIL: ${error.detail}` : null,
    error?.hint ? `HINT: ${error.hint}` : null,
    error?.where ? `CONTEXT: ${error.where}` : null,
  ].filter(Boolean);
  return {
    sqlState,
    error: message,
    stderr: parts.join('\n'),
  };
}

export function extractSupabaseProjectRef(parsedUrl) {
  const host = parsedUrl.hostname || '';
  const directMatch = host.match(/^db\.([a-z0-9-]+)\.supabase\.(?:co|in|net)$/i);
  if (directMatch) return directMatch[1];
  const decodedUser = decodeURIComponent(parsedUrl.username || '');
  const poolerUserMatch = decodedUser.match(/^postgres\.([a-z0-9-]+)$/i);
  if (poolerUserMatch) return poolerUserMatch[1];
  return null;
}

export async function resolveSslConfig({
  host,
  sslModeParam,
  caPath = process.env.PHASE5_7_SUPABASE_CA_PATH || process.env.PGSSLROOTCERT || '',
  caPem = process.env.PHASE5_7_SUPABASE_CA_PEM || '',
  rejectUnauthorizedEnv = process.env.PHASE5_7_SSL_REJECT_UNAUTHORIZED,
  allowNonSslLocalhost = false,
} = {}) {
  const isLocalhost = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (isLocalhost && allowNonSslLocalhost && sslModeParam === 'disable') {
    return false;
  }
  if (sslModeParam === 'disable' && !isLocalhost) {
    throw new Error('Refusing non-SSL PostgreSQL connection to remote Supabase Cloud host');
  }

  let ca;
  if (caPem && caPem.trim()) {
    ca = caPem;
  } else if (caPath && caPath.trim()) {
    ca = await fs.readFile(caPath.trim(), 'utf8');
  }

  const rejectUnauthorized =
    ca !== undefined
    || rejectUnauthorizedEnv === 'true'
    || sslModeParam === 'verify-ca'
    || sslModeParam === 'verify-full';

  if (ca) {
    return { rejectUnauthorized: true, ca };
  }
  return { rejectUnauthorized };
}

function inspectPasswordShape(rawPassword) {
  const value = String(rawPassword || '');
  const bracketed = value.startsWith('[') && value.endsWith(']');
  const inner = bracketed ? value.slice(1, -1) : value;
  const looksLikePlaceholder =
    bracketed
    && (/your[-_ ]?(db[-_ ]?|supabase[-_ ]?)?password|changeme|placeholder/i.test(inner)
      || /^[A-Z_-]+$/.test(inner));
  return {
    passwordBracketed: bracketed,
    passwordLooksLikePlaceholder: looksLikePlaceholder,
  };
}

export async function parseAndValidateSupabaseTarget(connectionString, {
  approvedRef,
  forbiddenRefs = [],
  allowNonSslLocalhost = false,
} = {}) {
  if (!connectionString || typeof connectionString !== 'string' || !connectionString.trim()) {
    throw new Error('Missing Supabase Cloud PostgreSQL connection string');
  }

  let parsed;
  try {
    parsed = new URL(connectionString.trim());
  } catch {
    throw new Error('Invalid PostgreSQL connection URL format');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported database URL scheme: ${parsed.protocol}`);
  }

  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : 5432;
  const database = parsed.pathname ? parsed.pathname.replace(/^\//, '') || 'postgres' : 'postgres';
  const user = decodeURIComponent(parsed.username || 'postgres');
  const password = decodeURIComponent(parsed.password || '');
  const passwordShape = inspectPasswordShape(password);
  const sslModeParam = parsed.searchParams.get('sslmode') || 'require';
  const pgbouncer = parsed.searchParams.get('pgbouncer');

  if (!host) {
    throw new Error('PostgreSQL connection URL is missing host');
  }

  if (port === 6543 || pgbouncer === 'true' || !Number.isInteger(port) || (port !== 5432 && !allowNonSslLocalhost)) {
    throw new Error(
      'Transaction-mode pooler (port 6543 / pgbouncer=true) or non-5432 ports are unsupported for Phase 5.7. Use a direct (db.<ref>.supabase.co:5432) or session-mode (port 5432) connection.',
    );
  }

  const normalizedHost = host.toLowerCase();
  const effectiveForbidden = new Set([FORBIDDEN_PRODUCTION_REF, ...forbiddenRefs.map((r) => String(r).toLowerCase())]);
  const projectRef = extractSupabaseProjectRef(parsed);
  if (
    (projectRef && effectiveForbidden.has(projectRef.toLowerCase()))
    || Array.from(effectiveForbidden).some((ref) => normalizedHost.includes(ref) || user.toLowerCase().includes(ref) || database.toLowerCase().includes(ref))
  ) {
    throw new Error(`Refusing execution against forbidden/production project ref: ${projectRef ?? FORBIDDEN_PRODUCTION_REF}`);
  }

  if (!approvedRef || !String(approvedRef).trim()) {
    throw new Error(
      'Missing approved isolated Supabase test project ref (--approved-supabase-ref or PHASE5_7_APPROVED_SUPABASE_REF)',
    );
  }

  const normalizedApprovedRef = String(approvedRef).trim();
  if (projectRef && projectRef !== normalizedApprovedRef) {
    throw new Error(
      `Supabase target mismatch: connection targets ref "${projectRef}", expected "${normalizedApprovedRef}"`,
    );
  }

  if (!projectRef && host !== normalizedApprovedRef) {
    throw new Error(
      `Target mismatch: could not verify Supabase ref for host "${host}" against "${normalizedApprovedRef}"`,
    );
  }

  const ssl = await resolveSslConfig({
    host,
    sslModeParam,
    allowNonSslLocalhost,
  });

  return {
    clientConfig: {
      host,
      port,
      database,
      user,
      password,
      ssl,
    },
    targetInfo: {
      host,
      port,
      database,
      user,
      projectRef: projectRef ?? normalizedApprovedRef,
      sslMode: sslModeParam,
      sslEnabled: Boolean(ssl),
      sslRejectUnauthorized: typeof ssl === 'object' ? ssl.rejectUnauthorized : false,
      sslCustomCaProvided: typeof ssl === 'object' && Boolean(ssl.ca),
      passwordBracketed: passwordShape.passwordBracketed,
      passwordLooksLikePlaceholder: passwordShape.passwordLooksLikePlaceholder,
    },
  };
}

export class SupabasePgAdapter {
  /**
   * @param {{
   *   host: string,
   *   port: number,
   *   database: string,
   *   user: string,
   *   password: string,
   *   ssl: boolean | { rejectUnauthorized: boolean, ca?: string }
   * }} clientConfig
   * @param {Record<string, unknown>} targetInfo
   */
  constructor(clientConfig, targetInfo) {
    this.clientConfig = clientConfig;
    this.targetInfo = targetInfo;
  }

  static async create(options) {
    const { clientConfig, targetInfo } = await parseAndValidateSupabaseTarget(
      options.connectionString,
      {
        approvedRef: options.approvedRef,
        forbiddenRefs: options.forbiddenRefs,
        allowNonSslLocalhost: options.allowNonSslLocalhost,
      },
    );
    return new SupabasePgAdapter(clientConfig, targetInfo);
  }

  createClient({ applicationName, statementTimeoutMs } = {}) {
    const normalizedApp = normalizeApplicationName(applicationName);
    return new Client({
      ...this.clientConfig,
      application_name: normalizedApp,
      connectionTimeoutMillis: 20_000,
      ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs } : {}),
    });
  }

  async connectClient(client, applicationName) {
    await client.connect();
    if (applicationName) {
      await client.query(
        "SELECT set_config('application_name', $1, false)",
        [normalizeApplicationName(applicationName)],
      );
    }
  }

  async query(sql, options = {}) {
    const applicationName = options.applicationName || 'bharde-p57-query';
    const timeoutMs = options.timeoutMs ?? 120_000;
    const client = this.createClient({ applicationName });
    const notices = [];
    client.on('notice', (msg) => {
      if (msg?.message) notices.push(`NOTICE: ${msg.message}`);
    });

    let timer;
    let timedOut = false;
    try {
      await this.connectClient(client, applicationName);
      const execPromise = options.params
        ? client.query(sql, options.params)
        : client.query(sql);

      const res = await Promise.race([
        execPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`Query timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
      clearTimeout(timer);

      return {
        exitCode: 0,
        stdout: formatPgResultsLikePsql(res),
        stderr: notices.join('\n'),
        sqlState: null,
        error: null,
      };
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) {
        await this.terminateTimedOutBackend(applicationName).catch(() => {});
        try {
          client.connection?.stream?.destroy();
        } catch {}
      }
      const formatted = formatPgError(err);
      return {
        exitCode: 1,
        stdout: '',
        stderr: [notices.join('\n'), formatted.stderr].filter(Boolean).join('\n'),
        sqlState: formatted.sqlState,
        error: formatted.error,
      };
    } finally {
      try {
        await client.end();
      } catch {}
    }
  }

  async session({ applicationName, setupSql = [], sql, timeoutMs = 180_000 }) {
    const client = this.createClient({ applicationName });
    const notices = [];
    client.on('notice', (msg) => {
      if (msg?.message) notices.push(`NOTICE: ${msg.message}`);
    });

    let pid = null;
    let timer;
    let timedOut = false;
    try {
      await this.connectClient(client, applicationName);
      const pidRes = await client.query('SELECT pg_backend_pid() AS pid');
      pid = Number(pidRes.rows?.[0]?.pid) || null;

      const setupList = Array.isArray(setupSql) ? setupSql : [setupSql];
      const setupPromise = (async () => {
        for (const step of setupList) {
          if (!step) continue;
          if (typeof step === 'string') {
            await client.query(step);
          } else {
            await client.query(step.sql, step.params);
          }
        }
        return sql ? client.query(sql) : null;
      })();

      const res = await Promise.race([
        setupPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`Session timed out after ${timeoutMs}ms: ${applicationName}`));
          }, timeoutMs);
        }),
      ]);
      clearTimeout(timer);

      return {
        applicationName,
        pid,
        exitCode: 0,
        sqlState: null,
        error: null,
        stdout: formatPgResultsLikePsql(res),
        stderr: notices.join('\n'),
        timedOut: false,
        uncertain: false,
      };
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) {
        const cleanup = await this.terminateTimedOutBackend(applicationName);
        try {
          client.connection?.stream?.destroy();
        } catch {}
        return {
          applicationName,
          pid: pid ?? cleanup.pid,
          exitCode: null,
          sqlState: null,
          error: err instanceof Error ? err.message : String(err),
          stdout: '',
          stderr: notices.join('\n'),
          timedOut: true,
          cancellationVerified: cleanup.cancellationVerified,
          cancellation: cleanup.cancellation,
          uncertain: true,
        };
      }
      const formatted = formatPgError(err);
      return {
        applicationName,
        pid,
        exitCode: 1,
        sqlState: formatted.sqlState,
        error: formatted.error,
        stdout: '',
        stderr: [notices.join('\n'), formatted.stderr].filter(Boolean).join('\n'),
        timedOut: false,
        uncertain: !formatted.sqlState && err?.code !== '00000' && formatted.error == null,
      };
    } finally {
      try {
        await client.end();
      } catch {}
    }
  }

  async worker({ applicationName, role = 'postgres', userId, sql, params, timeoutMs = 120_000 }) {
    const client = this.createClient({ applicationName });
    const notices = [];
    client.on('notice', (msg) => {
      if (msg?.message) notices.push(`NOTICE: ${msg.message}`);
    });

    const startedAt = new Date().toISOString();
    let pid = null;
    let timer;
    let timedOut = false;

    try {
      await this.connectClient(client, applicationName);
      const pidRes = await client.query('SELECT pg_backend_pid() AS pid');
      pid = Number(pidRes.rows?.[0]?.pid) || null;

      if (role === 'authenticated') {
        await client.query('SET ROLE authenticated');
        if (userId) {
          await client.query(
            `SELECT
               set_config('request.jwt.claim.sub', $1, false),
               set_config('request.jwt.claims', $2, false)`,
            [String(userId), JSON.stringify({ sub: userId, role: 'authenticated' })],
          );
        }
      } else {
        await client.query('RESET ROLE');
      }

      const execPromise = params ? client.query(sql, params) : client.query(sql);
      const res = await Promise.race([
        execPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`Worker timed out after ${timeoutMs}ms: ${applicationName}`));
          }, timeoutMs);
        }),
      ]);
      clearTimeout(timer);

      const worker = {
        applicationName,
        pid,
        exitCode: 0,
        sqlState: null,
        error: null,
        stdout: formatPgResultsLikePsql(res),
        stderr: notices.join('\n'),
        timedOut: false,
        uncertain: false,
      };
      await this.recordWorkerLedger({
        applicationName,
        pid: worker.pid,
        startedAt,
        completedAt: new Date().toISOString(),
        exitCode: worker.exitCode,
        sqlState: worker.sqlState,
        timedOut: false,
        lockEvidence: null,
        cancellationVerified: null,
        cancellation: null,
      });
      return worker;
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) {
        const cleanup = await this.terminateTimedOutBackend(applicationName);
        try {
          client.connection?.stream?.destroy();
        } catch {}
        await this.recordWorkerLedger({
          applicationName,
          pid: pid ?? cleanup.pid,
          startedAt,
          completedAt: new Date().toISOString(),
          exitCode: null,
          sqlState: null,
          timedOut: true,
          lockEvidence: null,
          cancellationVerified: cleanup.cancellationVerified,
          cancellation: cleanup.cancellation,
        }).catch(() => {});
        return {
          applicationName,
          pid: pid ?? cleanup.pid,
          exitCode: null,
          sqlState: null,
          error: err instanceof Error ? err.message : String(err),
          stdout: '',
          stderr: notices.join('\n'),
          timedOut: true,
          cancellationVerified: cleanup.cancellationVerified,
          cancellation: cleanup.cancellation,
          uncertain: true,
        };
      }

      const formatted = formatPgError(err);
      const worker = {
        applicationName,
        pid,
        exitCode: 1,
        sqlState: formatted.sqlState,
        error: formatted.error,
        stdout: '',
        stderr: [notices.join('\n'), formatted.stderr].filter(Boolean).join('\n'),
        timedOut: false,
        uncertain: !formatted.sqlState && !formatted.error,
      };
      await this.recordWorkerLedger({
        applicationName,
        pid: worker.pid,
        startedAt,
        completedAt: new Date().toISOString(),
        exitCode: worker.exitCode,
        sqlState: worker.sqlState,
        timedOut: false,
        lockEvidence: null,
        cancellationVerified: null,
        cancellation: null,
      }).catch(() => {});
      return worker;
    } finally {
      try {
        await client.end();
      } catch {}
    }
  }

  async migration(sql, migrationLedgerSql) {
    const client = this.createClient({ applicationName: 'bharde-p57-migration' });
    try {
      await this.connectClient(client, 'bharde-p57-migration');
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(migrationLedgerSql);
      await client.query('COMMIT');
      return { exitCode: 0, stdout: '', stderr: '', sqlState: null, error: null };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      const formatted = formatPgError(err);
      return {
        exitCode: 1,
        stdout: '',
        stderr: formatted.stderr,
        sqlState: formatted.sqlState,
        error: formatted.error,
      };
    } finally {
      try {
        await client.end();
      } catch {}
    }
  }

  async terminateTimedOutBackend(applicationName) {
    const lookup = await this.findBackends(applicationName);
    if (lookup.status === 'QUERY_FAILED') {
      return {
        pid: null,
        cancellationVerified: false,
        cancellation: { status: 'LOOKUP_FAILED', error: lookup.error },
      };
    }
    if (lookup.status === 'NONE') {
      return {
        pid: null,
        cancellationVerified: true,
        cancellation: { status: 'NO_BACKEND_FOUND' },
      };
    }
    if (lookup.status === 'AMBIGUOUS') {
      return {
        pid: null,
        cancellationVerified: false,
        cancellation: { status: 'AMBIGUOUS_BACKENDS', pids: lookup.pids },
      };
    }
    const pid = lookup.pids[0];
    const cancellation = await this.cancelBackendByExactIdentity(applicationName, pid);
    const cancellationVerified = await this.verifyBackendGone(applicationName, pid);
    return { pid, cancellationVerified, cancellation };
  }

  async findBackends(applicationName) {
    const normalized = normalizeApplicationName(applicationName);
    const result = await this.query(
      `SELECT pid::text FROM pg_stat_activity
       WHERE application_name = $1 AND pid <> pg_backend_pid() ORDER BY pid LIMIT 10`,
      { params: [normalized], applicationName: 'bharde-p57-find-backends' },
    );
    if (result.exitCode !== 0) {
      return { status: 'QUERY_FAILED', pids: [], error: result.error ?? result.stderr };
    }
    const pids = result.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    if (pids.length === 0) return { status: 'NONE', pids: [] };
    if (pids.length > 1) return { status: 'AMBIGUOUS', pids };
    return { status: 'FOUND', pids };
  }

  async findBackend(applicationName) {
    const lookup = await this.findBackends(applicationName);
    if (lookup.status !== 'FOUND') return null;
    return { pid: lookup.pids[0] };
  }

  async cancelBackendByExactIdentity(applicationName, pid) {
    const normalized = normalizeApplicationName(applicationName);
    const result = await this.query(
      `SELECT pg_terminate_backend(pid)::text
       FROM pg_stat_activity
       WHERE pid = $1 AND application_name = $2`,
      { params: [pid, normalized], applicationName: 'bharde-p57-terminate' },
    );
    return {
      exitCode: result.exitCode,
      sqlState: result.sqlState,
      output: result.stdout.trim(),
    };
  }

  async verifyBackendGone(applicationName, pid) {
    const normalized = normalizeApplicationName(applicationName);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const result = await this.query(
        `SELECT count(*)::text FROM pg_stat_activity
         WHERE pid = $1 AND application_name = $2`,
        { params: [pid, normalized], applicationName: 'bharde-p57-verify-gone' },
      );
      if (result.exitCode === 0 && result.stdout.trim() === '0') return true;
      await sleep(100);
    }
    return false;
  }

  async recordWorkerLedger({
    applicationName,
    pid,
    startedAt,
    completedAt,
    exitCode,
    sqlState,
    timedOut,
    lockEvidence,
    cancellationVerified,
    cancellation,
  }) {
    const evidence = JSON.stringify({
      timedOut,
      lockEvidence,
      cancellationVerified,
      cancellation,
    });
    const result = await this.query(
      `INSERT INTO phase5_7.worker_ledger(
         application_name, pid, started_at, completed_at, exit_code, sqlstate, evidence
       ) VALUES (
         $1, $2, $3::timestamptz, $4::timestamptz, $5, $6, $7::jsonb
       )
       ON CONFLICT (application_name) DO UPDATE SET
         pid = EXCLUDED.pid,
         started_at = EXCLUDED.started_at,
         completed_at = EXCLUDED.completed_at,
         exit_code = EXCLUDED.exit_code,
         sqlstate = EXCLUDED.sqlstate,
         evidence = EXCLUDED.evidence`,
      {
        params: [
          String(applicationName),
          pid ?? null,
          startedAt,
          completedAt,
          exitCode ?? null,
          sqlState ?? null,
          evidence,
        ],
        applicationName: 'bharde-p57-worker-ledger',
      },
    );
    if (result.exitCode !== 0) {
      throw new Error(`Failed to record worker ledger for ${applicationName}: ${result.error ?? result.stderr}`);
    }
  }

  async recordWorkerLockEvidence(applicationName, lockEvidence) {
    const result = await this.query(
      `UPDATE phase5_7.worker_ledger
       SET evidence = jsonb_set(COALESCE(evidence, '{}'::jsonb), '{lockEvidence}', $2::jsonb, true)
       WHERE application_name = $1`,
      {
        params: [String(applicationName), JSON.stringify(lockEvidence)],
        applicationName: 'bharde-p57-lock-evidence',
      },
    );
    if (result.exitCode !== 0) {
      throw new Error(`Failed to record worker lock evidence for ${applicationName}: ${result.error ?? result.stderr}`);
    }
  }

  async verifyEnvironment() {
    const metaClient = this.createClient({ applicationName: 'bharde-p57-preflight' });
    let meta;
    try {
      await this.connectClient(metaClient, 'bharde-p57-preflight');
      const stream = metaClient.connection?.stream;
      const clientTlsEncrypted = Boolean(stream?.encrypted);
      const clientTlsProtocol = typeof stream?.getProtocol === 'function' ? stream.getProtocol() : null;
      const clientTlsCipher = typeof stream?.getCipher === 'function' ? stream.getCipher()?.name : null;

      const metaRes = await metaClient.query(`
        SELECT json_build_object(
          'postgres_version', version(),
          'server_version_num', current_setting('server_version_num'),
          'current_database', current_database(),
          'current_user', current_user,
          'session_user', session_user,
          'inet_server_port', inet_server_port(),
          'pg_backend_pid', pg_backend_pid(),
          'db_internal_ssl_in_use', COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false),
          'db_internal_ssl_version', (SELECT version FROM pg_stat_ssl WHERE pid = pg_backend_pid()),
          'rolsuper', (SELECT rolsuper FROM pg_roles WHERE rolname = current_user),
          'rolbypassrls', (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user),
          'has_authenticated_role', EXISTS(SELECT 1 FROM pg_roles WHERE rolname = 'authenticated'),
          'has_anon_role', EXISTS(SELECT 1 FROM pg_roles WHERE rolname = 'anon'),
          'has_supabase_auth_admin', EXISTS(SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin'),
          'has_pg_read_all_stats', pg_has_role(current_user, 'pg_read_all_stats', 'USAGE'),
          'has_pg_signal_backend', pg_has_role(current_user, 'pg_signal_backend', 'USAGE'),
          'has_auth_users', to_regclass('auth.users') IS NOT NULL,
          'has_auth_uid', to_regprocedure('auth.uid()') IS NOT NULL,
          'has_supabase_migrations', to_regclass('supabase_migrations.schema_migrations') IS NOT NULL,
          'public_table_count', (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'),
          'auth_users_count', CASE WHEN to_regclass('auth.users') IS NOT NULL THEN (SELECT count(*) FROM auth.users) ELSE NULL END
        )::text AS meta
      `);

      meta = JSON.parse(metaRes.rows[0].meta);
      meta.client_tls_encrypted = clientTlsEncrypted;
      meta.client_tls_protocol = clientTlsProtocol;
      meta.client_tls_cipher = clientTlsCipher;
      meta.ssl_in_use = Boolean(clientTlsEncrypted || meta.db_internal_ssl_in_use);
      meta.ssl_version = meta.db_internal_ssl_version || clientTlsProtocol || null;

      if (!meta.has_authenticated_role || !meta.has_anon_role || !meta.has_auth_users || !meta.has_auth_uid) {
        throw new Error(`Supabase Cloud bootstrap prerequisites missing: ${JSON.stringify(meta)}`);
      }

      // Verify independent 2nd connection + pg_stat_activity visibility + SET LOCAL ROLE authenticated + auth.uid()
      const probeUserId = '00000000-0000-4000-8000-000000000507';
      const probeClient = this.createClient({ applicationName: 'bharde-p57-role-probe' });
      try {
        await this.connectClient(probeClient, 'bharde-p57-role-probe');
        const pidRes = await probeClient.query('SELECT pg_backend_pid() AS pid');
        const probePid = Number(pidRes.rows?.[0]?.pid);
        const visRes = await metaClient.query(
          'SELECT pid, application_name FROM pg_stat_activity WHERE pid = $1',
          [probePid],
        );
        const visRow = visRes.rows?.[0];
        meta.concurrent_connections_verified = Boolean(
          probePid
          && probePid !== meta.pg_backend_pid
          && visRow
          && visRow.application_name === 'bharde-p57-role-probe',
        );
        if (!meta.concurrent_connections_verified) {
          throw new Error(
            `Independent connection / pg_stat_activity application_name check failed: ${JSON.stringify({ pid1: meta.pg_backend_pid, probePid, visRow })}`,
          );
        }

        await probeClient.query('BEGIN READ ONLY');
        try {
          await probeClient.query('SET LOCAL ROLE authenticated');
          await probeClient.query(
            `SELECT
               set_config('request.jwt.claim.sub', $1, true),
               set_config('request.jwt.claims', $2, true)`,
            [probeUserId, JSON.stringify({ sub: probeUserId, role: 'authenticated' })],
          );
          const authProbe = await probeClient.query(
            `SELECT current_user AS role_name, auth.uid()::text AS auth_uid`,
          );
          const row = authProbe.rows?.[0];
          if (!row || row.role_name !== 'authenticated' || row.auth_uid !== probeUserId) {
            throw new Error(
              `authenticated role/auth.uid() probe failed: ${JSON.stringify(row)}`,
            );
          }
          meta.authenticated_role_switch_verified = true;
        } finally {
          await probeClient.query('ROLLBACK').catch(() => {});
        }
      } finally {
        try {
          await probeClient.end();
        } catch {}
      }
    } catch (err) {
      const formatted = formatPgError(err);
      if (formatted.sqlState === '28P01') {
        const hintParts = [];
        if (this.targetInfo.passwordBracketed) {
          hintParts.push('URL password is wrapped in literal square brackets [...]');
        }
        if (this.targetInfo.passwordLooksLikePlaceholder) {
          hintParts.push('password matches a template placeholder pattern rather than an actual database password');
        }
        const hint = hintParts.length > 0 ? ` (${hintParts.join('; ')})` : '';
        throw new Error(
          `Supabase Cloud PostgreSQL authentication failed (SQLSTATE 28P01): ${formatted.error}${hint}.`,
        );
      }
      throw err;
    } finally {
      try {
        await metaClient.end();
      } catch {}
    }

    return meta;
  }
}
