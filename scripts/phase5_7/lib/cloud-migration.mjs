import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { MIGRATION_VERSIONS as BASE_MIGRATION_VERSIONS } from './migration.mjs';

export const MIGRATION_VERSIONS = [
  ...BASE_MIGRATION_VERSIONS.filter((version) => version < '20261202000001'),
  '20261202000001',
  ...BASE_MIGRATION_VERSIONS.filter((version) => version > '20261202000001'),
];

export async function inspectLocalMigrations(repositoryRoot) {
  const dir = path.join(repositoryRoot, 'supabase', 'migrations');
  const entries = await fs.readdir(dir);
  const files = [];
  for (const version of MIGRATION_VERSIONS) {
    const matched = entries.filter((name) => name.startsWith(version));
    if (matched.length === 0) throw new Error(`Missing migration ${version}`);
    if (matched.length > 1) throw new Error(`Ambiguous migration files for ${version}: ${matched.join(', ')}`);
    const file = matched[0];
    const fullPath = path.join(dir, file);
    const source = await fs.readFile(fullPath, 'utf8');
    const sha256 = crypto.createHash('sha256').update(source).digest('hex');
    files.push({ version, file, fullPath, source, sha256 });
  }
  return files;
}

export class CloudMigrationRunner {
  constructor(db, repositoryRoot, evidence, targetLabel) {
    this.db = db;
    this.repositoryRoot = repositoryRoot;
    this.evidence = evidence;
    this.targetLabel = targetLabel;
  }

  async applyAll() {
    const schemaInit = await this.db.query(`
      CREATE SCHEMA IF NOT EXISTS phase5_7;
      CREATE TABLE IF NOT EXISTS phase5_7.migration_ledger (
        version text PRIMARY KEY,
        sha256 text NOT NULL CHECK (char_length(sha256)=64),
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        image_id text,
        run_id text
      );
      CREATE TABLE IF NOT EXISTS phase5_7.worker_ledger (
        application_name text PRIMARY KEY,
        pid bigint,
        started_at timestamptz,
        completed_at timestamptz,
        exit_code integer,
        sqlstate text,
        evidence jsonb
      );
    `);
    if (schemaInit.exitCode !== 0) {
      throw new Error(`Could not initialize phase5_7 ledger tables: ${schemaInit.error ?? schemaInit.stderr}`);
    }

    const hasSchemaMigrationsRes = await this.db.query(
      `SELECT (to_regclass('supabase_migrations.schema_migrations') IS NOT NULL)::text`,
    );
    let supabaseAppliedVersions = new Set();
    if (hasSchemaMigrationsRes.exitCode === 0 && hasSchemaMigrationsRes.stdout.trim() === 'true') {
      const supabaseVersionsRes = await this.db.query(`
        SELECT COALESCE(json_agg(version ORDER BY version), '[]'::json)::text
        FROM supabase_migrations.schema_migrations
      `);
      if (supabaseVersionsRes.exitCode === 0 && supabaseVersionsRes.stdout.trim()) {
        supabaseAppliedVersions = new Set(JSON.parse(supabaseVersionsRes.stdout.trim()));
      }
    }

    const migrations = await inspectLocalMigrations(this.repositoryRoot);
    for (const { version, source, sha256 } of migrations) {
      const existing = await this.db.query(
        `SELECT sha256 FROM phase5_7.migration_ledger WHERE version = $1`,
        { params: [version] },
      );
      if (existing.exitCode !== 0) {
        throw new Error(`Could not query migration ledger for ${version}: ${existing.error ?? existing.stderr}`);
      }
      if (existing.stdout.trim()) {
        const recorded = existing.stdout.trim();
        if (recorded !== sha256) {
          throw new Error(`Migration ledger hash mismatch for ${version}`);
        }
        this.evidence.record('migration', { version, sha256, status: 'ALREADY_COMMITTED' });
        continue;
      }

      if (supabaseAppliedVersions.has(version)) {
        const recordOnly = await this.db.query(
          `INSERT INTO phase5_7.migration_ledger(version, sha256, image_id, run_id)
           VALUES ($1, $2, $3, $4)`,
          { params: [version, sha256, this.targetLabel, this.evidence.runId] },
        );
        if (recordOnly.exitCode !== 0) {
          throw new Error(`Failed to record Supabase migration ${version} in ledger: ${recordOnly.error ?? recordOnly.stderr}`);
        }
        this.evidence.record('migration', { version, sha256, status: 'ALREADY_IN_SUPABASE_MIGRATIONS' });
        continue;
      }

      const escapedVersion = version.replaceAll("'", "''");
      const escapedSha = sha256.replaceAll("'", "''");
      const escapedLabel = String(this.targetLabel).replaceAll("'", "''");
      const escapedRunId = String(this.evidence.runId).replaceAll("'", "''");
      const ledgerSql = `
        INSERT INTO phase5_7.migration_ledger(version, sha256, image_id, run_id)
        VALUES ('${escapedVersion}', '${escapedSha}', '${escapedLabel}', '${escapedRunId}');
      `;
      const result = await this.db.migration(source, ledgerSql);
      if (result.exitCode !== 0) {
        const uncertain = await this.db.query(
          `SELECT sha256 FROM phase5_7.migration_ledger WHERE version = $1`,
          { params: [version] },
        );
        if (uncertain.exitCode === 0 && uncertain.stdout.trim() === sha256) {
          this.evidence.record('migration', { version, sha256, status: 'COMMIT_CONFIRMED_AFTER_CONNECTION_LOSS' });
          continue;
        }
        throw new Error(`Migration ${version} failed: ${result.stderr || result.stdout}`);
      }
      this.evidence.record('migration', { version, sha256, status: 'COMMITTED' });
    }
  }

  async verifyDefinitions() {
    const definitions = {
      acquire_group_lock: "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND p.proname='acquire_group_lock'",
      claim_idempotency: "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND p.proname='claim_idempotency'",
      report_payment: "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='rpc_report_payment'",
      confirm_payment: "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='rpc_confirm_payment'",
      reject_payment: "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='rpc_reject_payment'",
      cancel_ride: "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='rpc_cancel_ride'",
      report_refund: "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='rpc_report_refund'",
      confirm_refund: "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='rpc_confirm_refund'",
    };

    const verifiedHashes = {};
    const rawDefs = {};
    for (const [name, sql] of Object.entries(definitions)) {
      const result = await this.db.query(sql);
      if (result.exitCode !== 0 || !result.stdout.trim()) {
        throw new Error(`Missing final definition: ${name}`);
      }
      rawDefs[name] = result.stdout;
      verifiedHashes[name] = crypto.createHash('sha256').update(result.stdout).digest('hex');
    }
    this.evidence.record('final_definitions', verifiedHashes);

    // Verify Phase 5.7 remediated markers exist in live definitions
    const requiredMarkers = [
      ['cancel_ride', ['char_length', 'left(', '280']],
      ['report_payment', ['INVALID_ALLOCATION_ENTRY', 'invalid_text_representation', 'numeric_value_out_of_range']],
      ['report_refund', ['RIDE_NOT_CANCELLED', 'INVALID_ALLOCATION_ENTRY', 'RECEIVING_MEMBER_NOT_ACTIVE']],
      ['confirm_refund', ['RIDE_NOT_CANCELLED']],
    ];
    for (const [fnName, markers] of requiredMarkers) {
      const def = rawDefs[fnName];
      for (const marker of markers) {
        if (!def.includes(marker)) {
          throw new Error(`Live function ${fnName} is missing Phase 5.7 remediation marker "${marker}"`);
        }
      }
    }

    const protections = await this.db.query(`
      SELECT json_build_object(
        'ledger_update_or_delete_trigger',
          EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.ledger_entries'::regclass AND tgname='trg_ledger_entries_append_only'),
        'ledger_truncate_trigger',
          EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.ledger_entries'::regclass AND tgname='trg_ledger_entries_no_truncate'),
        'notification_recipient_policy',
          EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='notifications' AND policyname='notifications_select_recipient'),
        'rls_enabled_table_count',
          (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname='public' AND c.relkind='r' AND c.relrowsecurity=true),
        'security_definer_rpcs',
          (SELECT json_agg(p.proname ORDER BY p.proname)
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='public'
             AND p.proname IN ('rpc_cancel_ride','rpc_report_payment','rpc_confirm_payment','rpc_reject_payment','rpc_report_refund','rpc_confirm_refund','rpc_reject_refund')
             AND p.prosecdef=true),
        'anon_exec_blocked',
          NOT EXISTS(
            SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
            WHERE n.nspname='public'
              AND p.proname IN ('rpc_cancel_ride','rpc_report_payment','rpc_confirm_payment','rpc_reject_payment','rpc_report_refund','rpc_confirm_refund','rpc_reject_refund')
              AND has_function_privilege('anon', p.oid, 'EXECUTE')
          ),
        'authenticated_exec_granted',
          (SELECT count(*) = 7 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='public'
             AND p.proname IN ('rpc_cancel_ride','rpc_report_payment','rpc_confirm_payment','rpc_reject_payment','rpc_report_refund','rpc_confirm_refund','rpc_reject_refund')
             AND has_function_privilege('authenticated', p.oid, 'EXECUTE')),
        'migration_count',
          (SELECT count(*) FROM phase5_7.migration_ledger)
      )::text
    `);
    if (protections.exitCode !== 0 || !protections.stdout.trim()) {
      throw new Error('Could not verify migration protections');
    }

    const parsedProtections = JSON.parse(protections.stdout.trim());
    if (
      parsedProtections.ledger_update_or_delete_trigger !== true
      || parsedProtections.ledger_truncate_trigger !== true
      || parsedProtections.notification_recipient_policy !== true
      || Number(parsedProtections.rls_enabled_table_count) < 12
      || !Array.isArray(parsedProtections.security_definer_rpcs)
      || parsedProtections.security_definer_rpcs.length !== 7
      || parsedProtections.anon_exec_blocked !== true
      || parsedProtections.authenticated_exec_granted !== true
      || Number(parsedProtections.migration_count) !== MIGRATION_VERSIONS.length
    ) {
      throw new Error(`Migration protection check failed: ${protections.stdout.trim()}`);
    }
    this.evidence.record('protections', parsedProtections);
    return parsedProtections;
  }
}
