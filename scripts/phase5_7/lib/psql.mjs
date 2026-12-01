import { runProcess } from './process.mjs';

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseSqlState(stdout, stderr) {
  const combined = `${stderr}\n${stdout}`;
  const explicitMatch = combined.match(/\bSQLSTATE\s*[:=]\s*([0-9A-Z]{5})\b/);
  if (explicitMatch) return explicitMatch[1];
  const verboseMatch = combined.match(/(?:^|\n)(?:psql:[^\n]*:\s*)?(?:ERROR|FATAL):\s+([0-9A-Z]{5}):/);
  if (verboseMatch) return verboseMatch[1];
  return null;
}

export function parsePsqlError(stdout, stderr) {
  const combined = `${stderr}\n${stdout}`;
  const message = combined.match(/ERROR:\s*([^\n]+)/i)?.[1]?.trim() ?? null;
  return message;
}

export class PsqlAdapter {
  constructor(docker) {
    this.docker = docker;
  }

  async session({ applicationName, sql, timeoutMs = 180_000 }) {
    const setup = [
      '\\pset pager off',
      `SELECT pg_backend_pid() AS phase5_7_pid, current_setting('application_name') AS application_name;`,
      sql,
    ].join('\n');
    const args = [
      'exec', '-i',
      '-e', `PGOPTIONS=-c application_name=${applicationName}`,
      this.docker.resourceNames.container,
      'psql', '-X', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1',
      '-v', 'VERBOSITY=verbose',
      '-t', '-A',
    ];
    let result;
    try {
      result = await runProcess('docker', args, { timeoutMs, stdin: `${setup}\n` });
    } catch (error) {
      const cleanup = await this.terminateTimedOutBackend(applicationName);
      return {
        applicationName,
        pid: cleanup.pid,
        exitCode: null,
        sqlState: null,
        error: error instanceof Error ? error.message : String(error),
        stdout: '',
        stderr: '',
        timedOut: true,
        cancellationVerified: cleanup.cancellationVerified,
        cancellation: cleanup.cancellation,
        uncertain: true,
      };
    }
    const pidMatch = result.stdout.match(
      new RegExp(`^([0-9]+)\\|${escapeRegExp(applicationName)}$`, 'm'),
    );
    const sqlState = parseSqlState(result.stdout, result.stderr);
    const actualExitCode = sqlState ? 1 : result.exitCode;
    return {
      applicationName,
      pid: pidMatch ? Number(pidMatch[1]) : null,
      exitCode: actualExitCode,
      sqlState,
      error: parsePsqlError(result.stdout, result.stderr),
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: false,
      uncertain: result.exitCode !== 0 && !sqlState,
    };
  }

  async query(sql, options = {}) {
    const args = [
      'exec',
      '-i',
      ...(options.applicationName ? ['-e', `PGOPTIONS=-c application_name=${options.applicationName}`] : []),
      this.docker.resourceNames.container,
      'psql', '-X', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1', '-t', '-A',
      '-c', sql,
    ];
    const result = await runProcess('docker', args, {
      timeoutMs: options.timeoutMs ?? 120_000,
      stdin: '',
    });
    return {
      ...result,
      sqlState: parseSqlState(result.stdout, result.stderr),
      error: parsePsqlError(result.stdout, result.stderr),
    };
  }

  async worker({ applicationName, role = 'postgres', userId, sql, timeoutMs = 120_000 }) {
    const escapedUserId = userId ? String(userId).replaceAll("'", "''") : null;
    const setup = [
      '\\pset pager off',
      `SELECT pg_backend_pid() AS phase5_7_pid, current_setting('application_name') AS application_name;`,
      role === 'authenticated'
        ? `SET ROLE authenticated;`
        : `RESET ROLE;`,
      role === 'authenticated' && escapedUserId
        ? `SELECT set_config('request.jwt.claim.sub', '${escapedUserId}', false);`
        : null,
      role === 'authenticated' && escapedUserId
        ? `SELECT set_config('request.jwt.claims', '${JSON.stringify({ sub: userId, role: 'authenticated' }).replaceAll("'", "''")}', false);`
        : null,
      sql,
    ].filter(Boolean).join('\n');

    const args = [
      'exec', '-i',
      '-e', `PGOPTIONS=-c application_name=${applicationName}`,
      this.docker.resourceNames.container,
      'psql', '-X', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1',
      '-v', 'VERBOSITY=verbose',
      '-t', '-A',
    ];
    let result;
    const startedAt = new Date().toISOString();
    try {
      result = await runProcess('docker', args, { timeoutMs, stdin: `${setup}\n` });
    } catch (error) {
      const cleanup = await this.terminateTimedOutBackend(applicationName);
      await this.recordWorkerLedger({
        applicationName,
        pid: cleanup.pid,
        startedAt,
        completedAt: new Date().toISOString(),
        exitCode: null,
        sqlState: null,
        timedOut: true,
        lockEvidence: null,
        cancellationVerified: cleanup.cancellationVerified,
        cancellation: cleanup.cancellation,
      });
      return {
        applicationName,
        pid: cleanup.pid,
        exitCode: null,
        sqlState: null,
        error: error instanceof Error ? error.message : String(error),
        stdout: '',
        stderr: '',
        timedOut: true,
        cancellationVerified: cleanup.cancellationVerified,
        cancellation: cleanup.cancellation,
        uncertain: true,
      };
    }
    const pidMatch = result.stdout.match(
      new RegExp(`^([0-9]+)\\|${escapeRegExp(applicationName)}$`, 'm'),
    );
    const sqlState = parseSqlState(result.stdout, result.stderr);
    const actualExitCode = sqlState ? 1 : result.exitCode;
    const worker = {
      applicationName,
      pid: pidMatch ? Number(pidMatch[1]) : null,
      exitCode: actualExitCode,
      sqlState,
      error: parsePsqlError(result.stdout, result.stderr),
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: false,
      uncertain: result.exitCode !== 0 && !sqlState,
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
    const escaped = String(applicationName).replaceAll("'", "''");
    const result = await this.query(
      `SELECT pid::text FROM pg_stat_activity
       WHERE application_name='${escaped}' AND pid<>pg_backend_pid() ORDER BY pid LIMIT 10`,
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
    const escaped = String(applicationName).replaceAll("'", "''");
    const result = await this.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE pid=${pid} AND application_name='${escaped}'`,
    );
    return {
      exitCode: result.exitCode,
      sqlState: result.sqlState,
      output: result.stdout.trim(),
    };
  }

  async verifyBackendGone(applicationName, pid) {
    const escaped = String(applicationName).replaceAll("'", "''");
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const result = await this.query(
        `SELECT count(*)::text FROM pg_stat_activity
         WHERE pid=${pid} AND application_name='${escaped}'`,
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
    const escaped = String(applicationName).replaceAll("'", "''");
    const evidence = JSON.stringify({
      timedOut,
      lockEvidence,
      cancellationVerified,
      cancellation,
    }).replaceAll("'", "''");
    const result = await this.query(`
      INSERT INTO phase5_7.worker_ledger(
        application_name,pid,started_at,completed_at,exit_code,sqlstate,evidence
      ) VALUES (
        '${escaped}',
        ${pid == null ? 'NULL' : pid},
        '${startedAt}'::timestamptz,
        '${completedAt}'::timestamptz,
        ${exitCode == null ? 'NULL' : exitCode},
        ${sqlState == null ? 'NULL' : `'${String(sqlState).replaceAll("'", "''")}'`},
        '${evidence}'::jsonb
      )
      ON CONFLICT (application_name) DO UPDATE SET
        pid=EXCLUDED.pid,
        started_at=EXCLUDED.started_at,
        completed_at=EXCLUDED.completed_at,
        exit_code=EXCLUDED.exit_code,
        sqlstate=EXCLUDED.sqlstate,
        evidence=EXCLUDED.evidence
    `);
    if (result.exitCode !== 0) {
      throw new Error(`Failed to record worker ledger for ${applicationName}: ${result.error ?? result.stderr}`);
    }
  }

  async recordWorkerLockEvidence(applicationName, lockEvidence) {
    const escapedName = String(applicationName).replaceAll("'", "''");
    const escapedEvidence = JSON.stringify(lockEvidence).replaceAll("'", "''");
    const result = await this.query(`
      UPDATE phase5_7.worker_ledger
      SET evidence=jsonb_set(COALESCE(evidence,'{}'::jsonb), '{lockEvidence}', '${escapedEvidence}'::jsonb, true)
      WHERE application_name='${escapedName}'
    `);
    if (result.exitCode !== 0) {
      throw new Error(`Failed to record worker lock evidence for ${applicationName}: ${result.error ?? result.stderr}`);
    }
  }

  async migration(sql, migrationLedgerSql) {
    const script = `BEGIN;\n${sql}\n${migrationLedgerSql}\nCOMMIT;\n`;
    const args = [
      'exec', '-i',
      this.docker.resourceNames.container,
      'psql', '-X', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1',
      '-t', '-A',
    ];
    return runProcess('docker', args, { timeoutMs: 120_000, stdin: script });
  }
}
