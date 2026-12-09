import fs from 'node:fs/promises';
import path from 'node:path';

export function createCloudEvidence(runId, outputDir) {
  const resolvedDir = outputDir || path.resolve(process.cwd(), 'artifacts', 'phase5_7', 'ai-studio-supabase');
  const reportJsonPath = path.join(resolvedDir, 'report.json');
  const reportMdPath = path.join(resolvedDir, 'report.md');
  const runReportJsonPath = path.join(resolvedDir, `run-${runId}-report.json`);
  const runReportMdPath = path.join(resolvedDir, `run-${runId}-report.md`);

  const data = {
    runId,
    environment: 'google-ai-studio-supabase-cloud',
    verdict: 'NOT_VERIFIED',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    recoveryContext: null,
    capability: null,
    target: null,
    preflight: null,
    barrierValidation: null,
    stages: [],
    records: [],
    scenarios: {},
    boundaries: {},
    blockers: [],
  };

  function formatMarkdown() {
    const lines = [
      '# BHARDE Phase 5.7 — AI Studio + Supabase Cloud Verification Report',
      '',
      `- **Run ID:** \`${data.runId}\``,
      `- **Verdict:** **${data.verdict}**`,
      `- **Started At:** ${data.startedAt}`,
      `- **Finished At:** ${data.finishedAt ?? 'N/A'}`,
      '',
    ];

    if (data.recoveryContext) {
      lines.push('## 0. Prior Run Recovery & State Preservation', '');
      lines.push(`- **Recovered Run ID:** \`${data.recoveryContext.recoveredRunId}\``);
      lines.push(`- **Recovery Evidence File:** \`${data.recoveryContext.recoveryEvidenceFile}\``);
      lines.push(`- **Remaining Stalled Sessions After Recovery:** ${data.recoveryContext.remainingTestSessions}`);
      lines.push(`- **Remaining Advisory/Barrier Locks After Recovery:** ${data.recoveryContext.remainingLocks}`);
      lines.push(`- **Preserved Migration Count:** ${data.recoveryContext.preservedMigrationCount}`);
      lines.push('');
    }

    if (data.capability) {
      lines.push('## 1. AI Studio Execution Capability', '');
      lines.push(`- **Node.js:** ${data.capability.nodeVersion}`);
      lines.push(`- **pg Driver Installed:** ${data.capability.pgInstalled}`);
      lines.push(`- **Local Migration Count:** ${data.capability.localMigrationCount ?? 'N/A'}`);
      lines.push(`- **DB Connection URL Configured:** ${data.capability.hasConnectionUrl}`);
      lines.push(`- **Approved Test Project Ref Configured:** ${data.capability.hasApprovedRef}`);
      lines.push(`- **Isolated Test DB Confirmation Flag:** ${data.capability.isolatedTestConfirmed}`);
      lines.push('');
    }

    if (data.target) {
      lines.push('## 2. Target Database (Redacted)', '');
      lines.push(`- **Host:** \`${data.target.host}\``);
      lines.push(`- **Port:** \`${data.target.port}\``);
      lines.push(`- **Database:** \`${data.target.database}\``);
      lines.push(`- **Project Ref:** \`${data.target.projectRef}\``);
      lines.push(`- **SSL Enabled:** ${data.target.sslEnabled} (mode=${data.target.sslMode ?? 'require'}, rejectUnauthorized=${data.target.sslRejectUnauthorized})`);
      lines.push('');
    }

    if (data.preflight) {
      lines.push('## 3. Supabase PostgreSQL Preflight', '');
      lines.push(`- **PostgreSQL:** ${data.preflight.postgres_version}`);
      lines.push(`- **Current User:** \`${data.preflight.current_user}\` (rolsuper=${data.preflight.rolsuper}, rolbypassrls=${data.preflight.rolbypassrls})`);
      lines.push(`- **Concurrent Independent Connections Verified:** ${data.preflight.concurrent_connections_verified ?? false}`);
      lines.push(`- **authenticated Role Switch & auth.uid() Verified:** ${data.preflight.authenticated_role_switch_verified}`);
      lines.push(`- **SSL In Use:** ${data.preflight.ssl_in_use} (${data.preflight.ssl_version ?? 'N/A'})`);
      lines.push('');
    }

    const migrationRecords = data.records.filter((r) => r.name === 'migration');
    const protectionsRecord = data.records.find((r) => r.name === 'protections');
    if (migrationRecords.length > 0 || protectionsRecord) {
      lines.push('## 4. Migration Ledger & Definition Verification', '');
      const alreadyCommitted = migrationRecords.filter((r) => r.value?.status === 'ALREADY_COMMITTED').length;
      const newlyCommitted = migrationRecords.filter((r) => r.value?.status === 'COMMITTED').length;
      lines.push(`- **Previously Applied (Preserved in Ledger):** ${alreadyCommitted}`);
      lines.push(`- **Newly Applied In This Run:** ${newlyCommitted}`);
      if (protectionsRecord?.value) {
        const p = protectionsRecord.value;
        lines.push(`- **RLS Enabled Tables:** ${p.rls_enabled_table_count}`);
        lines.push(`- **SECURITY DEFINER RPCs:** ${Array.isArray(p.security_definer_rpcs) ? p.security_definer_rpcs.length : 0}`);
        lines.push(`- **Append-Only Ledger Triggers:** ${p.ledger_update_or_delete_trigger && p.ledger_truncate_trigger}`);
        lines.push(`- **Anon Blocked / Authenticated Granted:** ${p.anon_exec_blocked && p.authenticated_exec_granted}`);
      }
      lines.push('');
    }

    if (data.barrierValidation) {
      lines.push('## 5. Pre-Suite Barrier Synchronization Validation', '');
      lines.push(`- **Status:** ${data.barrierValidation.status}`);
      if (data.barrierValidation.status === 'PASS') {
        lines.push(`- **Distinct Concurrent PIDs:** ${data.barrierValidation.holderPid} vs ${data.barrierValidation.workerPid}`);
        lines.push(`- **Holder Row Locks on \`phase5_7.barriers\` While Waiting:** ${data.barrierValidation.holderBarrierRowLocksWhileWaiting}`);
        lines.push(`- **Controller \`waitUntilReached\` Latency:** ${data.barrierValidation.waitUntilReachedMs}ms`);
        lines.push(`- **Controller \`release\` Latency:** ${data.barrierValidation.releaseMs}ms`);
        lines.push(`- **Timeout & Cleanup Verified:** ${data.barrierValidation.timeoutVerifiedAfterSeconds}s timeout, ${data.barrierValidation.abandonedLocksRemaining} abandoned locks remaining`);
      } else if (data.barrierValidation.error) {
        lines.push(`- **Error:** ${data.barrierValidation.error}`);
      }
      lines.push('');
    }

    if (data.blockers.length > 0) {
      lines.push('## Blockers / Failed Assertions', '');
      for (const blocker of data.blockers) {
        lines.push(`- **${blocker.stage}:** ${blocker.reason}`);
      }
      lines.push('');
    }

    lines.push('## 6. Newly Executed Concurrency & Integrity Scenarios (A–H)', '');
    lines.push('| Scenario | Status | Details |');
    lines.push('| --- | --- | --- |');
    for (const name of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']) {
      const entry = data.scenarios[name];
      const status = entry?.status ?? 'NOT_VERIFIED';
      const detail = entry?.error ? entry.error : (status === 'PASS' ? 'Verified on Supabase Cloud' : 'Not executed');
      lines.push(`| ${name} | ${status} | ${String(detail).replace(/\|/g, '\\|')} |`);
    }
    lines.push('');

    lines.push('## 7. Approved Remediation Boundary Suites (RPC-001 .. RPC-004)', '');
    lines.push('| Suite | Status | Details |');
    lines.push('| --- | --- | --- |');
    for (const name of ['RPC-001', 'RPC-002', 'RPC-003', 'RPC-004']) {
      const entry = data.boundaries[name];
      const status = entry?.status ?? 'NOT_VERIFIED';
      const detail = entry?.error ? entry.error : (status === 'PASS' ? 'All boundary assertions passed' : 'Not executed');
      lines.push(`| ${name} | ${status} | ${String(detail).replace(/\|/g, '\\|')} |`);
    }
    lines.push('');

    lines.push('## 8. Stage Timeline', '');
    for (const stage of data.stages) {
      lines.push(`- \`${stage.at}\` — **${stage.name}**`);
    }
    lines.push('');

    return `${lines.join('\n')}\n`;
  }

  async function archivePreviousReportIfDifferentRun() {
    try {
      const prevRaw = await fs.readFile(reportJsonPath, 'utf8');
      const prev = JSON.parse(prevRaw);
      if (prev?.runId && prev.runId !== runId) {
        const prevJsonArchive = path.join(resolvedDir, `run-${prev.runId}-report.json`);
        const prevMdArchive = path.join(resolvedDir, `run-${prev.runId}-report.md`);
        try {
          await fs.access(prevJsonArchive);
        } catch {
          await fs.writeFile(prevJsonArchive, prevRaw, { encoding: 'utf8', mode: 0o600 });
        }
        try {
          await fs.access(prevMdArchive);
        } catch {
          try {
            const prevMd = await fs.readFile(reportMdPath, 'utf8');
            await fs.writeFile(prevMdArchive, prevMd, { encoding: 'utf8', mode: 0o600 });
          } catch {}
        }
      }
    } catch {}
  }

  return {
    runId,
    data,
    reportJsonPath,
    reportMdPath,
    runReportJsonPath,
    runReportMdPath,
    stage(name) {
      data.stages.push({ name, at: new Date().toISOString() });
    },
    setRecoveryContext(ctx) {
      data.recoveryContext = ctx;
    },
    setCapability(cap) {
      data.capability = cap;
    },
    setTarget(target) {
      data.target = target;
    },
    setPreflight(preflight) {
      data.preflight = preflight;
    },
    setBarrierValidation(val) {
      data.barrierValidation = val;
    },
    record(name, value) {
      data.records.push({ name, at: new Date().toISOString(), value });
    },
    scenario(name, value) {
      data.scenarios[name] = { name, at: new Date().toISOString(), ...value };
    },
    boundary(name, value) {
      data.boundaries[name] = { name, at: new Date().toISOString(), ...value };
    },
    blocker(stage, reason) {
      data.blockers.push({ stage, reason, at: new Date().toISOString() });
    },
    allScenariosPassed() {
      return ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].every((name) => data.scenarios[name]?.status === 'PASS');
    },
    allBoundariesPassed() {
      return ['RPC-001', 'RPC-002', 'RPC-003', 'RPC-004'].every((name) => data.boundaries[name]?.status === 'PASS');
    },
    anyExplicitFailure() {
      const scenarioFail = Object.values(data.scenarios).some((s) => s?.status === 'FAIL');
      const boundaryFail = Object.values(data.boundaries).some((b) => b?.status === 'FAIL');
      const barrierFail = data.barrierValidation?.status === 'FAIL';
      return scenarioFail || boundaryFail || barrierFail;
    },
    finalize(verdict) {
      data.verdict = verdict;
      data.finishedAt = new Date().toISOString();
    },
    async write() {
      await fs.mkdir(resolvedDir, { recursive: true });
      await archivePreviousReportIfDifferentRun();
      const jsonText = `${JSON.stringify(data, null, 2)}\n`;
      const mdText = formatMarkdown();
      await fs.writeFile(runReportJsonPath, jsonText, { encoding: 'utf8', mode: 0o600 });
      await fs.writeFile(runReportMdPath, mdText, { encoding: 'utf8', mode: 0o600 });
      await fs.writeFile(reportJsonPath, jsonText, { encoding: 'utf8', mode: 0o600 });
      await fs.writeFile(reportMdPath, mdText, { encoding: 'utf8', mode: 0o600 });
      return { reportJsonPath, reportMdPath, runReportJsonPath, runReportMdPath };
    },
  };
}
