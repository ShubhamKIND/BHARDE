export class BarrierCoordinator {
  constructor(psql) {
    this.psql = psql;
  }

  _appName(name) {
    return String(name ?? '').slice(0, 63);
  }

  async install() {
    const sql = `
      CREATE SCHEMA IF NOT EXISTS phase5_7;
      REVOKE ALL ON SCHEMA phase5_7 FROM PUBLIC, anon, authenticated;
      CREATE TABLE IF NOT EXISTS phase5_7.worker_ledger (
        application_name text PRIMARY KEY,
        pid bigint,
        started_at timestamptz,
        completed_at timestamptz,
        exit_code integer,
        sqlstate text,
        evidence jsonb
      );
      CREATE TABLE IF NOT EXISTS phase5_7.barriers (
        fixture_id text PRIMARY KEY,
        event text NOT NULL,
        target_id text NOT NULL,
        gate_key bigint,
        reached boolean NOT NULL DEFAULT false,
        released boolean NOT NULL DEFAULT false,
        timed_out boolean NOT NULL DEFAULT false,
        reached_at timestamptz,
        evidence jsonb
      );

      CREATE OR REPLACE FUNCTION phase5_7.trg_settlement_insert_barrier()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        v_fixture text;
        v_gate_key bigint;
      BEGIN
        SELECT fixture_id INTO v_fixture
        FROM phase5_7.barriers
        WHERE event='settlement_insert' AND target_id=NEW.group_id::text;
        IF v_fixture IS NOT NULL THEN
          SELECT gate_key INTO v_gate_key
          FROM phase5_7.barriers WHERE fixture_id=v_fixture;
          PERFORM pg_advisory_xact_lock(v_gate_key);
        END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS p57_settlement_insert_barrier ON public.settlements;
      CREATE TRIGGER p57_settlement_insert_barrier BEFORE INSERT ON public.settlements
      FOR EACH ROW EXECUTE FUNCTION phase5_7.trg_settlement_insert_barrier();

      CREATE OR REPLACE FUNCTION phase5_7.trg_settlement_update_barrier()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        v_fixture text;
        v_gate_key bigint;
      BEGIN
        SELECT fixture_id INTO v_fixture
        FROM phase5_7.barriers
        WHERE event='settlement_update' AND target_id=NEW.id::text;
        IF v_fixture IS NOT NULL THEN
          SELECT gate_key INTO v_gate_key
          FROM phase5_7.barriers WHERE fixture_id=v_fixture;
          PERFORM pg_advisory_xact_lock(v_gate_key);
        END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS p57_settlement_update_barrier ON public.settlements;
      CREATE TRIGGER p57_settlement_update_barrier BEFORE UPDATE ON public.settlements
      FOR EACH ROW EXECUTE FUNCTION phase5_7.trg_settlement_update_barrier();

      CREATE OR REPLACE FUNCTION phase5_7.trg_ledger_failure()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        v_settlement_status text;
        v_confirmed_allocations bigint;
        v_reserved_sum bigint;
      BEGIN
        IF NEW.type='SETTLEMENT_CONFIRMED' AND NEW.settlement_id::text IN (
          SELECT target_id FROM phase5_7.barriers WHERE event='f_ledger_failure'
        ) THEN
          SELECT status INTO v_settlement_status FROM public.settlements WHERE id=NEW.settlement_id;
          SELECT COALESCE(SUM(amount_paise),0) INTO v_confirmed_allocations
          FROM public.settlement_allocations
          WHERE settlement_id=NEW.settlement_id AND allocation_state='CONFIRMED';
          SELECT COALESCE(SUM(amount_paise),0) INTO v_reserved_sum
          FROM public.settlement_allocations
          WHERE settlement_id=NEW.settlement_id AND allocation_state='RESERVED';
          RAISE EXCEPTION
            'P57_CONTROLLED_LEDGER_FAILURE settlement_status=% confirmed_allocations=% reserved_allocations=%',
            v_settlement_status,
            v_confirmed_allocations,
            v_reserved_sum
            USING ERRCODE='P7501';
        END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS p57_ledger_failure ON public.ledger_entries;
      CREATE TRIGGER p57_ledger_failure BEFORE INSERT ON public.ledger_entries
      FOR EACH ROW EXECUTE FUNCTION phase5_7.trg_ledger_failure();
    `;
    const result = await this.psql.query(sql);
    if (result.exitCode !== 0) throw new Error(`Barrier installation failed: ${result.error ?? result.stderr}`);
  }

  async arm(fixtureId, event, targetId) {
    const escaped = (value) => String(value).replaceAll("'", "''");
    const result = await this.psql.query(`
      INSERT INTO phase5_7.barriers(fixture_id,event,target_id,gate_key)
      VALUES (
        '${escaped(fixtureId)}',
        '${escaped(event)}',
        '${escaped(targetId)}',
        hashtextextended('phase57-gate:' || '${escaped(fixtureId)}', 0)
      )
      ON CONFLICT (fixture_id) DO UPDATE
      SET event=EXCLUDED.event,target_id=EXCLUDED.target_id,
          gate_key=EXCLUDED.gate_key,reached=false,released=false,
          timed_out=false,evidence=NULL;
    `);
    if (result.exitCode !== 0) throw new Error(`Could not arm barrier ${fixtureId}: ${result.error ?? result.stderr}`);
    const gate = await this.psql.query(
      `SELECT gate_key::text FROM phase5_7.barriers WHERE fixture_id='${escaped(fixtureId)}'`,
    );
    const gateKey = gate.stdout.trim();
    if (gate.exitCode !== 0 || !/^-?[0-9]+$/.test(gateKey)) throw new Error(`Could not read gate key ${fixtureId}`);
    return gateKey;
  }

  async startGateHolder(fixtureId, applicationName, { timeoutSeconds = 90 } = {}) {
    const escaped = (value) => String(value).replaceAll("'", "''");
    const gate = await this.psql.query(
      `SELECT gate_key::text FROM phase5_7.barriers WHERE fixture_id='${escaped(fixtureId)}'`,
    );
    if (gate.exitCode !== 0 || !gate.stdout.trim()) throw new Error(`Missing gate key ${fixtureId}`);
    const gateKey = gate.stdout.trim();
    const waitSeconds = Math.max(1, Number(timeoutSeconds) || 90);
    // Step 1 & 2 commit independently before Step 3 polling loop so zero row locks are held
    // on phase5_7.barriers while waiting for controller release.
    const setupSql = [
      `SELECT pg_advisory_lock(${gateKey});`,
      `UPDATE phase5_7.barriers
       SET reached=false, reached_at=clock_timestamp(),
           evidence=jsonb_build_object(
             'holder_pid',pg_backend_pid(),
             'gate_key',${gateKey},
             'gate_kind','test-only-session-advisory-lock'
           )
       WHERE fixture_id='${escaped(fixtureId)}';`,
    ];
    const sql = `
      DO $gate$
      DECLARE
        v_deadline timestamptz := clock_timestamp() + make_interval(secs => ${waitSeconds});
        v_fixture text := '${escaped(fixtureId)}';
      BEGIN
        LOOP
          IF EXISTS (SELECT 1 FROM phase5_7.barriers WHERE fixture_id=v_fixture AND released=true) THEN
            PERFORM pg_advisory_unlock(${gateKey});
            RETURN;
          END IF;
          IF clock_timestamp() >= v_deadline THEN
            UPDATE phase5_7.barriers
            SET timed_out=true
            WHERE fixture_id=v_fixture;
            PERFORM pg_advisory_unlock(${gateKey});
            RETURN;
          END IF;
          PERFORM pg_sleep(0.05);
        END LOOP;
      END
      $gate$;
    `;
    return this.psql.session({ applicationName, setupSql, sql, timeoutMs: Math.max(180_000, (waitSeconds + 30) * 1000) });
  }

  async startProductionLockHolder(fixtureId, applicationName, groupId, { timeoutSeconds = 90 } = {}) {
    const escapedFixture = String(fixtureId).replaceAll("'", "''");
    const escapedGroup = String(groupId).replaceAll("'", "''");
    const waitSeconds = Math.max(1, Number(timeoutSeconds) || 90);
    // Step 1 & 2 commit independently before Step 3 polling loop so zero row locks are held
    // on phase5_7.barriers while waiting for controller release.
    const setupSql = [
      `SELECT pg_advisory_lock(hashtextextended('${escapedGroup}'::text, 0));`,
      `UPDATE phase5_7.barriers
       SET reached=true, reached_at=clock_timestamp(),
           evidence=jsonb_build_object(
             'holder_pid',pg_backend_pid(),
             'group_id','${escapedGroup}',
             'lock_kind','session-advisory-lock-on-production-group-key',
             'gate_kind','session-holder'
           )
       WHERE fixture_id='${escapedFixture}';`,
    ];
    const sql = `
      DO $gate$
      DECLARE
        v_deadline timestamptz := clock_timestamp() + make_interval(secs => ${waitSeconds});
        v_fixture text := '${escapedFixture}';
      BEGIN
        LOOP
          IF EXISTS (SELECT 1 FROM phase5_7.barriers WHERE fixture_id=v_fixture AND released=true) THEN
            PERFORM pg_advisory_unlock(hashtextextended('${escapedGroup}'::text, 0));
            RETURN;
          END IF;
          IF clock_timestamp() >= v_deadline THEN
            UPDATE phase5_7.barriers
            SET timed_out=true
            WHERE fixture_id=v_fixture;
            PERFORM pg_advisory_unlock(hashtextextended('${escapedGroup}'::text, 0));
            RETURN;
          END IF;
          PERFORM pg_sleep(0.05);
        END LOOP;
      END
      $gate$;
    `;
    return this.psql.session({ applicationName, setupSql, sql, timeoutMs: Math.max(180_000, (waitSeconds + 30) * 1000) });
  }

  async release(fixtureId) {
    const escaped = String(fixtureId).replaceAll("'", "''");
    const result = await this.psql.query(
      `UPDATE phase5_7.barriers SET released=true WHERE fixture_id='${escaped}'`,
    );
    if (result.exitCode !== 0) throw new Error(`Could not release barrier ${fixtureId}: ${result.error ?? result.stderr}`);
  }

  async disarm(fixtureId) {
    const escaped = String(fixtureId).replaceAll("'", "''");
    const result = await this.psql.query(
      `DELETE FROM phase5_7.barriers WHERE fixture_id='${escaped}'`,
    );
    if (result.exitCode !== 0) throw new Error(`Could not disarm barrier ${fixtureId}: ${result.error ?? result.stderr}`);
  }

  async getGate(fixtureId) {
    const escaped = String(fixtureId).replaceAll("'", "''");
    const result = await this.psql.query(`
      SELECT gate_key::text||'|'||released::text||'|'||timed_out::text||'|'||reached::text||'|'||COALESCE(evidence::text,'{}')
      FROM phase5_7.barriers
      WHERE fixture_id='${escaped}'
    `);
    if (result.exitCode !== 0) throw new Error(`Could not read gate ${fixtureId}`);
    return result.stdout.trim();
  }

  async waitUntilReached(fixtureId, workerApplicationName, holderApplicationName, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const gateText = await this.getGate(fixtureId);
      if (!gateText) return false;
      const [gateKey, released, timedOut] = gateText.split('|');
      if (timedOut === 'true' || released === 'true') return false;
      const evidence = await this.exactGateEvidence(
        fixtureId,
        workerApplicationName,
        holderApplicationName,
        gateKey,
      );
      if (evidence?.valid) {
        const update = await this.psql.query(`
          UPDATE phase5_7.barriers
          SET reached=true,
              reached_at=clock_timestamp(),
              evidence=x.evidence::jsonb
          FROM (SELECT '${JSON.stringify(evidence).replaceAll("'", "''")}'::text AS evidence) x
          WHERE fixture_id='${String(fixtureId).replaceAll("'", "''")}'
        `);
        if (update.exitCode !== 0) {
          throw new Error(`Could not record barrier reach for ${fixtureId}: ${update.error ?? update.stderr}`);
        }
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }

  async waitForGateHolder(fixtureId, holderApplicationName, gateKey, timeoutMs = 30_000) {
    const escapedHolder = this._appName(holderApplicationName).replaceAll("'", "''");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const gateText = await this.getGate(fixtureId);
      if (!gateText) return null;
      const [, released, timedOut] = gateText.split('|');
      if (released === 'true' || timedOut === 'true') return null;
      const result = await this.psql.query(`
        WITH gate AS (
          SELECT ${gateKey}::bigint AS key
        )
        SELECT json_build_object(
          'pid',a.pid,
          'application_name',a.application_name,
          'granted',l.granted,
          'locktype',l.locktype,
          'classid',l.classid,
          'objid',l.objid,
          'objsubid',l.objsubid
        )::text
        FROM pg_stat_activity a
        JOIN pg_locks l ON l.pid=a.pid
        CROSS JOIN gate
        WHERE a.application_name='${escapedHolder}'
          AND l.locktype='advisory'
          AND l.granted=true
          AND l.classid=((gate.key>>32) & 4294967295)::oid
          AND l.objid=(gate.key & 4294967295)::oid
          AND l.objsubid=1
        LIMIT 1
      `);
      if (result.exitCode === 0 && result.stdout.trim()) {
        try {
          const holder = JSON.parse(result.stdout.trim());
          if (holder?.granted === true && Number.isInteger(holder.pid) && holder.pid > 0) {
            return { valid: true, holder };
          }
        } catch {}
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  async waitForWorkerApplication(applicationName, timeoutMs = 30_000) {
    const escapedApp = this._appName(applicationName).replaceAll("'", "''");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await this.psql.query(`
        SELECT pid::text||'|'||COALESCE(wait_event_type,'')||'|'||COALESCE(wait_event,'')||'|'||COALESCE(pg_blocking_pids(pid)::text,'{}')
        FROM pg_stat_activity
        WHERE application_name='${escapedApp}'
        LIMIT 1
      `);
      if (result.exitCode === 0 && result.stdout.trim()) return result.stdout.trim();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  async exactAdvisoryEvidence(applicationNames, groupId) {
    const names = applicationNames.map((name) => `'${this._appName(name).replaceAll("'", "''")}'`).join(',');
    const sql = `
      WITH k AS (SELECT hashtextextended('${String(groupId).replaceAll("'", "''")}'::text,0) AS key)
      SELECT json_agg(row_to_json(q))::text
      FROM (
        SELECT a.pid,a.application_name,a.wait_event_type,a.wait_event,
               pg_blocking_pids(a.pid) AS blockers,
               l.locktype,l.mode,l.granted,l.classid,l.objid,l.objsubid
        FROM pg_stat_activity a
        JOIN pg_locks l ON l.pid=a.pid
        CROSS JOIN k
        WHERE a.application_name IN (${names})
          AND l.locktype='advisory'
          AND l.classid=((k.key>>32) & 4294967295)::oid
          AND l.objid=(k.key & 4294967295)::oid
          AND l.objsubid=1
        ORDER BY a.application_name,l.pid
      ) q
    `;
    const result = await this.psql.query(sql);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  }

  async validateExactAdvisoryBlocker(waiterApplicationName, holderApplicationName, groupId) {
    const waiterNorm = this._appName(waiterApplicationName);
    const holderNorm = this._appName(holderApplicationName);
    const names = [waiterNorm, holderNorm]
      .map((name) => `'${name.replaceAll("'", "''")}'`)
      .join(',');
    const escapedGroup = String(groupId).replaceAll("'", "''");
    const result = await this.psql.query(`
      WITH k AS (
        SELECT hashtextextended('${escapedGroup}'::text,0) AS key
      ),
      workers AS (
        SELECT a.pid,a.application_name,a.wait_event_type,a.wait_event,
               pg_blocking_pids(a.pid) AS blockers,
               l.mode,l.granted,l.locktype,l.classid,l.objid,l.objsubid
        FROM pg_stat_activity a
        JOIN pg_locks l ON l.pid=a.pid
        CROSS JOIN k
        WHERE a.application_name IN (${names})
          AND l.locktype='advisory'
          AND l.classid=((k.key>>32) & 4294967295)::oid
          AND l.objid=(k.key & 4294967295)::oid
          AND l.objsubid=1
      )
      SELECT json_agg(row_to_json(w) ORDER BY w.application_name)::text
      FROM workers w
    `);
    if (result.exitCode !== 0 || !result.stdout.trim()) return null;
    let rows;
    try {
      rows = JSON.parse(result.stdout.trim());
    } catch {
      return null;
    }
    if (!Array.isArray(rows)) return null;
    const holder = rows.find((row) =>
      row.application_name === holderNorm
      && row.granted === true,
    );
    const waiter = rows.find((row) =>
      row.application_name === waiterNorm
      && row.granted === false
      && row.wait_event_type === 'Lock'
      && row.wait_event === 'advisory',
    );
    if (!holder || !waiter) return null;
    if (!Array.isArray(waiter.blockers) || waiter.blockers.length !== 1) return null;
    if (waiter.blockers[0] !== holder.pid) return null;
    return { valid: true, holder, waiter };
  }

  async exactInFlightIdempotencyEvidence(w1ApplicationName, w2ApplicationName, groupId) {
    const escapedW1 = this._appName(w1ApplicationName).replaceAll("'", "''");
    const escapedW2 = w2ApplicationName ? this._appName(w2ApplicationName).replaceAll("'", "''") : null;
    const escapedGroup = String(groupId).replaceAll("'", "''");
    const result = await this.psql.query(`
      WITH k AS (
        SELECT hashtextextended('${escapedGroup}'::text, 0) AS key
      )
      SELECT json_build_object(
        'w1',(SELECT json_build_object(
          'pid',a.pid,
          'application_name',a.application_name,
          'state',a.state,
          'wait_event_type',a.wait_event_type,
          'wait_event',a.wait_event,
          'backend_xid',a.backend_xid::text,
          'blockers',pg_blocking_pids(a.pid)
        ) FROM pg_stat_activity a
         WHERE a.application_name='${escapedW1}'
         LIMIT 1),
        'w1_xact_lock',(SELECT json_agg(json_build_object(
          'pid',l.pid,
          'locktype',l.locktype,
          'transactionid',l.transactionid::text,
          'mode',l.mode,
          'granted',l.granted
        )) FROM pg_locks l
         WHERE l.locktype='transactionid'
           AND l.granted=true
           AND l.pid=(SELECT pid FROM pg_stat_activity WHERE application_name='${escapedW1}' LIMIT 1)),
        'w1_claim_table_lock',(SELECT json_agg(json_build_object(
          'pid',l.pid,
          'locktype',l.locktype,
          'mode',l.mode,
          'granted',l.granted
        )) FROM pg_locks l
         WHERE l.locktype='relation'
           AND l.relation='private.idempotency_claims'::regclass
           AND l.granted=true
           AND l.pid=(SELECT pid FROM pg_stat_activity WHERE application_name='${escapedW1}' LIMIT 1)),
        'w1_settlements_lock',(SELECT json_agg(json_build_object(
          'pid',l.pid,
          'locktype',l.locktype,
          'mode',l.mode,
          'granted',l.granted
        )) FROM pg_locks l
         WHERE l.locktype='relation'
           AND l.relation='public.settlements'::regclass
           AND l.pid=(SELECT pid FROM pg_stat_activity WHERE application_name='${escapedW1}' LIMIT 1)),
        'w2',${escapedW2 ? `(SELECT json_build_object(
          'pid',a.pid,
          'application_name',a.application_name,
          'state',a.state,
          'wait_event_type',a.wait_event_type,
          'wait_event',a.wait_event,
          'blockers',pg_blocking_pids(a.pid)
        ) FROM pg_stat_activity a
         WHERE a.application_name='${escapedW2}'
         LIMIT 1)` : 'NULL'},
        'w2_claim_table_lock',${escapedW2 ? `(SELECT json_agg(json_build_object(
          'pid',l.pid,
          'locktype',l.locktype,
          'mode',l.mode,
          'granted',l.granted
        )) FROM pg_locks l
         WHERE l.locktype='relation'
           AND l.relation='private.idempotency_claims'::regclass
           AND l.granted=true
           AND l.pid=(SELECT pid FROM pg_stat_activity WHERE application_name='${escapedW2}' LIMIT 1))` : 'NULL'},
        'w2_waiting_xact_lock',${escapedW2 ? `(SELECT json_agg(json_build_object(
          'pid',l.pid,
          'locktype',l.locktype,
          'transactionid',l.transactionid::text,
          'mode',l.mode,
          'granted',l.granted
        )) FROM pg_locks l
         WHERE l.locktype='transactionid'
           AND l.granted=false
           AND l.pid=(SELECT pid FROM pg_stat_activity WHERE application_name='${escapedW2}' LIMIT 1))` : 'NULL'},
        'w2_advisory_lock',${escapedW2 ? `(SELECT json_agg(json_build_object(
          'pid',l.pid,
          'locktype',l.locktype,
          'mode',l.mode,
          'granted',l.granted
        )) FROM pg_locks l
         CROSS JOIN k
         WHERE l.locktype='advisory'
           AND l.classid=((k.key>>32) & 4294967295)::oid
           AND l.objid=(k.key & 4294967295)::oid
           AND l.objsubid=1
           AND l.pid=(SELECT pid FROM pg_stat_activity WHERE application_name='${escapedW2}' LIMIT 1))` : 'NULL'}
      )::text
    `);
    if (result.exitCode !== 0 || !result.stdout.trim()) return null;
    try {
      return JSON.parse(result.stdout.trim());
    } catch {
      return null;
    }
  }

  async exactCommittedIdempotencyClaim(operationName, key, userId) {
    const escapedOperation = String(operationName).replaceAll("'", "''");
    const escapedKey = String(key).replaceAll("'", "''");
    const escapedUser = String(userId).replaceAll("'", "''");
    const result = await this.psql.query(`
      SELECT json_build_object(
        'id',c.id,
        'user_id',c.user_id,
        'operation_name',c.operation_name,
        'key',c.key,
        'status',c.status,
        'result_ref',c.result_ref,
        'result_status',c.result_status,
        'result_payload',c.result_payload
      )::text
      FROM private.idempotency_claims c
      WHERE c.user_id='${escapedUser}'::uuid
        AND c.operation_name='${escapedOperation}'
        AND c.key='${escapedKey}'
      LIMIT 1
    `);
    if (result.exitCode !== 0 || !result.stdout.trim()) return null;
    try {
      return JSON.parse(result.stdout.trim());
    } catch {
      return null;
    }
  }

  async waitForIdempotencyClaimAndGroupWait(w1ApplicationName, holderApplicationName, groupId, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const inFlight = await this.exactInFlightIdempotencyEvidence(w1ApplicationName, null, groupId);
      const w1HasClaimLock = Array.isArray(inFlight?.w1_claim_table_lock)
        && inFlight.w1_claim_table_lock.some((row) => row.mode === 'RowExclusiveLock');
      const w1HasXact = Array.isArray(inFlight?.w1_xact_lock)
        && inFlight.w1_xact_lock.length === 1
        && Boolean(inFlight?.w1?.backend_xid)
        && inFlight.w1_xact_lock[0].transactionid === inFlight.w1.backend_xid;
      const w1NoSettlementLock = !inFlight?.w1_settlements_lock || inFlight.w1_settlements_lock.length === 0;
      if (w1HasClaimLock && w1HasXact && w1NoSettlementLock) {
        const lock = await this.validateExactAdvisoryBlocker(
          w1ApplicationName,
          holderApplicationName,
          groupId,
        );
        if (lock?.valid) return { valid: true, inFlight, lock };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  async exactGateEvidence(fixtureId, workerApplicationName, holderApplicationName, gateKey) {
    const escapedFixture = String(fixtureId).replaceAll("'", "''");
    const escapedWorker = this._appName(workerApplicationName).replaceAll("'", "''");
    const escapedHolder = this._appName(holderApplicationName).replaceAll("'", "''");
    const result = await this.psql.query(`
      WITH gate AS (
        SELECT ${gateKey}::bigint AS key
      ),
      holder AS (
        SELECT a.pid,a.application_name,l.mode,l.granted,l.locktype,l.classid,l.objid,l.objsubid
        FROM pg_stat_activity a
        JOIN pg_locks l ON l.pid=a.pid
        CROSS JOIN gate
        WHERE a.application_name='${escapedHolder}'
          AND l.locktype='advisory'
          AND l.granted=true
          AND l.classid=((gate.key>>32) & 4294967295)::oid
          AND l.objid=(gate.key & 4294967295)::oid
          AND l.objsubid=1
      ),
      worker AS (
        SELECT a.pid,a.application_name,a.wait_event_type,a.wait_event,
               pg_blocking_pids(a.pid) AS blockers,
               l.mode,l.granted,l.locktype,l.classid,l.objid,l.objsubid
        FROM pg_stat_activity a
        JOIN pg_locks l ON l.pid=a.pid
        CROSS JOIN gate
        WHERE a.application_name='${escapedWorker}'
          AND l.locktype='advisory'
          AND l.granted=false
          AND l.classid=((gate.key>>32) & 4294967295)::oid
          AND l.objid=(gate.key & 4294967295)::oid
          AND l.objsubid=1
      )
      SELECT json_build_object(
        'fixture_id','${escapedFixture}',
        'gate_key','${gateKey}',
        'holder',(SELECT json_agg(row_to_json(h)) FROM holder h),
        'worker',(SELECT json_agg(row_to_json(w)) FROM worker w)
      )::text
    `);
    if (result.exitCode !== 0 || !result.stdout.trim()) return null;
    let evidence;
    try {
      evidence = JSON.parse(result.stdout.trim());
    } catch {
      return null;
    }
    const holders = evidence.holder ?? [];
    const workers = evidence.worker ?? [];
    if (holders.length !== 1 || workers.length !== 1) return { valid: false, evidence };
    const holder = holders[0];
    const worker = workers[0];
    if (!Array.isArray(worker.blockers) || worker.blockers.length !== 1 || worker.blockers[0] !== holder.pid) {
      return { valid: false, evidence };
    }
    if (worker.wait_event_type !== 'Lock' || worker.wait_event !== 'advisory') {
      return { valid: false, evidence };
    }
    return { valid: true, evidence };
  }

  async remove({ dropSchema = false } = {}) {
    const sql = `
      DROP TRIGGER IF EXISTS p57_settlement_insert_barrier ON public.settlements;
      DROP TRIGGER IF EXISTS p57_settlement_update_barrier ON public.settlements;
      DROP TRIGGER IF EXISTS p57_ledger_failure ON public.ledger_entries;
      DROP FUNCTION IF EXISTS phase5_7.trg_settlement_insert_barrier();
      DROP FUNCTION IF EXISTS phase5_7.trg_settlement_update_barrier();
      DROP FUNCTION IF EXISTS phase5_7.trg_ledger_failure();
      ${dropSchema ? 'DROP SCHEMA IF EXISTS phase5_7 CASCADE;' : 'DELETE FROM phase5_7.barriers;'}
    `;
    const result = await this.psql.query(sql);
    if (result.exitCode !== 0) throw new Error(`Barrier instrumentation removal failed: ${result.error ?? result.stderr}`);
    const absent = await this.psql.query(`
      SELECT json_build_object(
        'triggers',(SELECT count(*) FROM pg_trigger
          WHERE tgname IN (
            'p57_settlement_insert_barrier',
            'p57_settlement_update_barrier',
            'p57_ledger_failure'
          )),
        'barrier_rows',${dropSchema ? '0' : '(SELECT count(*) FROM phase5_7.barriers)'},
        'schema_exists',EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='phase5_7')
      )::text
    `);
    if (absent.exitCode !== 0) throw new Error(`Barrier removal could not be verified`);
    let counts;
    try {
      counts = JSON.parse(absent.stdout.trim());
    } catch {
      throw new Error(`Barrier removal verification returned ambiguous data`);
    }
    if (counts.triggers !== 0 || counts.barrier_rows !== 0 || (dropSchema && counts.schema_exists !== false)) {
      throw new Error(`Barrier instrumentation remains after removal`);
    }
  }
}
