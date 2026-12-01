import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { argv } from 'node:process';
import { createEvidence } from './lib/evidence.mjs';
import { DockerAdapter } from './lib/docker.mjs';
import { PsqlAdapter } from './lib/psql.mjs';
import { MigrationRunner } from './lib/migration.mjs';
import { FixtureManager } from './lib/fixtures.mjs';
import { BarrierCoordinator } from './lib/barriers.mjs';
import { runA, runB, runC, runD, runE, runF, runG } from './lib/scenarios.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = path.resolve(here, '..', '..');

function usage() {
  return [
    'Usage:',
    '  npm run phase5:7 -- --approved-image-id sha256:... --approved-image-digest sha256:... [--approve-teardown]',
    '',
    'The image ID and digest must match the already-inspected local supabase/postgres:15.20.0.004 image.',
    'No image is pulled or substituted. Execution itself remains opt-in; this implementation is never run by a build/test command.',
  ].join('\n');
}

function parseArgs(args) {
  const values = new Map();
  const booleanFlags = new Set(['--approve-teardown', '--help', '-h']);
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

export class Phase57Controller {
  /** @param {{approvedImageId:string,approvedImageDigest:string,approveTeardown:boolean}} options */
  constructor(options) {
    this.runId = crypto.randomBytes(16).toString('hex');
    this.options = options;
    this.resourceNames = {
      container: `bharde-p57-pg15-${this.runId}`,
      volume: `bharde-p57-data-${this.runId}`,
      network: `bharde-p57-net-${this.runId}`,
    };
    this.labels = {
      'bharde.phase5_7.run_id': this.runId,
      'bharde.phase5_7.purpose': 'database-concurrency',
      'bharde.phase5_7.image': 'supabase-postgres-15.20.0.004',
    };
    this.evidence = createEvidence(this.runId);
  }

  async run() {
    const docker = new DockerAdapter(this.resourceNames, this.labels);
    let resourcesCreated = false;
    let baseline;

    try {
      this.evidence.stage('PREFLIGHT');
      baseline = await docker.captureBaseline();
      this.evidence.record('baseline', baseline);
      await docker.verifyNoNamedResourceCollisions();

      await docker.verifyLocalImage({
        tag: 'supabase/postgres:15.20.0.004',
        approvedImageId: this.options.approvedImageId,
        approvedImageDigest: this.options.approvedImageDigest,
      });

      this.evidence.stage('CREATE');
      await docker.createResources(this.options.postgresPassword);
      resourcesCreated = true;

      this.evidence.stage('BOOTSTRAP');
      await docker.startDisposableContainer();
      await docker.waitForInitdb({
        password: this.options.postgresPassword,
      });

      const psql = new PsqlAdapter(docker);
      await docker.verifyBootstrap(psql);

      this.evidence.stage('MIGRATE');
      const migrations = new MigrationRunner(docker, psql, repositoryRoot, this.evidence, this.options.approvedImageId);
      await migrations.applyAll();

      this.evidence.stage('VERIFY');
      await migrations.verifyDefinitions();

      this.evidence.stage('TEST');
      const fixtures = new FixtureManager(psql);
      const barriers = new BarrierCoordinator(psql);
      await barriers.install();

      const scenarioRuns = [
        ['A', runA],
        ['B', runB],
        ['C', runC],
        ['D', runD],
        ['E', runE],
        ['F', runF],
        ['G', runG],
      ];
      for (const [name, runner] of scenarioRuns) {
        try {
          const result = await runner({ psql, fixtures, barriers, runId: this.runId, evidence: this.evidence });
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
          }
          if (name === 'F') {
            if (
              !result.state
              || !result.barrier
              || result.barrier.settlement_status !== 'CONFIRMED'
              || result.barrier.confirmed_allocations !== 6000
              || result.barrier.reserved_allocations !== 0
            ) {
              throw new Error('Scenario F lacks independent rollback/intermediate evidence');
            }
          }
          if (name === 'G') {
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
          }
          this.evidence.scenario(name, result);
        } catch (error) {
          this.evidence.scenario(name, {
            status: 'NOT_VERIFIED',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      await barriers.remove();
      this.evidence.stage('REPORT');

      const teardownReady = this.options.approveTeardown;
      if (!teardownReady) {
        this.evidence.record('teardown', {
          status: 'NOT_APPROVED',
          resourcesPreservedForInvestigation: resourcesCreated,
        });
        this.evidence.finalize('NOT_VERIFIED');
        await this.evidence.write();
        return 2;
      }

      this.evidence.stage('TEARDOWN');
      await docker.teardownAfterExactIdentityChecks(baseline);
      this.evidence.record('teardown', { status: 'COMPLETED', exactIdentityVerified: true });
      this.evidence.finalize(this.evidence.allScenariosPassed() ? 'PASS' : 'FAIL');
      await this.evidence.write();
      return this.evidence.allScenariosPassed() ? 0 : 1;
    } catch (error) {
      this.evidence.record('abort', {
        status: 'NOT_VERIFIED',
        error: error instanceof Error ? error.message : String(error),
        resourcesCreated,
        resourceNames: this.resourceNames,
        labels: this.labels,
      });
      this.evidence.finalize('NOT_VERIFIED');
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
    const approvedImageId = args.get('--approved-image-id');
    const approvedImageDigest = args.get('--approved-image-digest');
    if (!approvedImageId?.startsWith('sha256:') || !approvedImageDigest?.startsWith('sha256:')) {
      console.error(usage());
      process.exitCode = 2;
    } else {
      const controller = new Phase57Controller({
        approvedImageId,
        approvedImageDigest,
        approveTeardown: args.has('--approve-teardown'),
        postgresPassword: `p57-${crypto.randomBytes(32).toString('hex')}`,
      });
      process.exitCode = await controller.run();
    }
  }
}
