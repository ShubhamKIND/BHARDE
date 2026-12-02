export async function validateBarrierSynchronization({ db, barriers, runId }) {
  const startedAt = new Date().toISOString();
  const relFixtureId = `p57-val-rel-${runId}`;
  const toFixtureId = `p57-val-to-${runId}`;
  const holderName = `p57-${runId}-VAL-GATE`;
  const workerName = `p57-${runId}-VAL-W1`;
  const timeoutHolderName = `p57-${runId}-VAL-TO`;

  try {
    // 1. Test independent concurrent sessions, non-blocking arrival registration, and immediate release
    const gateKey = await barriers.arm(relFixtureId, 'validation_gate', relFixtureId);
    const holderPromise = barriers.startGateHolder(relFixtureId, holderName, { timeoutSeconds: 20 });
    const holderReady = await barriers.waitForGateHolder(relFixtureId, holderName, gateKey, 15_000);
    if (!holderReady?.valid) {
      throw new Error('Barrier validation: gate holder did not acquire advisory lock cleanly');
    }

    // Prove holder holds ZERO write/conflicting locks on phase5_7.barriers (and no active xid lock) while waiting
    const holderBarrierLocksRes = await db.query(
      `SELECT count(*)::text FROM pg_locks l
       WHERE l.pid = $1
         AND (
           (l.relation = 'phase5_7.barriers'::regclass AND l.mode <> 'AccessShareLock')
           OR (l.locktype IN ('transactionid', 'tuple') AND l.granted = true)
         )`,
      { params: [holderReady.holder.pid] },
    );
    if (holderBarrierLocksRes.exitCode !== 0 || holderBarrierLocksRes.stdout.trim() !== '0') {
      throw new Error(
        `Barrier validation: holder retained write/transaction lock while waiting (${holderBarrierLocksRes.stdout.trim()})`,
      );
    }

    // Worker session attempts to acquire the same gate advisory lock concurrently
    const workerPromise = db.session({
      applicationName: workerName,
      sql: `SELECT pg_advisory_lock(${gateKey}), pg_advisory_unlock(${gateKey});`,
      timeoutMs: 30_000,
    });

    const reachedStart = Date.now();
    const reached = await barriers.waitUntilReached(relFixtureId, workerName, holderName, 15_000);
    const waitUntilReachedMs = Date.now() - reachedStart;
    if (!reached) {
      throw new Error('Barrier validation: waitUntilReached failed to observe concurrent worker blocked on holder');
    }

    const releaseStart = Date.now();
    await barriers.release(relFixtureId);
    const releaseMs = Date.now() - releaseStart;

    const [holderRes, workerRes] = await Promise.all([holderPromise, workerPromise]);
    if (holderRes.exitCode !== 0 || workerRes.exitCode !== 0) {
      throw new Error(
        `Barrier validation: holder/worker failed (holder=${holderRes.exitCode}, worker=${workerRes.exitCode})`,
      );
    }
    if (!holderRes.pid || !workerRes.pid || holderRes.pid === workerRes.pid) {
      throw new Error(
        `Barrier validation: expected distinct backend PIDs (holder=${holderRes.pid}, worker=${workerRes.pid})`,
      );
    }
    const gateAfterRelease = await barriers.getGate(relFixtureId);
    const [, releasedFlag, timedOutFlag, reachedFlag] = gateAfterRelease.split('|');
    if (releasedFlag !== 'true' || timedOutFlag !== 'false' || reachedFlag !== 'true') {
      throw new Error(`Barrier validation: unexpected gate state after release: ${gateAfterRelease}`);
    }

    // 2. Test explicit timeout and automatic advisory lock release + cleanup
    const toGateKey = await barriers.arm(toFixtureId, 'validation_timeout', toFixtureId);
    const toHolder = await barriers.startGateHolder(toFixtureId, timeoutHolderName, { timeoutSeconds: 2 });
    if (toHolder.exitCode !== 0) {
      throw new Error(`Barrier validation timeout holder failed: ${toHolder.error ?? toHolder.stderr}`);
    }
    const gateAfterTimeout = await barriers.getGate(toFixtureId);
    const [, toReleasedFlag, toTimedOutFlag] = gateAfterTimeout.split('|');
    if (toReleasedFlag !== 'false' || toTimedOutFlag !== 'true') {
      throw new Error(`Barrier validation: expected timed_out=true after 2s timeout, got ${gateAfterTimeout}`);
    }

    // Verify no abandoned advisory locks or barrier row locks remain
    await barriers.disarm(relFixtureId);
    await barriers.disarm(toFixtureId);

    const remainingLocksRes = await db.query(
      `WITH keys AS (SELECT ${gateKey}::bigint AS k1, ${toGateKey}::bigint AS k2)
       SELECT count(*)::text FROM pg_locks l, keys
       WHERE (l.locktype = 'advisory' AND (
         (l.classid = ((keys.k1 >> 32) & 4294967295)::oid AND l.objid = (keys.k1 & 4294967295)::oid)
         OR (l.classid = ((keys.k2 >> 32) & 4294967295)::oid AND l.objid = (keys.k2 & 4294967295)::oid)
       ))
       OR l.relation = 'phase5_7.barriers'::regclass`,
    );
    if (remainingLocksRes.exitCode !== 0 || remainingLocksRes.stdout.trim() !== '0') {
      throw new Error(`Barrier validation: abandoned locks remained (${remainingLocksRes.stdout.trim()})`);
    }

    return {
      status: 'PASS',
      startedAt,
      finishedAt: new Date().toISOString(),
      holderPid: holderRes.pid,
      workerPid: workerRes.pid,
      distinctConcurrentPids: true,
      holderBarrierRowLocksWhileWaiting: 0,
      waitUntilReachedMs,
      releaseMs,
      timeoutVerifiedAfterSeconds: 2,
      abandonedLocksRemaining: 0,
    };
  } catch (error) {
    await barriers.release(relFixtureId).catch(() => {});
    await barriers.release(toFixtureId).catch(() => {});
    await barriers.disarm(relFixtureId).catch(() => {});
    await barriers.disarm(toFixtureId).catch(() => {});
    throw error;
  }
}
