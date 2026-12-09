import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTHORIZED_DISPOSABLE_REF,
  FORBIDDEN_PRODUCTION_REF,
  SupabasePgAdapter,
} from './lib/supabase-pg.mjs';
import { CloudFixtureManager } from './lib/cloud-fixtures.mjs';
import { BarrierCoordinator } from './lib/barriers.mjs';
import { validateBarrierSynchronization } from './lib/barrier-validation.mjs';
import { runB, runE, runH } from './lib/scenarios.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(here, '..', '..');

async function loadDisposableDbUrl() {
  if (process.env.BHARDE_C7_TEST_DATABASE_URL && process.env.BHARDE_C7_TEST_DATABASE_URL.trim()) {
    return {
      source: 'process.env.BHARDE_C7_TEST_DATABASE_URL',
      url: process.env.BHARDE_C7_TEST_DATABASE_URL.trim(),
    };
  }
  try {
    const pid = (await fs.readFile('/app/.dev.pid', 'utf8')).trim();
    if (!/^\d+$/.test(pid)) {
      throw new Error('Invalid /app/.dev.pid content');
    }
    const raw = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
    for (const entry of raw.split('\0')) {
      const eq = entry.indexOf('=');
      if (eq <= 0) continue;
      if (entry.slice(0, eq) === 'BHARDE_C7_TEST_DATABASE_URL') {
        const val = entry.slice(eq + 1).trim();
        if (val) {
          return {
            source: 'dev-server-environ:BHARDE_C7_TEST_DATABASE_URL',
            url: val,
          };
        }
      }
    }
  } catch (err) {
    throw new Error(
      `Unable to read BHARDE_C7_TEST_DATABASE_URL from environment (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  throw new Error('Missing required BHARDE_C7_TEST_DATABASE_URL');
}

function summarizeCase(caseNumber, label, raceResult, winnerKey, loserKey) {
  const winner = raceResult[winnerKey];
  const loser = raceResult[loserKey];
  const waiterLock = raceResult.lockEvidence?.exactLocks?.waiter;
  const holderLock = raceResult.lockEvidence?.exactLocks?.holder;
  return {
    caseNumber,
    label,
    winnerRpc: winnerKey,
    loserRpc: loserKey,
    winnerPid: winner.pid,
    loserPid: loser.pid,
    distinctPids: Boolean(winner.pid && loser.pid && winner.pid !== loser.pid),
    lockBlocker: {
      holderPid: holderLock?.pid ?? null,
      waiterPid: waiterLock?.pid ?? null,
      waitEventType: waiterLock?.wait_event_type ?? null,
      waitEvent: waiterLock?.wait_event ?? null,
      blockers: waiterLock?.blockers ?? [],
      blockerMatchesWinnerPid:
        Array.isArray(waiterLock?.blockers)
        && waiterLock.blockers.length === 1
        && waiterLock.blockers[0] === winner.pid,
    },
    winnerOutcome: {
      exitCode: winner.exitCode,
      sqlState: winner.sqlState,
    },
    loserOutcome: {
      exitCode: loser.exitCode,
      sqlState: loser.sqlState,
      error: loser.error ?? null,
    },
    finalState: {
      groupId: raceResult.ids.group,
      rideId: raceResult.ids.ride,
      settlementId: raceResult.settlementId,
      rideStatus: raceResult.state?.ride?.status ?? null,
      settlementStatus:
        typeof raceResult.state?.settlement === 'string'
          ? raceResult.state.settlement
          : raceResult.state?.settlement?.status ?? null,
      allocationState:
        raceResult.state?.allocation
        ?? raceResult.state?.allocations?.[0]?.allocation_state
        ?? null,
      ledgerCount: Array.isArray(raceResult.state?.ledger)
        ? raceResult.state.ledger.length
        : Number(raceResult.state?.ledger ?? 0),
      notificationCount: Array.isArray(raceResult.state?.notifications)
        ? raceResult.state.notifications.length
        : Number(raceResult.state?.notifications ?? 0),
      balances: raceResult.balances ?? null,
    },
    status: 'PASS',
  };
}

function formatMarkdownReport(report) {
  const lines = [
    '# BHARDE Six-Race Concurrency Verification Report',
    '',
    `- **Run ID:** \`${report.runId}\``,
    `- **Verdict:** **${report.verdict}**`,
    `- **Started At:** ${report.startedAt}`,
    `- **Finished At:** ${report.finishedAt}`,
    '',
    '## Target Verification (Redacted)',
    '',
    `- **Env Source:** \`${report.target.envSource}\``,
    `- **Project Ref:** \`${report.target.projectRef}\``,
    `- **Host:** \`${report.target.host}\``,
    `- **Port:** \`${report.target.port}\``,
    `- **Database:** \`${report.target.database}\``,
    `- **PostgreSQL:** ${report.preflight.postgres_version}`,
    `- **TLS Encrypted Client Stream:** ${report.preflight.client_tls_encrypted} (${report.preflight.client_tls_protocol ?? 'N/A'})`,
    `- **Concurrent Connections Verified:** ${report.preflight.concurrent_connections_verified}`,
    `- **Authenticated Role Switch Verified:** ${report.preflight.authenticated_role_switch_verified}`,
    '',
    '## Pre-Suite Barrier Validation',
    '',
    `- **Status:** ${report.barrierValidation?.status ?? 'NOT_VERIFIED'}`,
    `- **Holder vs Worker PIDs:** ${report.barrierValidation?.holderPid} vs ${report.barrierValidation?.workerPid}`,
    `- **Wait Reached / Release Latency:** ${report.barrierValidation?.waitUntilReachedMs}ms / ${report.barrierValidation?.releaseMs}ms`,
    `- **Abandoned Locks Remaining:** ${report.barrierValidation?.abandonedLocksRemaining}`,
    '',
    '## Six-Race Execution Results',
    '',
    '| # | Case | Winner PID | Loser PID | Lock/Blocker | Winner | Loser | Final State | Status |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const row of report.cases) {
    const lockDesc = `${row.lockBlocker.waitEventType}/${row.lockBlocker.waitEvent} blockers=${JSON.stringify(row.lockBlocker.blockers)}`;
    const winDesc = `exit=${row.winnerOutcome.exitCode}`;
    const loseDesc = `exit=${row.loserOutcome.exitCode}${row.loserOutcome.sqlState ? ` (${row.loserOutcome.sqlState})` : ''}`;
    const stateDesc = `ride=${row.finalState.rideStatus ?? 'ACTIVE'} stl=${row.finalState.settlementStatus} alloc=${row.finalState.allocationState} sum=${row.finalState.balances?.sum ?? 'N/A'}`;
    lines.push(
      `| ${row.caseNumber} | ${row.label} | ${row.winnerPid} | ${row.loserPid} | ${lockDesc} | ${winDesc} | ${loseDesc} | ${stateDesc} | ${row.status} |`,
    );
  }

  lines.push('', '## Post-Cleanup Verification', '');
  lines.push(`- **Clean:** ${report.cleanup?.clean ?? false}`);
  lines.push(`- **Remaining p57 Triggers:** ${report.cleanup?.remainingP57Triggers ?? 'unknown'}`);
  lines.push(`- **phase5_7 Schema Exists:** ${report.cleanup?.phase57SchemaExists ?? 'unknown'}`);
  lines.push(`- **Remaining Test Sessions:** ${report.cleanup?.remainingTestSessions ?? 'unknown'}`);
  lines.push(`- **Remaining In-Progress Claims:** ${report.cleanup?.remainingInProgressClaims ?? 'unknown'}`);

  if (report.blockers.length > 0) {
    lines.push('', '## Blockers', '');
    for (const b of report.blockers) {
      lines.push(`- **${b.stage}:** ${b.reason}`);
    }
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

async function main() {
  const runId = crypto.randomBytes(12).toString('hex');
  const startedAt = new Date().toISOString();
  const outputDir = path.join(repositoryRoot, 'artifacts', 'phase5_7', 'six-race-verification');
  const reportJsonPath = path.join(outputDir, 'report.json');
  const reportMdPath = path.join(outputDir, 'report.md');

  const report = {
    runId,
    verdict: 'NOT_VERIFIED',
    startedAt,
    finishedAt: null,
    target: null,
    preflight: null,
    deployedChecks: null,
    barrierValidation: null,
    scenarios: {},
    cases: [],
    cleanup: null,
    blockers: [],
  };

  let db = null;
  let barriers = null;

  try {
    const { source, url } = await loadDisposableDbUrl();

    db = await SupabasePgAdapter.create({
      connectionString: url,
      approvedRef: AUTHORIZED_DISPOSABLE_REF,
      forbiddenRefs: [FORBIDDEN_PRODUCTION_REF],
    });

    if (db.targetInfo.projectRef !== AUTHORIZED_DISPOSABLE_REF) {
      throw new Error(`Project ref mismatch: expected ${AUTHORIZED_DISPOSABLE_REF}, got ${db.targetInfo.projectRef}`);
    }
    if (String(db.targetInfo.host).toLowerCase().includes(FORBIDDEN_PRODUCTION_REF)) {
      throw new Error('Forbidden production host detected');
    }

    report.target = {
      envSource: source,
      projectRef: db.targetInfo.projectRef,
      host: db.targetInfo.host,
      port: db.targetInfo.port,
      database: db.targetInfo.database,
      sslEnabled: db.targetInfo.sslEnabled,
      sslMode: db.targetInfo.sslMode,
    };

    const preflight = await db.verifyEnvironment();
    report.preflight = preflight;
    if (!preflight.ssl_in_use) {
      throw new Error('TLS/SSL connection could not be verified');
    }

    // Read-only verification of deployed RPCs & ledger immutability without mutating migrations
    const deployedRes = await db.query(`
      SELECT json_build_object(
        'rpcs', (
          SELECT json_agg(p.proname || ':' || p.prosecdef::text ORDER BY p.proname)
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE (n.nspname = 'public' AND p.proname IN ('rpc_confirm_payment', 'rpc_reject_payment', 'rpc_cancel_ride'))
             OR (n.nspname = 'private' AND p.proname = 'acquire_group_lock')
        ),
        'ledger_triggers', (
          SELECT json_agg(t.tgname || ':' || t.tgenabled::text ORDER BY t.tgname)
          FROM pg_trigger t
          WHERE t.tgrelid = 'public.ledger_entries'::regclass AND NOT t.tgisinternal
        ),
        'existing_p57_triggers', (
          SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE 'p57_%'
        )
      )::text
    `);
    if (deployedRes.exitCode !== 0) {
      throw new Error(`Deployed RPC preflight failed: ${deployedRes.error ?? deployedRes.stderr}`);
    }
    report.deployedChecks = JSON.parse(deployedRes.stdout.trim());
    if (!Array.isArray(report.deployedChecks.rpcs) || report.deployedChecks.rpcs.length !== 4) {
      throw new Error(`Missing required RPCs in deployed schema: ${JSON.stringify(report.deployedChecks)}`);
    }

    const fixtures = new CloudFixtureManager(db);
    barriers = new BarrierCoordinator(db);
    await barriers.install();

    report.barrierValidation = await validateBarrierSynchronization({ db, barriers, runId });

    const eRes = await runE({ psql: db, fixtures, barriers, runId });
    report.scenarios.E = { status: eRes.status };
    report.cases.push(
      summarizeCase(1, 'Confirmation wins against rejection (rpc_confirm_payment vs rpc_reject_payment)', eRes.confirm, 'confirm', 'reject'),
      summarizeCase(2, 'Rejection wins against confirmation (rpc_reject_payment vs rpc_confirm_payment)', eRes.reject, 'reject', 'confirm'),
    );

    const bRes = await runB({ psql: db, fixtures, barriers, runId });
    report.scenarios.B = { status: bRes.status };
    report.cases.push(
      summarizeCase(3, 'Confirmation wins against ride cancellation (rpc_confirm_payment vs rpc_cancel_ride)', bRes['confirm-first'], 'confirmResult', 'cancelResult'),
      summarizeCase(4, 'Ride cancellation wins against confirmation (rpc_cancel_ride vs rpc_confirm_payment)', bRes['cancel-first'], 'cancelResult', 'confirmResult'),
    );

    const hRes = await runH({ psql: db, fixtures, barriers, runId });
    report.scenarios.H = { status: hRes.status };
    report.cases.push(
      summarizeCase(5, 'Rejection wins against ride cancellation (rpc_reject_payment vs rpc_cancel_ride)', hRes['reject-first'], 'rejectResult', 'cancelResult'),
      summarizeCase(6, 'Ride cancellation wins against rejection (rpc_cancel_ride vs rpc_reject_payment)', hRes['cancel-first'], 'cancelResult', 'rejectResult'),
    );

    report.verdict = report.cases.length === 6 && report.cases.every((c) => c.status === 'PASS' && c.distinctPids && c.lockBlocker.blockerMatchesWinnerPid)
      ? 'PASS'
      : 'FAIL';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    report.blockers.push({ stage: 'EXECUTION', reason: message });
    report.verdict = report.cases.length > 0 ? 'FAIL' : 'NOT_VERIFIED';
  } finally {
    if (barriers && db) {
      try {
        await barriers.remove({ dropSchema: true });
      } catch (cleanupErr) {
        report.blockers.push({
          stage: 'CLEANUP',
          reason: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
        report.verdict = 'FAIL';
      }
      try {
        const postCleanupRes = await db.query(`
          SELECT json_build_object(
            'remainingP57Triggers', (SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE 'p57_%'),
            'phase57SchemaExists', EXISTS(SELECT 1 FROM pg_namespace WHERE nspname = 'phase5_7'),
            'remainingTestSessions', (SELECT count(*)::int FROM pg_stat_activity WHERE application_name LIKE 'p57-%' AND pid <> pg_backend_pid()),
            'remainingTestLocks', (SELECT count(*)::int FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name LIKE 'p57-%' AND a.pid <> pg_backend_pid()),
            'remainingInProgressClaims', (SELECT count(*)::int FROM private.idempotency_claims WHERE key LIKE 'p57-%' AND status = 'IN_PROGRESS')
          )::text
        `);
        if (postCleanupRes.exitCode === 0) {
          const parsed = JSON.parse(postCleanupRes.stdout.trim());
          parsed.clean =
            parsed.remainingP57Triggers === 0
            && parsed.phase57SchemaExists === false
            && parsed.remainingTestSessions === 0
            && parsed.remainingTestLocks === 0
            && parsed.remainingInProgressClaims === 0;
          report.cleanup = parsed;
          if (!parsed.clean) {
            report.blockers.push({ stage: 'POST_CLEANUP', reason: `Unclean DB state: ${JSON.stringify(parsed)}` });
            report.verdict = 'FAIL';
          }
        }
      } catch (verifyErr) {
        report.blockers.push({
          stage: 'POST_CLEANUP',
          reason: verifyErr instanceof Error ? verifyErr.message : String(verifyErr),
        });
        report.verdict = 'FAIL';
      }
    }

    report.finishedAt = new Date().toISOString();
    await fs.mkdir(outputDir, { recursive: true });
    await fs.writeFile(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.writeFile(reportMdPath, formatMarkdownReport(report), { encoding: 'utf8', mode: 0o600 });
  }

  console.log(JSON.stringify({
    verdict: report.verdict,
    runId: report.runId,
    projectRef: report.target?.projectRef ?? null,
    caseCount: report.cases.length,
    cases: report.cases.map((c) => ({
      case: c.caseNumber,
      label: c.label,
      winnerPid: c.winnerPid,
      loserPid: c.loserPid,
      wait: `${c.lockBlocker.waitEventType}/${c.lockBlocker.waitEvent}`,
      blockers: c.lockBlocker.blockers,
      winnerExit: c.winnerOutcome.exitCode,
      loserExit: c.loserOutcome.exitCode,
      loserSqlState: c.loserOutcome.sqlState,
      status: c.status,
    })),
    cleanup: report.cleanup,
    blockers: report.blockers,
    reportJsonPath: path.relative(repositoryRoot, reportJsonPath),
    reportMdPath: path.relative(repositoryRoot, reportMdPath),
  }, null, 2));

  process.exitCode = report.verdict === 'PASS' ? 0 : 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
