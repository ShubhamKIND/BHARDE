import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const MIGRATION_VERSIONS = [
  ...Array.from({ length: 10 }, (_, index) =>
    `202611280000${String(index + 1).padStart(2, '0')}`,
  ),
  '20261201000001',
  '20261202000001',
  '20261203000001',
  '20261203000002',
  '20261203000003',
];

export class MigrationRunner {
  constructor(docker, psql, repositoryRoot, evidence, approvedImageId) {
    this.docker = docker;
    this.psql = psql;
    this.repositoryRoot = repositoryRoot;
    this.evidence = evidence;
    this.approvedImageId = approvedImageId;
  }

  async applyAll() {
    const schemaInit = await this.psql.query(`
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

    const dir = path.join(this.repositoryRoot, 'supabase', 'migrations');
    const entries = await fs.readdir(dir);
    for (const version of MIGRATION_VERSIONS) {
      const matched = entries.filter((name) => name.startsWith(version));
      if (matched.length === 0) throw new Error(`Missing migration ${version}`);
      if (matched.length > 1) throw new Error(`Ambiguous migration files for ${version}: ${matched.join(', ')}`);
      const file = matched[0];
      const fullPath = path.join(dir, file);
      const source = await fs.readFile(fullPath, 'utf8');
      const sha256 = crypto.createHash('sha256').update(source).digest('hex');

      const existing = await this.psql.query(
        `SELECT sha256 FROM phase5_7.migration_ledger WHERE version='${version}'`,
      );
      if (existing.exitCode !== 0) {
        throw new Error(`Could not query migration ledger for ${version}: ${existing.error ?? existing.stderr}`);
      }
      if (existing.stdout.trim()) {
        const recorded = existing.stdout.trim();
        if (recorded !== sha256) throw new Error(`Migration ledger hash mismatch for ${version}`);
        this.evidence.record('migration', { version, sha256, status: 'ALREADY_COMMITTED' });
        continue;
      }

      const ledgerSql = `
        INSERT INTO phase5_7.migration_ledger(version, sha256, image_id, run_id)
        VALUES ('${version}', '${sha256}', '${this.approvedImageId}', '${this.evidence.runId}');
      `;
      const result = await this.psql.migration(source, ledgerSql);
      if (result.exitCode !== 0) {
        const uncertain = await this.psql.query(
          `SELECT sha256 FROM phase5_7.migration_ledger WHERE version='${version}'`,
        );
        if (uncertain.exitCode === 0 && uncertain.stdout.trim() === sha256) {
          this.evidence.record('migration', { version, sha256, status: 'COMMIT_CONFIRMED_AFTER_CONNECTION_LOSS' });
          continue;
        }
        throw new Error(`Migration ${version} failed and no matching ledger row committed: ${result.stderr || result.stdout}`);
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
    const verified = {};
    for (const [name, sql] of Object.entries(definitions)) {
      const result = await this.psql.query(sql);
      if (result.exitCode !== 0 || !result.stdout.trim()) throw new Error(`Missing final definition: ${name}`);
      verified[name] = crypto.createHash('sha256').update(result.stdout).digest('hex');
    }
    this.evidence.record('final_definitions', verified);

    const protections = await this.psql.query(`
      SELECT json_build_object(
        'ledger_update_or_delete_trigger',
          EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.ledger_entries'::regclass AND tgname='trg_ledger_entries_append_only'),
        'ledger_truncate_trigger',
          EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.ledger_entries'::regclass AND tgname='trg_ledger_entries_no_truncate'),
        'notification_recipient_policy',
          EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='notifications' AND policyname='notifications_select_recipient'),
        'migration_count',
          (SELECT count(*) FROM phase5_7.migration_ledger)
      )::text
    `);
    if (protections.exitCode !== 0 || !protections.stdout.trim()) {
      throw new Error('Could not verify migration protections');
    }
    let parsedProtections;
    try {
      parsedProtections = JSON.parse(protections.stdout.trim());
    } catch {
      throw new Error('Migration protections query returned invalid JSON');
    }
    if (
      parsedProtections.ledger_update_or_delete_trigger !== true
      || parsedProtections.ledger_truncate_trigger !== true
      || parsedProtections.notification_recipient_policy !== true
      || Number(parsedProtections.migration_count) !== MIGRATION_VERSIONS.length
    ) {
      throw new Error(`Migration protection check failed: ${protections.stdout.trim()}`);
    }
    this.evidence.record('protections', parsedProtections);
  }
}
