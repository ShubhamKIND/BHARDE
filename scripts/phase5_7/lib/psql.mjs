import { runProcess } from './process.mjs';

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseSqlState(stdout, stderr) {
  const combined = `${stdout}\n${stderr}`;
  const match = combined.match(/SQLSTATE\s*[:=]?\s*([0-9A-Z]{5})/i)
    ?? combined.match(/ERROR:\s*[^\n]*\b([0-9A-Z]{5})\b/i);
  return match ? match[1].toUpperCase() : null;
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
    const args = [
      'exec', '-i',
      '-e', `PGOPTIONS=-c application_name=${applicationName}`,
      this.docker.resourceNames.container,
      'psql', '-X', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1',
      '-t', '-A',
    ];
    const result = await runProcess('docker', args, { timeoutMs, stdin: `${sql}\n` });
    return {
      applicationName,
      exitCode: result.exitCode,
      sqlState: parseSqlState(result.stdout, result.stderr),
      error: parsePsqlError(result.stdout, result.stderr),
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: false,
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
    const setup = [
      '\\pset pager off',
      `SELECT pg_backend_pid() AS phase5_7_pid, current_setting('application_name') AS application_name;`,
      role === 'authenticated'
        ? `SET ROLE authenticated;`
        : `RESET ROLE;`,
      role === 'authenticated' && userId
        ? `SELECT set_config('request.jwt.claim.sub', '${userId}', false);`
        : null,
      role === 'authenticated' && userId
        ? `SELECT set_config('request.jwt.claims', '${JSON.stringify({ sub: userId, role: 'authenticated' }).replaceAll("'", "''")}', false);`
        : null,
      sql,
    ].filter(Boolean).join('\n');

    const args = [
      'exec', '-i',
      '-e', `PGOPTIONS=-c application_name=${applicationName}`,
      this.docker.resourceNames.container,
      'psql', '-X', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=0',
      '-v', 'VERBOSITY=verbose',
      '-t', '-A',
    ];
    let result;
    let timedOut = false;
    const startedAt = new Date().toISOString();
    try {
      result = await runProcess('docker', args, { timeoutMs, stdin: `${setup}\n` });
    } catch (error) {
      timedOut = true;
      const exact = await this.findBackend(applicationName);
      let cancellationVerified = false;
      if (exact?.pid) {
        const cancellation = await this.cancelBackendByExactIdentity(applicationName, exact.pid);
        cancellationVerified = await this.verifyBackendGone(applicationName, exact.pid);
        await this.recordWorkerLedger({
          applicationName,
          pid: exact.pid,
          startedAt,
          completedAt: new Date().toISOString(),
          exitCode: null,
          sqlState: null,
          timedOut,
          lockEvidence: null,
          cancellationVerified,
          cancellation,
        });
      } else {
        await this.recordWorkerLedger({
          applicationName,
          pid: null,
          startedAt,
          completedAt: new Date().toISOString(),
          exitCode: null,
          sqlState: null,
          timedOut,
          lockEvidence: null,
          cancellationVerified: true,
          cancellation: { status: 'NO_BACKEND_FOUND' },
        });
      }
      return {
        applicationName,
        pid: exact?.pid ?? null,
        exitCode: null,
        sqlState: null,
        error: error instanceof Error ? error.message : String(error),
        stdout: '',
        stderr: '',
        timedOut,
        cancellationVerified,
        uncertain: true,
      };
    }
    const pidMatch = result.stdout.match(/^([0-9]+)\|/m);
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

  async findBackend(applicationName) {
    const escaped = String(applicationName).replaceAll("'", "''");
    const result = await this.query(
      `SELECT pid::text FROM pg_stat_activity
       WHERE application_name='${escaped}' AND pid<>pg_backend_pid() LIMIT 2`,
    );
    if (result.exitCode !== 0) return null;
    const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length !== 1) return null;
    const pid = Number(lines[0]);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid };
  }

  async cancelBackendByExactIdentity(applicationName, pid) {
    const escaped = String(applicationName).replaceAll("'", "''");
    const result = await this.query(
      `SELECT pg_cancel_backend(pid)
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
    for (let attempt = 0; attempt < 20; attempt += 1) {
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
    await this.query(`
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
  }

  async recordWorkerLockEvidence(applicationName, lockEvidence) {
    const escapedName = String(applicationName).replaceAll("'", "''");
    const escapedEvidence = JSON.stringify(lockEvidence).replaceAll("'", "''");
    await this.query(`
      UPDATE phase5_7.worker_ledger
      SET evidence=COALESCE(evidence,'{}'::jsonb) || '${escapedEvidence}'::jsonb
      WHERE application_name='${escapedName}'
    `);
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
