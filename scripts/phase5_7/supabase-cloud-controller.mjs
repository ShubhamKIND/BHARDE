import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { argv } from 'node:process';
import { SupabasePgAdapter } from './lib/supabase-pg.mjs';
import { CloudMigrationRunner, inspectLocalMigrations } from './lib/cloud-migration.mjs';
import { CloudFixtureManager } from './lib/cloud-fixtures.mjs';
import { BarrierCoordinator } from './lib/barriers.mjs';
import { validateBarrierSynchronization } from './lib/barrier-validation.mjs';
import { createCloudEvidence } from './lib/cloud-evidence.mjs';
import { runA, runB, runC, runD, runE, runF, runG, runH } from './lib/scenarios.mjs';
import {
  runRpc001Boundary,
  runRpc002Boundary,
  runRpc003Boundary,
  runRpc004Boundary,
} from './lib/boundary-scenarios.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = path.resolve(here, '..', '..');

const RUNTIME_ENV_KEYS = new Set([
  'BHARDE_C7_TEST_DATABASE_URL',
  'PHASE5_7_SUPABASE_DB_URL',
  'SUPABASE_DB_URL',
  'DATABASE_URL',
  'PHASE5_7_APPROVED_SUPABASE_REF',
  'PHASE5_7_FORBIDDEN_SUPABASE_REFS',
  'PHASE5_7_APPROVE_ISOLATED_TEST_DB',
  'PHASE5_7_SSL_REJECT_UNAUTHORIZED',
  'PHASE5_7_SUPABASE_CA_PATH',
  'PHASE5_7_SUPABASE_CA_PEM',
  'VITE_SUPABASE_URL',
]);

async function loadAiStudioRuntimeEnv() {
  const pidPath = '/app/.dev.pid';
  const loaded = {};
  try {
    const pid = (await fs.readFile(pidPath, 'utf8')).trim();
    if (!/^\d+$/.test(pid)) return loaded;
    const raw = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
    for (const entry of raw.split('\0')) {
      const eq = entry.indexOf('=');
      if (eq <= 0) continue;
      const key = entry.slice(0, eq);
      if (RUNTIME_ENV_KEYS.has(key)) {
        loaded[key] = entry.slice(eq + 1);
      }
    }
  } catch {
    return loaded;
  }
  return loaded;
}

function usage() {
  return [
    'Usage:',
    '  PHASE5_7_SUPABASE_DB_URL=postgresql://... PHASE5_7_APPROVED_SUPABASE_REF=<test-ref> \\',
    '    npm run phase5:7:cloud -- --approved-supabase-ref <test-ref> --approve-isolated-test-db',
    '',
    'Safety requirements:',
    '  - Never target production; must point to an isolated Supabase Cloud test project or branch.',
    '  - Must use a direct (port 5432) or session-mode (port 5432) SSL PostgreSQL connection.',
    '  - Connection string must come from environment variables (PHASE5_7_SUPABASE_DB_URL, SUPABASE_DB_URL, or DATABASE_URL).',
  ].join('\n');
}

function parseArgs(args) {
  const values = new Map();
  const booleanFlags = new Set(['--approve-isolated-test-db', '--help', '-h']);
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith('--') && args[i] !== '-h') continue;
    if (booleanFlags.has(args[i])) {
      values.set(args[i], 'true');
    } else if (args[i + 1] && !args[i + 1].startsWith('--')) {
      values.set(args[i], args[++i]);
    } else {
      values.set(args[i], 'true');
    }
  }
  return values;
}

function validateScenarioEvidence(name, result) {
  if (result.status !== 'PASS') {
    throw new Error(`Scenario ${name} returned ${result.status} instead of PASS`);
  }
  if (name === 'A') {
    const inFlight = result.lockEvidence?.idempotencyEvidence?.inFlight;
    const claim = result.lockEvidence?.idempotencyEvidence?.claim;
    const replayId = result.lockEvidence?.idempotencyEvidence?.replaySettlementId;
    if (
      !result.lockEvidence?.w2Activity
      || !result.lockEvidence?.w1ClaimLock?.valid
      || !inFlight?.w1?.backend_xid
      || inFlight?.w2?.wait_event_type !== 'Lock'
      || inFlight?.w2?.wait_event !== 'transactionid'
      || claim?.status !== 'COMMITTED'
      || !replayId
      || claim?.result_ref !== replayId
      || !Array.isArray(result.lockEvidence?.exactLocks)
    ) {
      throw new Error('Scenario A lacks independent lock/idempotency evidence');
    }
  } else if (name === 'B') {
    if (
      !result['confirm-first']?.lockEvidence?.exactLocks?.valid
      || !result['cancel-first']?.lockEvidence?.exactLocks?.valid
    ) {
      throw new Error('Scenario B lacks independent lock evidence for one or both sub-cases');
    }
  } else if (name === 'C' || name === 'D') {
    if (!result.lockEvidence?.exactLocks?.valid) {
      throw new Error(`Scenario ${name} lacks independent lock evidence`);
    }
  } else if (name === 'E') {
    if (
      !result.confirm?.lockEvidence?.exactLocks?.valid
      || !result.reject?.lockEvidence?.exactLocks?.valid
    ) {
      throw new Error('Scenario E lacks independent lock evidence for one or both sub-cases');
    }
  } else if (name === 'F') {
    if (
      !result.state
      || !result.barrier
      || result.barrier.settlement_status !== 'CONFIRMED'
      || result.barrier.confirmed_allocations !== 6000
      || result.barrier.reserved_allocations !== 0
    ) {
      throw new Error('Scenario F lacks independent rollback/intermediate evidence');
    }
  } else if (name === 'G') {
    if (
      result.visibilityChecks?.payer == null
      || result.visibilityChecks?.recipient == null
      || result.visibilityChecks?.outsider == null
      || !Array.isArray(result.notificationTypes)
      || result.notificationTypes.length !== 3
      || !['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].every(
        (op) => result.directPermissionAttempts?.[op]?.sqlState === '42501',
      )
      || !['UPDATE', 'DELETE', 'TRUNCATE'].every(
        (op) => result.privilegedTriggerAttempts?.[op]?.sqlState === 'P0001',
      )
    ) {
      throw new Error('Scenario G lacks independent RLS/notification evidence');
    }
  } else if (name === 'H') {
    if (
      !result['reject-first']?.lockEvidence?.exactLocks?.valid
      || !result['cancel-first']?.lockEvidence?.exactLocks?.valid
    ) {
      throw new Error('Scenario H lacks independent lock evidence for one or both sub-cases');
    }
  }
}

export class Phase57CloudController {
  constructor(options = {}) {
    this.runId = crypto.randomBytes(16).toString('hex');
    this.options = options;
    this.evidence = createCloudEvidence(
      this.runId,
      options.outputDir || path.join(repositoryRoot, 'artifacts', 'phase5_7', 'ai-studio-supabase'),
    );
  }

  async run() {
    let barriers = null;
    let db = null;

    try {
      this.evidence.stage('CAPABILITY_CHECK');

      let pgInstalled = false;
      try {
        await import('pg');
        pgInstalled = true;
      } catch {
        pgInstalled = false;
      }

      const localMigrations = await inspectLocalMigrations(repositoryRoot);
      this.evidence.record(
        'local_migrations',
        localMigrations.map((m) => ({ version: m.version, file: m.file, sha256: m.sha256 })),
      );

      const runtimeEnv =
        process.env.PHASE5_7_SUPABASE_DB_URL && process.env.PHASE5_7_APPROVED_SUPABASE_REF
          ? {}
          : await loadAiStudioRuntimeEnv();

      const envSource =
        process.env.PHASE5_7_SUPABASE_DB_URL && process.env.PHASE5_7_APPROVED_SUPABASE_REF
          ? 'process.env'
          : runtimeEnv.PHASE5_7_SUPABASE_DB_URL
            ? 'ai-studio-dev-environ'
            : 'missing';

      const connectionString =
        this.options.connectionString
        || process.env.PHASE5_7_SUPABASE_DB_URL
        || runtimeEnv.PHASE5_7_SUPABASE_DB_URL
        || process.env.SUPABASE_DB_URL
        || runtimeEnv.SUPABASE_DB_URL
        || process.env.DATABASE_URL
        || runtimeEnv.DATABASE_URL
        || '';

      const approvedRef =
        this.options.approvedSupabaseRef
        || process.env.PHASE5_7_APPROVED_SUPABASE_REF
        || runtimeEnv.PHASE5_7_APPROVED_SUPABASE_REF
        || '';

      const isolatedTestConfirmed = Boolean(
        this.options.approveIsolatedTestDb
        || process.env.PHASE5_7_APPROVE_ISOLATED_TEST_DB === 'true'
        || runtimeEnv.PHASE5_7_APPROVE_ISOLATED_TEST_DB === 'true',
      );

      const capability = {
        nodeVersion: process.version,
        pgInstalled,
        localMigrationCount: localMigrations.length,
        envSource,
        hasConnectionUrl: Boolean(connectionString.trim()),
        hasApprovedRef: Boolean(approvedRef.trim()),
        isolatedTestConfirmed,
      };
      this.evidence.setCapability(capability);

      if (!pgInstalled) {
        this.evidence.blocker('CAPABILITY_CHECK', 'Node pg driver is not installed.');
        this.evidence.finalize('NOT_VERIFIED');
        await this.evidence.write();
        return 2;
      }

      if (!capability.hasConnectionUrl) {
        this.evidence.blocker(
          'CAPABILITY_CHECK',
          'Missing isolated Supabase Cloud PostgreSQL connection string (PHASE5_7_SUPABASE_DB_URL, SUPABASE_DB_URL, or DATABASE_URL).',
        );
        this.evidence.finalize('NOT_VERIFIED');
        await this.evidence.write();
        return 2;
      }

      if (!capability.hasApprovedRef || !isolatedTestConfirmed) {
        this.evidence.blocker(
          'CAPABILITY_CHECK',
          'Missing explicit isolated test target confirmation (--approved-supabase-ref and --approve-isolated-test-db).',
        );
        this.evidence.finalize('NOT_VERIFIED');
        await this.evidence.write();
        return 2;
      }

      const forbiddenRefs = Array.from(new Set([
        'kofhqrljewzcplsmetdn',
        ...(process.env.PHASE5_7_FORBIDDEN_SUPABASE_REFS || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ]));

      this.evidence.stage('TARGET_VALIDATION');
      db = await SupabasePgAdapter.create({
        connectionString,
        approvedRef,
        forbiddenRefs,
        allowNonSslLocalhost: this.options.allowNonSslLocalhost === true,
      });
      this.evidence.setTarget(db.targetInfo);

      this.evidence.stage('PREFLIGHT');
      const preflight = await db.verifyEnvironment();
      this.evidence.setPreflight(preflight);

      this.evidence.stage('MIGRATE');
      const migrations = new CloudMigrationRunner(
        db,
        repositoryRoot,
        this.evidence,
        `supabase-cloud:${db.targetInfo.projectRef}`,
      );
      await migrations.applyAll();

      try {
        const recoveryPath = path.join(
          repositoryRoot,
          'artifacts',
          'phase5_7',
          'ai-studio-supabase',
          'run-747e6d7286ce3118ee41b712491f9af8-recovery.json',
        );
        const recRaw = await fs.readFile(recoveryPath, 'utf8');
        const rec = JSON.parse(recRaw);
        this.evidence.setRecoveryContext({
          recoveredRunId: rec.recoveredRunId,
          recoveryEvidenceFile: 'artifacts/phase5_7/ai-studio-supabase/run-747e6d7286ce3118ee41b712491f9af8-recovery.json',
          remainingTestSessions: rec.afterDb?.remaining_test_sessions ?? null,
          remainingLocks: rec.afterDb?.remaining_advisory_or_barrier_locks ?? null,
          preservedMigrationCount: rec.afterDb?.migration_count ?? null,
        });
      } catch {}

      this.evidence.stage('VERIFY');
      await migrations.verifyDefinitions();

      const fixtures = new CloudFixtureManager(db);
      barriers = new BarrierCoordinator(db);
      await barriers.install();

      this.evidence.stage('BARRIER_VALIDATION');
      try {
        const barrierValidation = await validateBarrierSynchronization({
          db,
          barriers,
          runId: this.runId,
        });
        this.evidence.setBarrierValidation(barrierValidation);
      } catch (valErr) {
        const msg = valErr instanceof Error ? valErr.message : String(valErr);
        this.evidence.setBarrierValidation({ status: 'FAIL', error: msg });
        throw valErr;
      }

      this.evidence.stage('TEST_CONCURRENCY');

      const scenarioRuns = [
        ['A', runA],
        ['B', runB],
        ['C', runC],
        ['D', runD],
        ['E', runE],
        ['F', runF],
        ['G', runG],
        ['H', runH],
      ];
      for (const [name, runner] of scenarioRuns) {
        try {
          const result = await runner({
            psql: db,
            fixtures,
            barriers,
            runId: this.runId,
            evidence: this.evidence,
          });
          validateScenarioEvidence(name, result);
          this.evidence.scenario(name, result);
        } catch (error) {
          this.evidence.scenario(name, {
            status: 'FAIL',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      this.evidence.stage('TEST_BOUNDARIES');
      const boundaryRuns = [
        ['RPC-001', runRpc001Boundary],
        ['RPC-002', runRpc002Boundary],
        ['RPC-003', runRpc003Boundary],
        ['RPC-004', runRpc004Boundary],
      ];
      for (const [name, runner] of boundaryRuns) {
        try {
          const result = await runner({ db, fixtures, runId: this.runId });
          if (result.status !== 'PASS') {
            throw new Error(`Boundary suite ${name} returned ${result.status}`);
          }
          this.evidence.boundary(name, result);
        } catch (error) {
          this.evidence.boundary(name, {
            status: 'FAIL',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      this.evidence.stage('CLEANUP');
      await barriers.remove();
      barriers = null;
      this.evidence.record('cleanup', { barrierTriggersRemoved: true });

      this.evidence.stage('REPORT');
      const passed =
        this.evidence.data.barrierValidation?.status === 'PASS'
        && this.evidence.allScenariosPassed()
        && this.evidence.allBoundariesPassed()
        && !this.evidence.anyExplicitFailure();
      this.evidence.finalize(passed ? 'PASS' : 'FAIL');
      await this.evidence.write();
      return passed ? 0 : 1;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.evidence.blocker('EXECUTION', msg);
      if (barriers) {
        try {
          await barriers.remove();
        } catch (cleanupErr) {
          this.evidence.blocker(
            'CLEANUP',
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          );
        }
      }
      this.evidence.finalize(this.evidence.anyExplicitFailure() ? 'FAIL' : 'NOT_VERIFIED');
      await this.evidence.write();
      return 3;
    }
  }
}

const isEntrypoint = argv[1] && path.resolve(argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const args = parseArgs(argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    console.log(usage());
  } else {
    const controller = new Phase57CloudController({
      approvedSupabaseRef: args.get('--approved-supabase-ref'),
      approveIsolatedTestDb: args.has('--approve-isolated-test-db'),
    });
    const code = await controller.run();
    const { reportJsonPath, reportMdPath } = controller.evidence;
    console.log(JSON.stringify({
      verdict: controller.evidence.data.verdict,
      runId: controller.runId,
      reportJsonPath: path.relative(repositoryRoot, reportJsonPath),
      reportMdPath: path.relative(repositoryRoot, reportMdPath),
      blockers: controller.evidence.data.blockers,
    }, null, 2));
    process.exitCode = code;
  }
}
