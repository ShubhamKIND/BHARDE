import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import pg from 'pg';

const { Client } = pg;

const EXPECTED_DISPOSABLE_REF = 'kofundhejbubpvspllhf';
const FORBIDDEN_PRODUCTION_REF = 'kofhqrljewzcplsmetdn';
const PID_FILE = '/app/.dev.pid';
const REQUIRED_ENV_KEYS = new Set(['BHARDE_C7_TEST_DATABASE_URL']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONNECT_TIMEOUT_MS = 15_000;
const STATEMENT_TIMEOUT_MS = 25_000;
const OBSERVER_TIMEOUT_MS = 10_000;
const OBSERVER_POLL_MS = 100;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
  if (!connectionString || !String(connectionString).trim()) {
    throw new Error('BHARDE_C7_TEST_DATABASE_URL is missing or empty');
  }

  let parsed;
  try {
    parsed = new URL(String(connectionString).trim());
  } catch {
    throw new Error('Malformed connection URL');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('Unsupported database URL scheme');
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
    throw new Error('Forbidden production project reference detected');
  }

  if (sslMode === 'disable') {
    throw new Error('Non-TLS sslmode=disable is forbidden');
  }

  if (!host || !Number.isInteger(port) || port === 6543 || port !== 5432 || pgbouncer === 'true') {
    throw new Error('Port 5432 session/direct connection is required (port 6543 / pgbouncer=true rejected)');
  }

  const isDirectHost =
    host === `db.${EXPECTED_DISPOSABLE_REF}.supabase.co`
    || host === `${EXPECTED_DISPOSABLE_REF}.supabase.co`;
  const isPoolerHost = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(host);

  if (!isDirectHost && !isPoolerHost) {
    throw new Error('Unknown or unauthorized database host');
  }

  const isUsernameValid = isDirectHost
    ? (user === '' || user === 'postgres')
    : user === `postgres.${EXPECTED_DISPOSABLE_REF}`;

  if (!isUsernameValid) {
    throw new Error('Mismatched database username for authorized disposable project');
  }

  return {
    host,
    port: 5432,
    database,
    user: user || 'postgres',
    password: decodeURIComponent(parsed.password || ''),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  };
}

function assertValidUuid(value, label) {
  if (!UUID_REGEX.test(String(value || ''))) {
    throw new Error(`Invalid UUID generated for ${label}`);
  }
  return value;
}

function sanitizePgError(err) {
  return {
    code: typeof err?.code === 'string' ? err.code : null,
    constraint: typeof err?.constraint === 'string' ? err.constraint : null,
    detail: typeof err?.detail === 'string' ? err.detail : null,
    message: typeof err?.message === 'string'
      ? err.message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[REDACTED_URL]')
      : 'Unknown database error',
  };
}

function splitAdvisoryKeyToClassObj(bigintKeyStr) {
  const key = BigInt(bigintKeyStr);
  const mask = 0xffffffffn;
  const classid = Number((key >> 32n) & mask);
  const objid = Number(key & mask);
  return { keyStr: key.toString(), classid, objid };
}

class SessionRegistry {
  constructor(baseConfig, appPrefix) {
    this.baseConfig = baseConfig;
    this.appPrefix = appPrefix;
    this.clients = new Set();
    this.backendPids = new Map();
  }

  async openSession(suffix) {
    const appName = `${this.appPrefix}_${suffix}`.slice(0, 63);
    const client = new Client({
      ...this.baseConfig,
      application_name: appName,
    });
    this.clients.add(client);

    await client.connect();

    const stream = client.connection?.stream;
    if (!stream?.encrypted) {
      await this.closeSession(client);
      throw new Error(`Session ${appName} failed TLS encryption check`);
    }

    // Supavisor sets initial application_name='Supavisor'; explicitly set per-session application_name
    await client.query("SELECT set_config('application_name', $1, false)", [appName]);
    const pidRes = await client.query('SELECT pg_backend_pid() AS pid');
    const backendPid = Number(pidRes.rows?.[0]?.pid);
    if (!Number.isInteger(backendPid) || backendPid <= 0) {
      await this.closeSession(client);
      throw new Error(`Failed to obtain backend PID for session ${appName}`);
    }

    this.backendPids.set(client, { pid: backendPid, appName });
    return { client, pid: backendPid, appName };
  }

  async closeSession(client) {
    if (!client) return;
    this.clients.delete(client);
    this.backendPids.delete(client);
    try {
      await client.end();
    } catch {
      try {
        client.connection?.stream?.destroy();
      } catch {}
    }
  }

  async closeAll() {
    const all = Array.from(this.clients);
    await Promise.all(all.map((c) => this.closeSession(c)));
  }

  getTrackedBackends() {
    return Array.from(this.backendPids.values());
  }
}

async function beginAuthenticatedTx(client, userId) {
  await client.query('BEGIN');
  await client.query('SET LOCAL ROLE authenticated');
  await client.query(
    `SELECT
       set_config('request.jwt.claim.sub', $1, true),
       set_config('request.jwt.claims', $2, true)`,
    [userId, JSON.stringify({ sub: userId, role: 'authenticated' })],
  );
}

async function computeExactAdvisoryKey(client, groupId, userId) {
  const res = await client.query(
    "SELECT pg_catalog.hashtextextended(pg_catalog.concat('chat_rate:', $1::text, ':', $2::text), 0)::text AS lock_key",
    [groupId, userId],
  );
  const rawKey = res.rows?.[0]?.lock_key;
  if (!rawKey) {
    throw new Error('Failed to compute exact advisory lock key');
  }
  return splitAdvisoryKeyToClassObj(rawKey);
}

async function observeAdvisoryBlocking({
  observerClient,
  blockerPid,
  blockedPid,
  blockerAppName,
  blockedAppName,
  lockInfo,
  competingInsertPromise,
}) {
  const deadline = Date.now() + OBSERVER_TIMEOUT_MS;
  let earlyResolution = null;
  let earlyError = null;

  const monitoredCompeting = competingInsertPromise.then(
    (val) => {
      earlyResolution = val ?? { unexpectedSuccess: true };
    },
    (err) => {
      earlyError = err;
    },
  );

  while (Date.now() < deadline) {
    if (earlyResolution !== null) {
      throw new Error('Competing session INSERT completed before blocking was observed');
    }
    if (earlyError !== null) {
      const safe = sanitizePgError(earlyError);
      throw new Error(`Competing session INSERT failed early before blocking was observed (code=${safe.code}, msg=${safe.message})`);
    }

    const res = await observerClient.query(
      `SELECT
         pg_blocking_pids($2::int) AS blocking_pids,
         ($1::int = ANY(pg_blocking_pids($2::int))) AS is_blocked_by_holder,
         (SELECT application_name FROM pg_stat_activity WHERE pid = $1::int) AS holder_app,
         (SELECT application_name FROM pg_stat_activity WHERE pid = $2::int) AS waiter_app,
         (SELECT state FROM pg_stat_activity WHERE pid = $2::int) AS waiter_state,
         (SELECT wait_event_type FROM pg_stat_activity WHERE pid = $2::int) AS waiter_event_type,
         (SELECT wait_event FROM pg_stat_activity WHERE pid = $2::int) AS waiter_event,
         (
           SELECT json_agg(json_build_object(
             'pid', pid,
             'locktype', locktype,
             'classid', classid::text,
             'objid', objid::text,
             'objsubid', objsubid,
             'mode', mode,
             'granted', granted
           ) ORDER BY pid, granted DESC)
           FROM pg_locks
           WHERE pid IN ($1::int, $2::int)
             AND locktype = 'advisory'
             AND classid = $3::oid
             AND objid = $4::oid
             AND objsubid = 1
         ) AS advisory_locks`,
      [blockerPid, blockedPid, lockInfo.classid, lockInfo.objid],
    );

    const row = res.rows?.[0];
    const locks = Array.isArray(row?.advisory_locks) ? row.advisory_locks : [];
    const holderHasLock = locks.some((l) => Number(l.pid) === blockerPid && l.granted === true);
    const waiterBlockedOnLock = locks.some((l) => Number(l.pid) === blockedPid && l.granted === false);

    if (
      row?.is_blocked_by_holder === true
      && holderHasLock
      && waiterBlockedOnLock
      && row?.holder_app === blockerAppName
      && row?.waiter_app === blockedAppName
    ) {
      return {
        blockingPids: row.blocking_pids,
        holderApp: row.holder_app,
        waiterApp: row.waiter_app,
        waiterState: row.waiter_state,
        waiterEventType: row.waiter_event_type,
        waiterEvent: row.waiter_event,
        advisoryLocks: locks,
        monitoredCompeting,
      };
    }

    await sleep(OBSERVER_POLL_MS);
  }

  throw new Error(
    `Timed out observing advisory lock wait between blocker PID ${blockerPid} and waiter PID ${blockedPid}`,
  );
}

async function seedFixture({ controlClient, userId, groupId, memberId, displayName, groupName, seedCount }) {
  await controlClient.query(
    "INSERT INTO auth.users (id, email) VALUES ($1, $2)",
    [userId, `c7_${userId}@disposable.test`],
  );

  await controlClient.query(
    `INSERT INTO public.profiles (id, display_name)
     VALUES ($1, $2)
     ON CONFLICT (id) DO NOTHING`,
    [userId, displayName],
  );

  await controlClient.query(
    'INSERT INTO public.groups (id, name, created_by) VALUES ($1, $2, $3)',
    [groupId, groupName, userId],
  );

  await controlClient.query(
    'INSERT INTO public.group_members (id, group_id, user_id, display_name) VALUES ($1, $2, $3, $4)',
    [memberId, groupId, userId, displayName],
  );

  if (seedCount > 0) {
    await beginAuthenticatedTx(controlClient, userId);
    try {
      for (let i = 1; i <= seedCount; i += 1) {
        await controlClient.query(
          'INSERT INTO public.group_messages (group_id, body, client_nonce) VALUES ($1, $2, $3)',
          [groupId, `C7 seed message ${i}`, crypto.randomUUID()],
        );
      }
      await controlClient.query('COMMIT');
    } catch (err) {
      await controlClient.query('ROLLBACK').catch(() => {});
      throw err;
    }
  }
}

async function runCleanup({ controlConfig, createdGroupIds, createdUserIds, registry, appPrefix }) {
  const cleanupClient = new Client({
    ...controlConfig,
    application_name: `${appPrefix}_cleanup`.slice(0, 63),
  });

  try {
    await cleanupClient.connect();
    const stream = cleanupClient.connection?.stream;
    if (!stream?.encrypted) {
      throw new Error('Cleanup connection failed TLS verification');
    }

    const trackedBackends = registry.getTrackedBackends();
    for (const backend of trackedBackends) {
      await cleanupClient.query(
        `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
         WHERE pid = $1 AND application_name = $2 AND pid <> pg_backend_pid()`,
        [backend.pid, backend.appName],
      ).catch(() => {});
    }

    await registry.closeAll();

    if (createdGroupIds.length > 0 || createdUserIds.length > 0) {
      await cleanupClient.query('BEGIN');
      try {
        if (createdGroupIds.length > 0) {
          await cleanupClient.query('ALTER TABLE public.group_messages DISABLE TRIGGER trg_group_messages_immutable');
          await cleanupClient.query(
            'DELETE FROM public.group_messages WHERE group_id = ANY($1::uuid[])',
            [createdGroupIds],
          );
          await cleanupClient.query('ALTER TABLE public.group_messages ENABLE TRIGGER trg_group_messages_immutable');
          await cleanupClient.query(
            'DELETE FROM public.group_members WHERE group_id = ANY($1::uuid[])',
            [createdGroupIds],
          );
          await cleanupClient.query(
            'DELETE FROM public.groups WHERE id = ANY($1::uuid[])',
            [createdGroupIds],
          );
        }

        if (createdUserIds.length > 0) {
          await cleanupClient.query(
            'DELETE FROM public.profiles WHERE id = ANY($1::uuid[])',
            [createdUserIds],
          );
          await cleanupClient.query(
            'DELETE FROM auth.users WHERE id = ANY($1::uuid[])',
            [createdUserIds],
          );
        }
        await cleanupClient.query('COMMIT');
      } catch (err) {
        await cleanupClient.query('ROLLBACK').catch(() => {});
        throw err;
      }

      const verifyRes = await cleanupClient.query(
        `SELECT
           (SELECT count(*)::int FROM public.group_messages WHERE group_id = ANY($1::uuid[])) AS remaining_messages,
           (SELECT count(*)::int FROM public.group_members WHERE group_id = ANY($1::uuid[])) AS remaining_members,
           (SELECT count(*)::int FROM public.groups WHERE id = ANY($1::uuid[])) AS remaining_groups,
           (SELECT count(*)::int FROM public.profiles WHERE id = ANY($2::uuid[])) AS remaining_profiles,
           (SELECT count(*)::int FROM auth.users WHERE id = ANY($2::uuid[])) AS remaining_users`,
        [createdGroupIds, createdUserIds],
      );

      const rem = verifyRes.rows?.[0];
      if (
        !rem
        || rem.remaining_messages !== 0
        || rem.remaining_members !== 0
        || rem.remaining_groups !== 0
        || rem.remaining_profiles !== 0
        || rem.remaining_users !== 0
      ) {
        throw new Error(`Post-cleanup residual fixture rows detected: ${JSON.stringify(rem)}`);
      }
      return rem;
    }

    return {
      remaining_messages: 0,
      remaining_members: 0,
      remaining_groups: 0,
      remaining_profiles: 0,
      remaining_users: 0,
    };
  } finally {
    try {
      await cleanupClient.end();
    } catch {
      try {
        cleanupClient.connection?.stream?.destroy();
      } catch {}
    }
  }
}

async function main() {
  const runId = crypto.randomBytes(6).toString('hex');
  const appPrefix = `bharde_c7_${runId}`;
  const createdGroupIds = [];
  const createdUserIds = [];

  let baseConfig;
  let dbUrl = (process.env.BHARDE_C7_TEST_DATABASE_URL || '').trim();
  if (!dbUrl) {
    const runtimeEnv = await loadAiStudioRuntimeEnv();
    dbUrl = (runtimeEnv.BHARDE_C7_TEST_DATABASE_URL || '').trim();
  }
  baseConfig = validateTargetUrl(dbUrl);

  const registry = new SessionRegistry(baseConfig, appPrefix);
  let shuttingDown = false;

  const handleSignal = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`Interrupted by ${signal}; running cleanup...`);
    try {
      await runCleanup({ controlConfig: baseConfig, createdGroupIds, createdUserIds, registry, appPrefix });
    } catch (cleanupErr) {
      const safe = sanitizePgError(cleanupErr);
      console.error(`Cleanup after ${signal} failed: ${safe.message}`);
    }
    process.exit(130);
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  const summary = {
    runId,
    targetRef: EXPECTED_DISPOSABLE_REF,
    productionRefRejected: FORBIDDEN_PRODUCTION_REF,
    identity: null,
    testA: null,
    testB: null,
    cleanup: null,
  };

  try {
    // 1. Control connection + identity verification before any writes
    const control = await registry.openSession('control');
    const idRes = await control.client.query({
      text: "SELECT current_database(), current_user, current_setting('server_version'), current_setting('transaction_read_only')",
      rowMode: 'array',
    });
    const [dbName, dbRole, pgVersion, txReadOnly] = idRes.rows[0] || [];
    if (dbName !== 'postgres' || dbRole !== 'postgres' || txReadOnly !== 'off' || !pgVersion) {
      throw new Error('Target database identity or read-write verification failed');
    }
    summary.identity = { dbName, dbRole, pgVersion, txReadOnly, controlPid: control.pid };

    // ------------------------------------------------------------------------
    // Phase 3 — Test A: Real Rate-Limit Concurrency (20 msgs/min + advisory lock)
    // ------------------------------------------------------------------------
    const userAId = assertValidUuid(crypto.randomUUID(), 'userAId');
    const groupAId = assertValidUuid(crypto.randomUUID(), 'groupAId');
    const memberAId = assertValidUuid(crypto.randomUUID(), 'memberAId');
    createdUserIds.push(userAId);
    createdGroupIds.push(groupAId);

    await seedFixture({
      controlClient: control.client,
      userId: userAId,
      groupId: groupAId,
      memberId: memberAId,
      displayName: `C7 TestA User ${runId}`,
      groupName: `C7 TestA Group ${runId}`,
      seedCount: 19,
    });

    const lockA = await computeExactAdvisoryKey(control.client, groupAId, userAId);
    const sessionA = await registry.openSession('testA_sessionA');
    const sessionB = await registry.openSession('testA_sessionB');
    const observerA = await registry.openSession('testA_observer');

    const distinctPidsA = new Set([sessionA.pid, sessionB.pid, observerA.pid]);
    if (distinctPidsA.size !== 3) {
      throw new Error(`Test A sessions did not get 3 distinct PostgreSQL backend PIDs: ${Array.from(distinctPidsA).join(',')}`);
    }

    // Session A acquires and holds the exact advisory lock inside an explicit transaction
    await beginAuthenticatedTx(sessionA.client, userAId);
    await sessionA.client.query(
      "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.concat('chat_rate:', $1::text, ':', $2::text), 0))",
      [groupAId, userAId],
    );

    // Session B begins an authenticated transaction and attempts the competing message insert
    const nonceA20 = assertValidUuid(crypto.randomUUID(), 'nonceA20');
    const nonceA21 = assertValidUuid(crypto.randomUUID(), 'nonceA21');
    await beginAuthenticatedTx(sessionB.client, userAId);

    let sessionBOutcome = null;
    const sessionBInsertPromise = sessionB.client
      .query(
        'INSERT INTO public.group_messages (group_id, body, client_nonce) VALUES ($1, $2, $3) RETURNING id',
        [groupAId, 'C7 TestA Session B competing overflow message', nonceA21],
      )
      .then((res) => {
        sessionBOutcome = { status: 'SUCCEEDED', sqlState: '00000', rowCount: res.rowCount };
        return sessionBOutcome;
      })
      .catch((err) => {
        const safe = sanitizePgError(err);
        sessionBOutcome = { status: 'ERROR', sqlState: safe.code, message: safe.message };
        return sessionBOutcome;
      });

    // Observer verifies Session B is genuinely blocked by Session A on the exact advisory lock
    const blockingProofA = await observeAdvisoryBlocking({
      observerClient: observerA.client,
      blockerPid: sessionA.pid,
      blockedPid: sessionB.pid,
      blockerAppName: sessionA.appName,
      blockedAppName: sessionB.appName,
      lockInfo: lockA,
      competingInsertPromise: sessionBInsertPromise,
    });

    // Now that blocking is proven, Session A inserts the 20th message and commits
    let sessionAOutcome = null;
    try {
      const ins20 = await sessionA.client.query(
        'INSERT INTO public.group_messages (group_id, body, client_nonce) VALUES ($1, $2, $3) RETURNING id',
        [groupAId, 'C7 TestA Session A 20th message', nonceA20],
      );
      await sessionA.client.query('COMMIT');
      sessionAOutcome = { status: 'COMMITTED', sqlState: '00000', insertedId: ins20.rows[0]?.id };
    } catch (err) {
      await sessionA.client.query('ROLLBACK').catch(() => {});
      const safe = sanitizePgError(err);
      throw new Error(`Test A Session A 20th insert/commit failed unexpectedly: code=${safe.code} msg=${safe.message}`);
    }

    // Session B must resume and fail with SQLSTATE P0429
    await blockingProofA.monitoredCompeting;
    await sessionB.client.query('ROLLBACK').catch(() => {});

    if (!sessionBOutcome || sessionBOutcome.status !== 'ERROR' || sessionBOutcome.sqlState !== 'P0429') {
      throw new Error(`Test A Session B expected SQLSTATE P0429, got: ${JSON.stringify(sessionBOutcome)}`);
    }

    const verifyARes = await observerA.client.query(
      `SELECT
         count(*)::int AS total_group_messages,
         count(*) FILTER (WHERE sender_user_id = $2::uuid AND created_at >= clock_timestamp() - interval '1 minute')::int AS rolling_1m_count,
         count(*) FILTER (WHERE client_nonce = $3::uuid)::int AS unexpected_b_count
       FROM public.group_messages
       WHERE group_id = $1::uuid`,
      [groupAId, userAId, nonceA21],
    );
    const verifyA = verifyARes.rows[0];
    if (verifyA.total_group_messages !== 20 || verifyA.rolling_1m_count !== 20 || verifyA.unexpected_b_count !== 0) {
      throw new Error(`Test A post-condition count mismatch: ${JSON.stringify(verifyA)}`);
    }

    await registry.closeSession(sessionA.client);
    await registry.closeSession(sessionB.client);
    await registry.closeSession(observerA.client);

    summary.testA = {
      status: 'PASS',
      sessionAPid: sessionA.pid,
      sessionBPid: sessionB.pid,
      observerPid: observerA.pid,
      advisoryLockKey: lockA,
      blockingEvidence: {
        blockingPids: blockingProofA.blockingPids,
        waiterEventType: blockingProofA.waiterEventType,
        waiterEvent: blockingProofA.waiterEvent,
        advisoryLocks: blockingProofA.advisoryLocks,
      },
      sessionAOutcome,
      sessionBOutcome,
      counts: verifyA,
    };

    // ------------------------------------------------------------------------
    // Phase 4 — Test B: Duplicate Nonce Concurrency (isolated user & group)
    // ------------------------------------------------------------------------
    const userBId = assertValidUuid(crypto.randomUUID(), 'userBId');
    const groupBId = assertValidUuid(crypto.randomUUID(), 'groupBId');
    const memberBId = assertValidUuid(crypto.randomUUID(), 'memberBId');
    const sharedNonce = assertValidUuid(crypto.randomUUID(), 'sharedNonce');
    createdUserIds.push(userBId);
    createdGroupIds.push(groupBId);

    await seedFixture({
      controlClient: control.client,
      userId: userBId,
      groupId: groupBId,
      memberId: memberBId,
      displayName: `C7 TestB User ${runId}`,
      groupName: `C7 TestB Group ${runId}`,
      seedCount: 19,
    });

    const lockB = await computeExactAdvisoryKey(control.client, groupBId, userBId);
    const sessionB1 = await registry.openSession('testB_session1');
    const sessionB2 = await registry.openSession('testB_session2');
    const observerB = await registry.openSession('testB_observer');

    const distinctPidsB = new Set([sessionB1.pid, sessionB2.pid, observerB.pid]);
    if (distinctPidsB.size !== 3) {
      throw new Error(`Test B sessions did not get 3 distinct PostgreSQL backend PIDs: ${Array.from(distinctPidsB).join(',')}`);
    }

    // Session B1 inserts with sharedNonce inside an open transaction so both sessions overlap
    await beginAuthenticatedTx(sessionB1.client, userBId);
    const b1Ins = await sessionB1.client.query(
      'INSERT INTO public.group_messages (group_id, body, client_nonce) VALUES ($1, $2, $3) RETURNING id',
      [groupBId, 'C7 TestB Duplicate Nonce Message', sharedNonce],
    );

    // While Session B1 holds the advisory lock and uncommitted unique-index row, Session B2 submits the identical nonce
    await beginAuthenticatedTx(sessionB2.client, userBId);
    let sessionB2Outcome = null;
    const sessionB2InsertPromise = sessionB2.client
      .query(
        'INSERT INTO public.group_messages (group_id, body, client_nonce) VALUES ($1, $2, $3) RETURNING id',
        [groupBId, 'C7 TestB Duplicate Nonce Message', sharedNonce],
      )
      .then((res) => {
        sessionB2Outcome = { status: 'SUCCEEDED', sqlState: '00000', rowCount: res.rowCount };
        return sessionB2Outcome;
      })
      .catch((err) => {
        const safe = sanitizePgError(err);
        sessionB2Outcome = {
          status: 'ERROR',
          sqlState: safe.code,
          constraint: safe.constraint,
          message: safe.message,
        };
        return sessionB2Outcome;
      });

    // Observer proves Session B2 is genuinely blocked by Session B1 on the exact advisory lock
    const blockingProofB = await observeAdvisoryBlocking({
      observerClient: observerB.client,
      blockerPid: sessionB1.pid,
      blockedPid: sessionB2.pid,
      blockerAppName: sessionB1.appName,
      blockedAppName: sessionB2.appName,
      lockInfo: lockB,
      competingInsertPromise: sessionB2InsertPromise,
    });

    // Commit Session B1 so Session B2 wakes up, hits idempotency bypass, and triggers 23505
    await sessionB1.client.query('COMMIT');
    const sessionB1Outcome = {
      status: 'COMMITTED',
      sqlState: '00000',
      insertedId: b1Ins.rows[0]?.id,
    };

    await blockingProofB.monitoredCompeting;
    await sessionB2.client.query('ROLLBACK').catch(() => {});

    if (!sessionB2Outcome || sessionB2Outcome.status !== 'ERROR' || sessionB2Outcome.sqlState !== '23505') {
      throw new Error(`Test B Session 2 expected SQLSTATE 23505, got: ${JSON.stringify(sessionB2Outcome)}`);
    }

    const verifyBRes = await observerB.client.query(
      `SELECT
         (SELECT count(*)::int FROM public.group_messages WHERE group_id = $1::uuid) AS total_group_messages,
         count(*)::int AS nonce_row_count,
         min(body) AS stored_body,
         min(sender_user_id::text) AS stored_sender_user_id,
         min(sender_member_id::text) AS stored_sender_member_id
       FROM public.group_messages
       WHERE group_id = $1::uuid AND client_nonce = $2::uuid`,
      [groupBId, sharedNonce],
    );
    const verifyB = verifyBRes.rows[0];
    if (
      verifyB.total_group_messages !== 20
      || verifyB.nonce_row_count !== 1
      || verifyB.stored_body !== 'C7 TestB Duplicate Nonce Message'
      || verifyB.stored_sender_user_id !== userBId
      || verifyB.stored_sender_member_id !== memberBId
    ) {
      throw new Error(`Test B post-condition verification failed: ${JSON.stringify(verifyB)}`);
    }

    await registry.closeSession(sessionB1.client);
    await registry.closeSession(sessionB2.client);
    await registry.closeSession(observerB.client);
    await registry.closeSession(control.client);

    summary.testB = {
      status: 'PASS',
      session1Pid: sessionB1.pid,
      session2Pid: sessionB2.pid,
      observerPid: observerB.pid,
      advisoryLockKey: lockB,
      blockingEvidence: {
        blockingPids: blockingProofB.blockingPids,
        waiterEventType: blockingProofB.waiterEventType,
        waiterEvent: blockingProofB.waiterEvent,
        advisoryLocks: blockingProofB.advisoryLocks,
      },
      session1Outcome: sessionB1Outcome,
      session2Outcome: sessionB2Outcome,
      countsAndIntegrity: verifyB,
    };
  } finally {
    if (!shuttingDown) {
      try {
        summary.cleanup = await runCleanup({
          controlConfig: baseConfig,
          createdGroupIds,
          createdUserIds,
          registry,
          appPrefix,
        });
      } catch (cleanupErr) {
        const safe = sanitizePgError(cleanupErr);
        summary.cleanup = { status: 'FAILED', error: safe.message };
        process.exitCode = 1;
      }
    }
  }

  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  const safe = sanitizePgError(err);
  console.error(`C7_RUNNER_FAILED: code=${safe.code} message=${safe.message}`);
  process.exitCode = 1;
});
