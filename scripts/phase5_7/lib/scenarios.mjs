import { requireCount, requireEqual, deriveBalances } from './assertions.mjs';

function requireWorkerCompleted(worker, label) {
  if (!worker) throw new Error(`${label}: worker result missing`);
  if (worker.uncertain || worker.timedOut) throw new Error(`${label}: worker completion uncertain or timed out`);
  if (worker.pid == null) throw new Error(`${label}: backend PID missing`);
  if (!Number.isInteger(worker.exitCode) && worker.exitCode !== 0) throw new Error(`${label}: exit code missing`);
  if (worker.exitCode == null) throw new Error(`${label}: exit code missing`);
  if (worker.exitCode < 0) throw new Error(`${label}: unexpected worker exit code`);
  return worker;
}

async function observerJson(psql, sql) {
  const result = await psql.query(sql);
  if (result.exitCode !== 0) throw new Error(`Observer query failed: ${result.error ?? result.stderr}`);
  const text = result.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function ledgerSnapshot(psql, ids) {
  const entries = await observerJson(psql, `
    SELECT COALESCE(json_agg(row_to_json(e) ORDER BY e.created_at,e.id),'[]'::json)
    FROM (
      SELECT id::text,event_id,group_id::text,type,
             from_member_id::text,to_member_id::text,
             amount_paise::text,ride_id::text,settlement_id::text,refund_id::text,
             idempotency_key,created_at
      FROM public.ledger_entries
      WHERE group_id='${ids.group}'
    ) e
  `);
  return entries;
}

function parsePgIntArray(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed || trimmed === '{}') return [];
  const match = trimmed.match(/^\{([0-9,\s]+)\}$/);
  if (!match) return null;
  return match[1]
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((num) => Number.isInteger(num) && num > 0);
}

function lastOutputLine(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? '';
}

async function cleanupBarrierAndProcesses(
  barriers,
  psql,
  fixtureId,
  promises,
  applicationNames,
  { trySucceeded = false } = {},
) {
  let releaseError = null;
  const terminationFailures = [];
  try {
    await barriers.release(fixtureId);
  } catch (error) {
    releaseError = error instanceof Error ? error : new Error(String(error));
  }
  if (releaseError) {
    for (const name of applicationNames) {
      try {
        const cleanup = await psql.terminateTimedOutBackend(name);
        if (!cleanup?.cancellationVerified) {
          terminationFailures.push(`${name}: backend termination not verified`);
        }
      } catch (error) {
        terminationFailures.push(
          `${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  const activePromises = promises.filter(Boolean);
  const settleGraceMs = trySucceeded ? 30_000 : 10_000;
  const settled = await Promise.race([
    Promise.allSettled(activePromises).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), settleGraceMs)),
  ]);
  if (!settled || releaseError) {
    for (const name of applicationNames) {
      try {
        const cleanup = await psql.terminateTimedOutBackend(name);
        if (!cleanup?.cancellationVerified) {
          terminationFailures.push(`${name}: backend termination not verified`);
        }
      } catch (error) {
        terminationFailures.push(
          `${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    await Promise.allSettled(activePromises);
  }
  if (trySucceeded) {
    if (releaseError) throw releaseError;
    if (terminationFailures.length > 0) {
      throw new Error(`Barrier cleanup verification failed: ${terminationFailures.join('; ')}`);
    }
  }
}

async function assertBarrierDidNotTimeOut(barriers, fixtureId, label) {
  const gateText = await barriers.getGate(fixtureId);
  if (!gateText) throw new Error(`${label}: barrier row missing after completion`);
  const [, , timedOut] = gateText.split('|');
  if (timedOut === 'true') {
    throw new Error(`${label}: gate/lock holder timed out inside database`);
  }
}

async function waitForExactAdvisoryBlocker(barriers, waiterName, holderName, groupId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exact = await barriers.validateExactAdvisoryBlocker(waiterName, holderName, groupId);
    if (exact?.valid) return exact;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

async function waitForExactIdempotencyBlock(barriers, w1Name, w2Name, w1Pid, groupId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ev = await barriers.exactInFlightIdempotencyEvidence(w1Name, w2Name, groupId);
    const w1XactId = Array.isArray(ev?.w1_xact_lock) && ev.w1_xact_lock.length === 1
      ? ev.w1_xact_lock[0].transactionid
      : null;
    const w2 = ev?.w2;
    const w2HasClaimTableLock = Array.isArray(ev?.w2_claim_table_lock)
      && ev.w2_claim_table_lock.some((row) => row.mode === 'RowExclusiveLock');
    const w2WaitsOnW1Xact = Boolean(w1XactId)
      && Array.isArray(ev?.w2_waiting_xact_lock)
      && ev.w2_waiting_xact_lock.some((row) => row.granted === false && row.transactionid === w1XactId);
    const w2HasNoAdvisoryLock = !ev?.w2_advisory_lock || ev.w2_advisory_lock.length === 0;
    if (
      w1XactId
      && w2?.wait_event_type === 'Lock'
      && w2?.wait_event === 'transactionid'
      && Array.isArray(w2?.blockers)
      && w2.blockers.length === 1
      && w2.blockers[0] === w1Pid
      && w2HasClaimTableLock
      && w2WaitsOnW1Xact
      && w2HasNoAdvisoryLock
    ) {
      return ev;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

export async function runA({ psql, fixtures, barriers, runId }) {
  const name = `P57-A-${runId}`;
  const ids = await fixtures.createBase({ name, rideDebtPaise: 10000 });
  const key = `p57-A-${runId}`;
  await barriers.arm(key, 'a-idempotency-claim', ids.group);

  const holderName = `p57-${runId}-A-HOLDER`;
  const w1Name = `p57-${runId}-A-W1`;
  const w2Name = `p57-${runId}-A-W2`;
  let holderPromise;
  let w1Promise;
  let w2Promise;
  let w1ClaimLock;
  let w2Activity;
  let inFlightIdempotency;
  let exactLocks;
  let trySucceeded = false;

  try {
    holderPromise = barriers.startProductionLockHolder(key, holderName, ids.group);
    await barrierWaitForAdvisoryHolder(barriers, holderName, ids.group);

    w1Promise = fixtures.reportPayment({ ids, amountPaise: 6000, key, applicationName: w1Name });
    // Scenario A proves Lock 1 (private.idempotency_claims) happens before Lock 2 (acquire_group_lock),
    // and that W2 blocks on W1's transactionid without reaching the group advisory lock.
    w1ClaimLock = await barriers.waitForIdempotencyClaimAndGroupWait(
      w1Name,
      holderName,
      ids.group,
      30_000,
    );
    if (!w1ClaimLock?.valid) {
      throw new Error('A: W1 did not hold idempotency claim transaction lock while stalled on group advisory lock');
    }
    const w1Pid = w1ClaimLock.lock.waiter.pid;
    if (!Number.isInteger(w1Pid) || w1Pid <= 0) {
      throw new Error('A: W1 backend PID missing from advisory lock evidence');
    }

    w2Promise = fixtures.reportPayment({ ids, amountPaise: 6000, key, applicationName: w2Name });
    w2Activity = await waitForBlockingPid(barriers, w2Name, 30_000);
    if (!w2Activity || !/^[0-9]+\|/.test(w2Activity)) {
      throw new Error('A W2 activity evidence missing');
    }
    inFlightIdempotency = await waitForExactIdempotencyBlock(barriers, w1Name, w2Name, w1Pid, ids.group, 30_000);
    if (!inFlightIdempotency) {
      throw new Error('A: W2 was not proven blocked on W1 transactionid at private.idempotency_claims');
    }

    const w2Backend = await barriers.waitForWorkerApplication(w2Name, 1000);
    if (!w2Backend) throw new Error('A W2 backend activity missing');
    const w2Blockers = parsePgIntArray(w2Backend.split('|').slice(3).join('|'));
    if (!Array.isArray(w2Blockers) || w2Blockers.length !== 1 || w2Blockers[0] !== w1Pid) {
      throw new Error('A W2 is not blocked exactly by W1');
    }
    if (!String(w2Backend).includes('|Lock|transactionid|')) {
      throw new Error('A W2 is not blocked on a Lock/transactionid wait event');
    }
    w2Activity = w2Backend;

    const exactLocksRaw = await barriers.exactAdvisoryEvidence([holderName, w1Name, w2Name], ids.group);
    try {
      exactLocks = exactLocksRaw ? JSON.parse(exactLocksRaw) : null;
    } catch {
      exactLocks = null;
    }
    if (!Array.isArray(exactLocks)) {
      throw new Error('A exact advisory lock evidence missing');
    }
    const holderLock = exactLocks.find((row) => row.application_name === holderName && row.granted === true);
    const w1WaitingLock = exactLocks.find(
      (row) => row.application_name === w1Name && row.granted === false && row.wait_event === 'advisory',
    );
    const w2Advisory = exactLocks.find((row) => row.application_name === w2Name);
    if (
      !holderLock
      || !w1WaitingLock
      || w2Advisory
      || !Array.isArray(w1WaitingLock.blockers)
      || w1WaitingLock.blockers.length !== 1
      || w1WaitingLock.blockers[0] !== holderLock.pid
    ) {
      throw new Error('A advisory lock evidence does not prove W1 waits on holder while W2 stalls earlier at idempotency');
    }

    await barriers.release(key);
    trySucceeded = true;
  } finally {
    await cleanupBarrierAndProcesses(
      barriers,
      psql,
      key,
      [w1Promise, w2Promise, holderPromise],
      [w1Name, w2Name, holderName],
      { trySucceeded },
    );
  }

  const [w1, w2, holder] = await Promise.all([w1Promise, w2Promise, holderPromise]);
  await assertBarrierDidNotTimeOut(barriers, key, 'A holder');
  requireWorkerCompleted(w1, 'A W1');
  requireWorkerCompleted(w2, 'A W2');
  requireWorkerCompleted(holder, 'A holder');
  requireEqual(w1.exitCode, 0, 'A W1 exit');
  requireEqual(w2.exitCode, 0, 'A W2 exit');
  requireEqual(holder.exitCode, 0, 'A holder exit');

  let w1Payload;
  let w2Payload;
  try {
    w1Payload = JSON.parse(lastOutputLine(w1.stdout));
    w2Payload = JSON.parse(lastOutputLine(w2.stdout));
  } catch {
    throw new Error('A: worker JSON result payload missing or unparseable');
  }
  if (!w1Payload?.settlement_id || w1Payload.settlement_id !== w2Payload?.settlement_id) {
    throw new Error('A: duplicate idempotent report workers did not return identical settlement_id');
  }

  const committedClaim = await barriers.exactCommittedIdempotencyClaim('rpc_report_payment', key, ids.payerUser);
  if (
    !committedClaim
    || committedClaim.status !== 'COMMITTED'
    || committedClaim.result_status !== 'PENDING'
    || committedClaim.result_ref !== w1Payload.settlement_id
    || committedClaim.result_payload?.settlement_id !== w1Payload.settlement_id
  ) {
    throw new Error('A: committed private.idempotency_claims record missing or mismatched');
  }

  const state = await observerJson(psql, `
    SELECT json_build_object(
      'settlements',(SELECT json_agg(row_to_json(s)) FROM public.settlements s WHERE group_id='${ids.group}'),
      'allocations',(SELECT json_agg(row_to_json(a)) FROM public.settlement_allocations a WHERE group_id='${ids.group}'),
      'ledger',(SELECT json_agg(row_to_json(l)) FROM public.ledger_entries l WHERE group_id='${ids.group}' AND type IN ('RIDE_CHARGE','SETTLEMENT_CONFIRMED')),
      'notifications',(SELECT json_agg(row_to_json(n)) FROM public.notifications n WHERE group_id='${ids.group}')
    )::text
  `);
  requireCount(state.settlements?.length ?? 0, 1, 'A settlement count');
  requireEqual(state.settlements[0].id, w1Payload.settlement_id, 'A settlement ID matches idempotent response');
  requireCount(state.allocations?.length ?? 0, 1, 'A allocation count');
  requireCount(state.notifications?.length ?? 0, 1, 'A notification count');
  const ledger = await ledgerSnapshot(psql, ids);
  const balances = deriveBalances(ledger, [ids.payerMember, ids.recipientMember]);
  requireEqual(balances.sum, '0', 'A ledger zero-sum');

  const idempotencyEvidence = {
    inFlight: inFlightIdempotency,
    claim: committedClaim,
    replaySettlementId: w2Payload.settlement_id,
  };
  const lockEvidence = { w2Activity, w1ClaimLock, idempotencyEvidence, exactLocks };
  await psql.recordWorkerLockEvidence(w1Name, w1ClaimLock);
  await psql.recordWorkerLockEvidence(w2Name, lockEvidence);

  return {
    status: 'PASS',
    ids,
    workers: { w1, w2, holder },
    lockEvidence,
  };
}

async function barrierWaitForAdvisoryHolder(barriers, applicationName, groupId) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const evidence = await barriers.exactAdvisoryEvidence([applicationName], groupId);
    if (evidence && evidence !== 'null') {
      try {
        const rows = JSON.parse(evidence);
        if (Array.isArray(rows) && rows.some((row) => row.granted === true)) return evidence;
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Advisory-lock holder ${applicationName} was not proven`);
}

async function waitForBlockingPid(barriers, applicationName, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const activity = await barriers.waitForWorkerApplication(applicationName, 100);
    if (activity) {
      const blockerText = activity.split('|').slice(3).join('|');
      const blockers = parsePgIntArray(blockerText);
      if (Array.isArray(blockers) && blockers.length > 0) return activity;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

export async function runB({ psql, fixtures, barriers, runId }) {
  const shortRun = String(runId).slice(0, 12);
  const results = {};
  for (const order of ['confirm-first', 'cancel-first']) {
    const shortOrder = order === 'confirm-first' ? 'c1' : 'x1';
    const ids = await fixtures.createBase({ name: `P57-B-${order}-${shortRun}`, rideDebtPaise: 10000 });
    const report = await fixtures.reportPayment({
      ids, amountPaise: 10000, key: `p57-B-${order}-report-${runId}`,
      applicationName: `p57-${shortRun}-B-${shortOrder}-rpt`,
    });
    requireWorkerCompleted(report, `B ${order} report`);
    requireEqual(report.exitCode, 0, `B ${order} report`);
    const settlementId = await fixtures.getSettlementId(ids);
    requireEqual(settlementId.length, 36, `B ${order} settlement id`);

    const fixtureId = `p57-B-${order}-${runId}`;
    const gateKey = await barriers.arm(fixtureId, 'settlement_update', settlementId);
    const confirmName = `p57-${shortRun}-B-${shortOrder}-cfm`;
    const cancelName = `p57-${shortRun}-B-${shortOrder}-cxl`;
    const gateName = `p57-${shortRun}-B-${shortOrder}-GATE`;
    const winnerName = order === 'confirm-first' ? confirmName : cancelName;
    const loserName = order === 'confirm-first' ? cancelName : confirmName;

    let gateHolderPromise;
    let winnerPromise;
    let loserPromise;
    let loserActivity;
    let exactLocks;
    let trySucceeded = false;
    try {
      gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);
      if (!(await barriers.waitForGateHolder(fixtureId, gateName, gateKey))) {
        throw new Error(`B ${order}: test gate holder did not acquire gate lock before winner start`);
      }
      winnerPromise = order === 'confirm-first'
        ? fixtures.confirmPayment({
            ids, settlementId, key: `p57-B-confirm-${order}-${runId}`,
            applicationName: confirmName,
          })
        : fixtures.cancelRide({
            ids, key: `p57-B-cancel-${order}-${runId}`,
            applicationName: cancelName,
          });
      if (!(await barriers.waitUntilReached(fixtureId, winnerName, gateName))) {
        throw new Error(`B ${order}: test gate did not prove exact winner/holder relationship`);
      }
      loserPromise = order === 'confirm-first'
        ? fixtures.cancelRide({
            ids, key: `p57-B-cancel-${order}-${runId}`,
            applicationName: cancelName,
          })
        : fixtures.confirmPayment({
            ids, settlementId, key: `p57-B-confirm-${order}-${runId}`,
            applicationName: confirmName,
          });
      loserActivity = await waitForBlockingPid(barriers, loserName, 30_000);
      exactLocks = await waitForExactAdvisoryBlocker(barriers, loserName, winnerName, ids.group, 30_000);
      if (!exactLocks?.valid) {
        throw new Error(`B ${order}: exact production advisory-lock blocker evidence missing`);
      }
      await barriers.release(fixtureId);
      trySucceeded = true;
    } finally {
      await cleanupBarrierAndProcesses(
        barriers,
        psql,
        fixtureId,
        [winnerPromise, loserPromise, gateHolderPromise],
        [winnerName, loserName, gateName],
        { trySucceeded },
      );
    }

    let confirmResult;
    let cancelResult;
    let gateHolder;
    if (order === 'confirm-first') {
      [confirmResult, cancelResult, gateHolder] = await Promise.all([winnerPromise, loserPromise, gateHolderPromise]);
    } else {
      [confirmResult, cancelResult, gateHolder] = await Promise.all([loserPromise, winnerPromise, gateHolderPromise]);
    }
    await assertBarrierDidNotTimeOut(barriers, fixtureId, `B ${order} gate`);
    requireWorkerCompleted(gateHolder, `B ${order} gate holder`);
    requireEqual(gateHolder.exitCode, 0, `B ${order} gate holder exit`);
    requireWorkerCompleted(confirmResult, `B ${order} confirm`);
    requireWorkerCompleted(cancelResult, `B ${order} cancel`);
    if (confirmResult.pid === cancelResult.pid) {
      throw new Error(`B ${order}: expected distinct backend PIDs, got ${confirmResult.pid}`);
    }
    await psql.recordWorkerLockEvidence(loserName, { loserActivity, exactLocks });

    const state = await observerJson(psql, `
      SELECT json_build_object(
        'ride',(SELECT row_to_json(r) FROM public.rides r WHERE id='${ids.ride}'),
        'settlement',(SELECT row_to_json(s) FROM public.settlements s WHERE id='${settlementId}'::uuid),
        'allocations',(SELECT json_agg(row_to_json(a)) FROM public.settlement_allocations a WHERE settlement_id='${settlementId}'::uuid),
        'ledger',(SELECT json_agg(row_to_json(l) ORDER BY l.created_at, l.id) FROM public.ledger_entries l WHERE group_id='${ids.group}'),
        'notifications',(SELECT json_agg(row_to_json(n) ORDER BY n.created_at, n.id) FROM public.notifications n WHERE group_id='${ids.group}')
      )::text
    `);
    const ledger = await ledgerSnapshot(psql, ids);
    const balances = deriveBalances(ledger, [ids.payerMember, ids.recipientMember]);
    requireEqual(balances.sum, '0', `B ${order} ledger zero-sum`);

    const reqNotif = state.notifications.find((n) => n.notification_type === 'PAYMENT_CONFIRMATION_REQUESTED');
    if (!reqNotif) throw new Error(`B ${order}: PAYMENT_CONFIRMATION_REQUESTED missing`);

    if (order === 'confirm-first') {
      requireEqual(confirmResult.exitCode, 0, 'B confirm-first confirmation');
      requireEqual(cancelResult.exitCode, 0, 'B confirm-first cancellation');
      const confirmPayload = JSON.parse(lastOutputLine(confirmResult.stdout));
      const cancelPayload = JSON.parse(lastOutputLine(cancelResult.stdout));
      requireEqual(confirmPayload.status, 'CONFIRMED', 'B confirm-first confirm payload status');
      requireEqual(cancelPayload.status, 'CANCELLED', 'B confirm-first cancel payload status');
      requireEqual(cancelPayload.rejected_pending_settlements, 0, 'B confirm-first rejected_pending_settlements');
      requireEqual(state.ride.status, 'CANCELLED', 'B confirm-first ride');
      requireEqual(state.settlement.status, 'CONFIRMED', 'B confirm-first settlement');
      requireCount(state.allocations?.length ?? 0, 1, 'B confirm-first allocations');
      requireEqual(state.allocations[0].allocation_state, 'CONFIRMED', 'B confirm-first allocation state');
      requireEqual(Number(state.allocations[0].amount_paise), 10000, 'B confirm-first allocation amount');
      requireCount(state.ledger.length, 3, 'B confirm-first ledger');
      requireCount(state.notifications.length, 2, 'B confirm-first notifications');
      requireCount(state.ledger.filter((entry) => entry.type === 'RIDE_REVERSAL').length, 1, 'B confirm-first reversal');
      requireCount(state.ledger.filter((entry) => entry.type === 'SETTLEMENT_CONFIRMED').length, 1, 'B confirm-first confirmed entry');
      requireEqual(reqNotif.status, 'CONFIRMED', 'B confirm-first request notification status');
      requireCount(state.notifications.filter((entry) => entry.notification_type === 'PAYMENT_CONFIRMED' && entry.status === 'CONFIRMED').length, 1, 'B confirm-first confirmed notification');
      requireEqual(balances.balances[ids.payerMember], '10000', 'B confirm-first payer overpayment credit balance');
      requireEqual(balances.balances[ids.recipientMember], '-10000', 'B confirm-first recipient refund-due balance');
    } else {
      requireEqual(cancelResult.exitCode, 0, 'B cancel-first cancellation');
      requireEqual(confirmResult.exitCode, 1, 'B cancel-first confirmation failure');
      requireEqual(confirmResult.sqlState, 'P0409', 'B cancel-first confirmation SQLSTATE');
      if (!String(confirmResult.stderr ?? '').includes('SETTLEMENT_NOT_PENDING')) {
        throw new Error(`B cancel-first expected SETTLEMENT_NOT_PENDING, got: ${confirmResult.stderr}`);
      }
      const cancelPayload = JSON.parse(lastOutputLine(cancelResult.stdout));
      requireEqual(cancelPayload.status, 'CANCELLED', 'B cancel-first cancel payload status');
      requireEqual(cancelPayload.rejected_pending_settlements, 1, 'B cancel-first rejected_pending_settlements');
      requireEqual(state.ride.status, 'CANCELLED', 'B cancel-first ride');
      requireEqual(state.settlement.status, 'REJECTED', 'B cancel-first settlement');
      if (!String(state.settlement.confirmation_idempotency_key ?? '').startsWith('void:')) {
        throw new Error(`B cancel-first expected void: confirmation_idempotency_key, got ${state.settlement.confirmation_idempotency_key}`);
      }
      requireCount(state.allocations?.length ?? 0, 1, 'B cancel-first allocations');
      requireEqual(state.allocations[0].allocation_state, 'RELEASED', 'B cancel-first allocation state');
      requireEqual(Number(state.allocations[0].amount_paise), 10000, 'B cancel-first allocation amount');
      requireCount(state.ledger.length, 2, 'B cancel-first ledger');
      requireCount(state.notifications.length, 2, 'B cancel-first notifications');
      requireCount(state.ledger.filter((entry) => entry.type === 'RIDE_REVERSAL').length, 1, 'B cancel-first reversal');
      requireEqual(reqNotif.status, 'REJECTED', 'B cancel-first request notification status');
      const rejNotifs = state.notifications.filter((entry) => entry.notification_type === 'PAYMENT_REJECTED');
      requireCount(rejNotifs.length, 1, 'B cancel-first rejection notification');
      requireEqual(rejNotifs[0].status, 'REJECTED', 'B cancel-first rejection notification status');
      requireEqual(balances.balances[ids.payerMember], '0', 'B cancel-first payer settled zero balance');
      requireEqual(balances.balances[ids.recipientMember], '0', 'B cancel-first recipient settled zero balance');
    }
    results[order] = {
      ids,
      settlementId,
      confirmResult,
      cancelResult,
      lockEvidence: { loserActivity, exactLocks, gateKey },
      balances,
      state,
    };
  }
  return {
    status: 'PASS',
    ...results,
    lockEvidence: {
      'confirm-first': results['confirm-first'].lockEvidence,
      'cancel-first': results['cancel-first'].lockEvidence,
    },
  };
}

export async function runC({ psql, fixtures, barriers, runId }) {
  const ids = await fixtures.createBase({ name: `P57-C-${runId}`, rideDebtPaise: 10000 });
  const fixtureId = `p57-C-${runId}`;
  const gateKey = await barriers.arm(fixtureId, 'settlement_insert', ids.group);
  const gateName = `p57-${runId}-C-GATE`;
  const w1Name = `p57-${runId}-C-W1`;
  const w2Name = `p57-${runId}-C-W2`;

  let gateHolderPromise;
  let w1Promise;
  let w2Promise;
  let w2Activity;
  let exactLocks;
  let trySucceeded = false;
  try {
    gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);
    if (!(await barriers.waitForGateHolder(fixtureId, gateName, gateKey))) {
      throw new Error('C: test gate holder did not acquire gate lock before W1 start');
    }
    w1Promise = fixtures.reportPayment({
      ids, amountPaise: 6000, key: `p57-C-key-1-${runId}`, applicationName: w1Name,
    });
    if (!(await barriers.waitUntilReached(fixtureId, w1Name, gateName))) {
      throw new Error('C: test gate did not prove exact W1/holder relationship');
    }
    w2Promise = fixtures.reportPayment({
      ids, amountPaise: 6000, key: `p57-C-key-2-${runId}`, applicationName: w2Name,
    });
    w2Activity = await waitForBlockingPid(barriers, w2Name, 30_000);
    exactLocks = await waitForExactAdvisoryBlocker(barriers, w2Name, w1Name, ids.group, 30_000);
    if (!exactLocks?.valid) throw new Error('C: exact production advisory-lock blocker evidence missing');
    await barriers.release(fixtureId);
    trySucceeded = true;
  } finally {
    await cleanupBarrierAndProcesses(
      barriers,
      psql,
      fixtureId,
      [w1Promise, w2Promise, gateHolderPromise],
      [w1Name, w2Name, gateName],
      { trySucceeded },
    );
  }

  const [w1, w2, gateHolder] = await Promise.all([w1Promise, w2Promise, gateHolderPromise]);
  await assertBarrierDidNotTimeOut(barriers, fixtureId, 'C gate');
  requireWorkerCompleted(gateHolder, 'C gate holder');
  requireEqual(gateHolder.exitCode, 0, 'C gate holder exit');
  requireWorkerCompleted(w1, 'C W1');
  requireWorkerCompleted(w2, 'C W2');
  await psql.recordWorkerLockEvidence(w2Name, { w2Activity, exactLocks });

  const workers = [w1, w2];
  requireCount(workers.filter((worker) => worker.exitCode === 0).length, 1, 'C success count');
  requireCount(workers.filter((worker) => worker.exitCode !== 0 && worker.sqlState === 'P0409').length, 1, 'C P0409 count');
  if (!String(w2Activity).includes('Lock')) throw new Error('C competitor was not proven to wait on a lock');

  const state = await observerJson(psql, `
    SELECT json_build_object(
      'settlements',(SELECT count(*) FROM public.settlements WHERE group_id='${ids.group}'),
      'reserved',(SELECT COALESCE(SUM(amount_paise),0) FROM public.settlement_allocations WHERE group_id='${ids.group}' AND allocation_state='RESERVED'),
      'notifications',(SELECT count(*) FROM public.notifications WHERE group_id='${ids.group}' AND notification_type='PAYMENT_CONFIRMATION_REQUESTED'),
      'ledger',(SELECT count(*) FROM public.ledger_entries WHERE group_id='${ids.group}')
    )::text
  `);
  requireCount(state.settlements, 1, 'C settlement count');
  requireCount(state.reserved, 6000, 'C reserved allocation');
  requireCount(state.notifications, 1, 'C request notification');
  requireCount(state.ledger, 1, 'C ledger count');

  return { status: 'PASS', ids, workers, lockEvidence: { w2Activity, exactLocks }, state };
}

async function reportAndSettle(psql, fixtures, ids, runId, scenarioName) {
  const report = await fixtures.reportPayment({
    ids,
    amountPaise: 6000,
    key: `${scenarioName}-report-${runId}`,
    applicationName: `p57-${runId}-${scenarioName}-report`,
  });
  requireWorkerCompleted(report, `${scenarioName} report`);
  requireEqual(report.exitCode, 0, `${scenarioName} report`);
  return fixtures.getSettlementId(ids);
}

export async function runD({ psql, fixtures, barriers, runId }) {
  const ids = await fixtures.createBase({ name: `P57-D-${runId}`, rideDebtPaise: 10000 });
  const settlementId = await reportAndSettle(psql, fixtures, ids, runId, 'D');
  const fixtureId = `p57-D-${runId}`;
  const gateKey = await barriers.arm(fixtureId, 'settlement_update', settlementId);
  const gateName = `p57-${runId}-D-GATE`;
  const w1Name = `p57-${runId}-D-W1`;
  const w2Name = `p57-${runId}-D-W2`;

  let gateHolderPromise;
  let w1Promise;
  let w2Promise;
  let w2Activity;
  let exactLocks;
  let trySucceeded = false;
  try {
    gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);
    if (!(await barriers.waitForGateHolder(fixtureId, gateName, gateKey))) {
      throw new Error('D: test gate holder did not acquire gate lock before W1 start');
    }
    w1Promise = fixtures.confirmPayment({
      ids, settlementId, key: `p57-D-confirm-1-${runId}`, applicationName: w1Name,
    });
    if (!(await barriers.waitUntilReached(fixtureId, w1Name, gateName))) {
      throw new Error('D: test gate did not prove exact W1/holder relationship');
    }
    w2Promise = fixtures.confirmPayment({
      ids, settlementId, key: `p57-D-confirm-2-${runId}`, applicationName: w2Name,
    });
    w2Activity = await waitForBlockingPid(barriers, w2Name, 30_000);
    exactLocks = await waitForExactAdvisoryBlocker(barriers, w2Name, w1Name, ids.group, 30_000);
    if (!exactLocks?.valid) throw new Error('D: exact production advisory-lock blocker evidence missing');
    await barriers.release(fixtureId);
    trySucceeded = true;
  } finally {
    await cleanupBarrierAndProcesses(
      barriers,
      psql,
      fixtureId,
      [w1Promise, w2Promise, gateHolderPromise],
      [w1Name, w2Name, gateName],
      { trySucceeded },
    );
  }

  const [w1, w2, gateHolder] = await Promise.all([w1Promise, w2Promise, gateHolderPromise]);
  await assertBarrierDidNotTimeOut(barriers, fixtureId, 'D gate');
  requireWorkerCompleted(gateHolder, 'D gate holder');
  requireEqual(gateHolder.exitCode, 0, 'D gate holder exit');
  requireWorkerCompleted(w1, 'D W1');
  requireWorkerCompleted(w2, 'D W2');
  await psql.recordWorkerLockEvidence(w2Name, { w2Activity, exactLocks });

  requireCount([w1, w2].filter((worker) => worker.exitCode === 0).length, 1, 'D success count');
  const loser = w1.exitCode === 0 ? w2 : w1;
  requireEqual(loser.exitCode, 1, 'D loser exit');
  requireEqual(loser.sqlState, 'P0409', 'D loser SQLSTATE');
  requireCount([w1, w2].filter((worker) => worker.sqlState === 'P0409').length, 1, 'D P0409 count');

  const state = await observerJson(psql, `
    SELECT json_build_object(
      'settlement',(SELECT status FROM public.settlements WHERE id='${settlementId}'::uuid),
      'allocations',(SELECT count(*) FROM public.settlement_allocations WHERE settlement_id='${settlementId}'::uuid AND allocation_state='CONFIRMED'),
      'ledger',(SELECT count(*) FROM public.ledger_entries WHERE settlement_id='${settlementId}'::uuid),
      'confirmed_notifications',(SELECT count(*) FROM public.notifications WHERE settlement_id='${settlementId}'::uuid AND notification_type='PAYMENT_CONFIRMED')
    )::text
  `);
  requireEqual(state.settlement, 'CONFIRMED', 'D settlement');
  requireCount(state.allocations, 1, 'D confirmed allocation');
  requireCount(state.ledger, 1, 'D settlement ledger');
  requireCount(state.confirmed_notifications, 1, 'D confirmed notification');

  return { status: 'PASS', ids, settlementId, workers: [w1, w2], lockEvidence: { w2Activity, exactLocks }, state };
}

export async function runE({ psql, fixtures, barriers, runId }) {
  const shortRun = String(runId).slice(0, 12);
  const results = {};
  for (const winner of ['confirm', 'reject']) {
    const shortWinner = winner === 'confirm' ? 'cfm' : 'rej';
    const ids = await fixtures.createBase({ name: `P57-E-${winner}-${shortRun}`, rideDebtPaise: 10000 });
    const settlementId = await reportAndSettle(psql, fixtures, ids, runId, `E-${shortWinner}`);
    const fixtureId = `p57-E-${winner}-${runId}`;
    const gateKey = await barriers.arm(fixtureId, 'settlement_update', settlementId);
    const gateName = `p57-${shortRun}-E-${shortWinner}-GATE`;
    const confirmName = `p57-${shortRun}-E-${shortWinner}-cfm`;
    const rejectName = `p57-${shortRun}-E-${shortWinner}-rej`;
    const winnerName = winner === 'confirm' ? confirmName : rejectName;
    const loserName = winner === 'confirm' ? rejectName : confirmName;

    let gateHolderPromise;
    let winnerPromise;
    let loserPromise;
    let loserActivity;
    let exactLocks;
    let trySucceeded = false;
    try {
      gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);
      if (!(await barriers.waitForGateHolder(fixtureId, gateName, gateKey))) {
        throw new Error(`E ${winner}: test gate holder did not acquire gate lock before winner start`);
      }
      winnerPromise = winner === 'confirm'
        ? fixtures.confirmPayment({
            ids, settlementId, key: `p57-E-confirm-${winner}-${runId}`, applicationName: confirmName,
          })
        : fixtures.rejectPayment({
            ids, settlementId, key: `p57-E-reject-${winner}-${runId}`, applicationName: rejectName,
            note: 'P57 reject',
          });
      if (!(await barriers.waitUntilReached(fixtureId, winnerName, gateName))) {
        throw new Error(`E ${winner}: test gate did not prove exact winner/holder relationship`);
      }
      loserPromise = winner === 'confirm'
        ? fixtures.rejectPayment({
            ids, settlementId, key: `p57-E-reject-${winner}-${runId}`, applicationName: rejectName,
            note: 'P57 reject',
          })
        : fixtures.confirmPayment({
            ids, settlementId, key: `p57-E-confirm-${winner}-${runId}`, applicationName: confirmName,
          });
      loserActivity = await waitForBlockingPid(barriers, loserName, 30_000);
      exactLocks = await waitForExactAdvisoryBlocker(barriers, loserName, winnerName, ids.group, 30_000);
      if (!exactLocks?.valid) throw new Error(`E ${winner}: exact production advisory-lock blocker evidence missing`);
      await barriers.release(fixtureId);
      trySucceeded = true;
    } finally {
      await cleanupBarrierAndProcesses(
        barriers,
        psql,
        fixtureId,
        [winnerPromise, loserPromise, gateHolderPromise],
        [winnerName, loserName, gateName],
        { trySucceeded },
      );
    }

    let confirm;
    let reject;
    let gateHolder;
    if (winner === 'confirm') {
      [confirm, reject, gateHolder] = await Promise.all([winnerPromise, loserPromise, gateHolderPromise]);
    } else {
      [confirm, reject, gateHolder] = await Promise.all([loserPromise, winnerPromise, gateHolderPromise]);
    }
    await assertBarrierDidNotTimeOut(barriers, fixtureId, `E ${winner} gate`);
    requireWorkerCompleted(gateHolder, `E ${winner} gate holder`);
    requireEqual(gateHolder.exitCode, 0, `E ${winner} gate holder exit`);
    requireWorkerCompleted(confirm, `E ${winner} confirm`);
    requireWorkerCompleted(reject, `E ${winner} reject`);
    if (confirm.pid === reject.pid) {
      throw new Error(`E ${winner}: expected distinct backend PIDs, got ${confirm.pid}`);
    }
    await psql.recordWorkerLockEvidence(loserName, { loserActivity, exactLocks });

    const winningWorker = winner === 'confirm' ? confirm : reject;
    const losingWorker = winner === 'confirm' ? reject : confirm;
    requireEqual(winningWorker.exitCode, 0, `E ${winner} winner`);
    requireEqual(losingWorker.exitCode, 1, `E ${winner} loser exit`);
    requireEqual(losingWorker.sqlState, 'P0409', `E ${winner} loser SQLSTATE`);
    if (!String(losingWorker.stderr ?? '').includes('SETTLEMENT_NOT_PENDING')) {
      throw new Error(`E ${winner} expected SETTLEMENT_NOT_PENDING, got: ${losingWorker.stderr}`);
    }
    const winnerPayload = JSON.parse(lastOutputLine(winningWorker.stdout));

    const state = await observerJson(psql, `
      SELECT json_build_object(
        'settlement',(SELECT status FROM public.settlements WHERE id='${settlementId}'::uuid),
        'confirmation_key',(SELECT confirmation_idempotency_key FROM public.settlements WHERE id='${settlementId}'::uuid),
        'allocation',(SELECT allocation_state FROM public.settlement_allocations WHERE settlement_id='${settlementId}'::uuid LIMIT 1),
        'allocation_amount',(SELECT amount_paise FROM public.settlement_allocations WHERE settlement_id='${settlementId}'::uuid LIMIT 1),
        'ledger',(SELECT count(*) FROM public.ledger_entries WHERE settlement_id='${settlementId}'::uuid),
        'notifications',(SELECT json_agg(json_build_object('type',notification_type,'status',status,'note',note) ORDER BY created_at, id) FROM public.notifications WHERE settlement_id='${settlementId}'::uuid)
      )::text
    `);
    const ledger = await ledgerSnapshot(psql, ids);
    const balances = deriveBalances(ledger, [ids.payerMember, ids.recipientMember]);
    requireEqual(balances.sum, '0', `E ${winner} ledger zero-sum`);

    const reqNotif = state.notifications.find((n) => n.type === 'PAYMENT_CONFIRMATION_REQUESTED');
    if (!reqNotif) throw new Error(`E ${winner}: PAYMENT_CONFIRMATION_REQUESTED missing`);

    if (winner === 'confirm') {
      requireEqual(winnerPayload.status, 'CONFIRMED', 'E confirm-winner payload status');
      requireEqual(state.settlement, 'CONFIRMED', 'E confirm-winner settlement');
      requireEqual(state.allocation, 'CONFIRMED', 'E confirm-winner allocation');
      requireEqual(Number(state.allocation_amount), 6000, 'E confirm-winner allocation amount');
      requireCount(state.ledger, 1, 'E confirm-winner ledger');
      requireCount(state.notifications.length, 2, 'E confirm-winner notification count');
      requireEqual(reqNotif.status, 'CONFIRMED', 'E confirm-winner request notification status');
      requireCount(state.notifications.filter((n) => n.type === 'PAYMENT_CONFIRMED' && n.status === 'CONFIRMED').length, 1, 'E confirmed terminal notification');
      requireEqual(balances.balances[ids.payerMember], '-4000', 'E confirm-winner payer balance');
      requireEqual(balances.balances[ids.recipientMember], '4000', 'E confirm-winner recipient balance');
    } else {
      requireEqual(winnerPayload.status, 'REJECTED', 'E reject-winner payload status');
      requireEqual(state.settlement, 'REJECTED', 'E reject-winner settlement');
      requireEqual(state.allocation, 'RELEASED', 'E reject-winner allocation');
      requireEqual(Number(state.allocation_amount), 6000, 'E reject-winner allocation amount');
      requireCount(state.ledger, 0, 'E reject-winner ledger');
      requireCount(state.notifications.length, 2, 'E reject-winner notification count');
      requireEqual(reqNotif.status, 'REJECTED', 'E reject-winner request notification status');
      const eRejNotifs = state.notifications.filter((n) => n.type === 'PAYMENT_REJECTED' && n.status === 'REJECTED');
      requireCount(eRejNotifs.length, 1, 'E rejected terminal notification');
      requireEqual(eRejNotifs[0].note, 'P57 reject', 'E reject-winner note');
      requireEqual(balances.balances[ids.payerMember], '-10000', 'E reject-winner payer balance');
      requireEqual(balances.balances[ids.recipientMember], '10000', 'E reject-winner recipient balance');
    }
    results[winner] = {
      ids,
      settlementId,
      confirm,
      reject,
      lockEvidence: { loserActivity, exactLocks, gateKey },
      balances,
      state,
    };
  }
  return {
    status: 'PASS',
    ...results,
    lockEvidence: {
      confirm: results.confirm.lockEvidence,
      reject: results.reject.lockEvidence,
    },
  };
}

export async function runF({ psql, fixtures, barriers, runId }) {
  const ids = await fixtures.createBase({ name: `P57-F-${runId}`, rideDebtPaise: 10000 });
  const settlementId = await reportAndSettle(psql, fixtures, ids, runId, 'F');
  await barriers.arm(settlementId, 'f_ledger_failure', settlementId);

  let worker;
  let before;
  let fEvidence;
  let trySucceeded = false;
  try {
    before = await ledgerSnapshot(psql, ids);
    const workerName = `p57-${runId}-F-confirm`;
    worker = await fixtures.confirmPayment({
      ids, settlementId, key: `p57-F-confirm-${runId}`, applicationName: workerName,
    });
    requireWorkerCompleted(worker, 'F confirm');
    requireEqual(worker.exitCode, 1, 'F confirmation exit');
    requireEqual(worker.sqlState, 'P7501', 'F injected SQLSTATE');
    const combinedFOutput = `${worker.stdout}\n${worker.stderr}`;
    const intermediateMatch = combinedFOutput.match(
      /P57_CONTROLLED_LEDGER_FAILURE settlement_status=CONFIRMED confirmed_allocations=([0-9]+) reserved_allocations=([0-9]+)/,
    );
    if (!intermediateMatch) {
      throw new Error('F trigger evidence missing exact CONFIRMED/confirmed/reserved intermediate state');
    }
    fEvidence = {
      settlement_status: 'CONFIRMED',
      confirmed_allocations: Number(intermediateMatch[1]),
      reserved_allocations: Number(intermediateMatch[2]),
    };
    requireEqual(fEvidence.confirmed_allocations, 6000, 'F intermediate confirmed allocations');
    requireEqual(fEvidence.reserved_allocations, 0, 'F intermediate reserved allocations');
    trySucceeded = true;
  } finally {
    try {
      await barriers.disarm(settlementId);
    } catch (cleanupError) {
      if (trySucceeded) throw cleanupError;
    }
  }

  const state = await observerJson(psql, `
    SELECT json_build_object(
      'settlement',(SELECT status FROM public.settlements WHERE id='${settlementId}'::uuid),
      'allocations',(SELECT json_agg(row_to_json(a)) FROM public.settlement_allocations a WHERE settlement_id='${settlementId}'::uuid),
      'ledger',(SELECT json_agg(row_to_json(l)) FROM public.ledger_entries l WHERE group_id='${ids.group}'),
      'confirmed_notifications',(SELECT count(*) FROM public.notifications WHERE settlement_id='${settlementId}'::uuid AND notification_type='PAYMENT_CONFIRMED'),
      'claim',(SELECT status FROM private.idempotency_claims WHERE operation_name='rpc_confirm_payment' AND key='p57-F-confirm-${runId}')
    )::text
  `);
  requireEqual(state.settlement, 'PENDING', 'F settlement rollback');
  requireCount(state.allocations.length, 1, 'F allocation count');
  requireEqual(state.allocations[0].allocation_state, 'RESERVED', 'F allocation rollback');
  requireCount(state.confirmed_notifications, 0, 'F confirmation notification rollback');
  requireEqual(state.claim, null, 'F idempotency claim rollback');
  const after = await ledgerSnapshot(psql, ids);
  requireEqual(JSON.stringify(after), JSON.stringify(before), 'F ledger snapshot rollback');

  return { status: 'PASS', ids, settlementId, worker, state, barrier: fEvidence };
}

export async function runG({ psql, fixtures, runId }) {
  const ids = await fixtures.createBase({ name: `P57-G-${runId}`, rideDebtPaise: 10000 });
  const outsiderDelete = await psql.query(`DELETE FROM public.group_members WHERE id='${ids.outsiderMember}'`);
  if (outsiderDelete.exitCode !== 0) {
    throw new Error(`G outsider removal failed: ${outsiderDelete.error ?? outsiderDelete.stderr}`);
  }

  const report = await fixtures.reportPayment({
    ids, amountPaise: 6000, key: `p57-G-report-${runId}`,
    applicationName: `p57-${runId}-G-report`,
  });
  requireWorkerCompleted(report, 'G report');
  requireEqual(report.exitCode, 0, 'G report');
  const settlementId = await fixtures.getSettlementId(ids);
  const confirm = await fixtures.confirmPayment({
    ids, settlementId, key: `p57-G-confirm-${runId}`,
    applicationName: `p57-${runId}-G-confirm`,
  });
  requireWorkerCompleted(confirm, 'G confirm');
  requireEqual(confirm.exitCode, 0, 'G confirm');
  const cancel = await fixtures.cancelRide({
    ids, key: `p57-G-cancel-${runId}`,
    applicationName: `p57-${runId}-G-cancel`,
  });
  requireWorkerCompleted(cancel, 'G cancel');
  requireEqual(cancel.exitCode, 0, 'G cancel');
  const refund = await fixtures.reportRefund({
    ids, settlementId, amountPaise: 2000, key: `p57-G-refund-${runId}`,
    applicationName: `p57-${runId}-G-refund`,
  });
  requireWorkerCompleted(refund, 'G refund report');
  requireEqual(refund.exitCode, 0, 'G refund report');

  const ledgerBefore = await ledgerSnapshot(psql, ids);
  requireCount(ledgerBefore.length, 3, 'G ledger count');
  const reversals = ledgerBefore.filter((entry) => entry.type === 'RIDE_REVERSAL');
  requireCount(reversals.length, 1, 'G ride reversal count');
  requireEqual(reversals[0].amount_paise, '10000', 'G ride reversal matches original ride charge');
  requireCount(ledgerBefore.filter((entry) => entry.type === 'SETTLEMENT_REFUNDED').length, 0, 'G pending refund has no ledger effect');

  const visibilityChecks = {};
  for (const [label, userId, expectedLedger, expectedNotifications] of [
    ['payer', ids.payerUser, 3, '2|PAYMENT_CONFIRMED,REFUND_CONFIRMATION_REQUESTED'],
    ['recipient', ids.recipientUser, 3, '1|PAYMENT_CONFIRMATION_REQUESTED'],
    ['outsider', ids.outsiderUser, 0, '0|'],
  ]) {
    const financial = await psql.worker({
      applicationName: `p57-${runId}-G-${label}-financial`,
      role: 'authenticated',
      userId,
      sql: `SELECT count(*)::text FROM public.ledger_entries WHERE group_id='${ids.group}';`,
    });
    requireWorkerCompleted(financial, `G ${label} financial visibility`);
    requireEqual(financial.exitCode, 0, `G ${label} financial SELECT exit`);
    requireCount(Number(lastOutputLine(financial.stdout) || -1), expectedLedger, `G ${label} financial visibility`);

    const notifications = await psql.worker({
      applicationName: `p57-${runId}-G-${label}-notifications`,
      role: 'authenticated',
      userId,
      sql: `SELECT count(*)::text||'|'||COALESCE(string_agg(notification_type,',' ORDER BY notification_type),'')
        FROM public.notifications
        WHERE group_id='${ids.group}';`,
    });
    requireWorkerCompleted(notifications, `G ${label} notifications`);
    requireEqual(notifications.exitCode, 0, `G ${label} notification SELECT exit`);
    const actualNotifications = lastOutputLine(notifications.stdout);
    requireEqual(actualNotifications, expectedNotifications, `G ${label} authenticated notification RLS visibility`);
    visibilityChecks[label] = actualNotifications;
  }

  const directPermissionAttempts = {};
  for (const [operation, sql] of [
    ['INSERT', `INSERT INTO public.ledger_entries(
      event_id,group_id,type,from_member_id,from_member_name_snapshot,to_member_id,to_member_name_snapshot,
      amount_paise,ride_id,idempotency_key
    ) VALUES (
      'p57-g-denied', '${ids.group}', 'RIDE_REVERSAL',
      '${ids.payerMember}','P57 Payer','${ids.recipientMember}','P57 Recipient',
      1,'${ids.ride}','p57-g-denied'
    );`],
    ['UPDATE', `UPDATE public.ledger_entries SET amount_paise=amount_paise WHERE group_id='${ids.group}';`],
    ['DELETE', `DELETE FROM public.ledger_entries WHERE group_id='${ids.group}';`],
    ['TRUNCATE', `TRUNCATE TABLE public.ledger_entries;`],
  ]) {
    const attempt = await psql.worker({
      applicationName: `p57-${runId}-G-auth-${operation}`,
      role: 'authenticated',
      userId: ids.payerUser,
      sql,
    });
    requireWorkerCompleted(attempt, `G authenticated ${operation}`);
    requireEqual(attempt.exitCode, 1, `G authenticated ${operation} exit`);
    requireEqual(attempt.sqlState, '42501', `G authenticated ${operation} SQLSTATE`);
    directPermissionAttempts[operation] = attempt;
    const unchanged = await ledgerSnapshot(psql, ids);
    requireEqual(JSON.stringify(unchanged), JSON.stringify(ledgerBefore), `G ledger unchanged after authenticated ${operation}`);
  }

  const privilegedTriggerAttempts = {};
  for (const [operation, sql] of [
    ['UPDATE', `UPDATE public.ledger_entries SET amount_paise=amount_paise WHERE group_id='${ids.group}';`],
    ['DELETE', `DELETE FROM public.ledger_entries WHERE group_id='${ids.group}';`],
    ['TRUNCATE', `TRUNCATE TABLE public.ledger_entries;`],
  ]) {
    const attempt = await psql.worker({
      applicationName: `p57-${runId}-G-postgres-${operation}`,
      role: 'postgres',
      sql,
    });
    requireWorkerCompleted(attempt, `G privileged ${operation}`);
    requireEqual(attempt.exitCode, 1, `G privileged ${operation} exit`);
    requireEqual(attempt.sqlState, 'P0001', `G privileged ${operation} SQLSTATE`);
    privilegedTriggerAttempts[operation] = attempt;
    const unchanged = await ledgerSnapshot(psql, ids);
    requireEqual(JSON.stringify(unchanged), JSON.stringify(ledgerBefore), `G ledger unchanged after privileged ${operation}`);
  }

  const notificationTypes = await observerJson(psql, `
    SELECT json_agg(row_to_json(n) ORDER BY n.notification_type,n.recipient_user_id)
    FROM (
      SELECT recipient_user_id::text,notification_type
      FROM public.notifications
      WHERE group_id='${ids.group}'
    ) n
  `);
  requireCount(notificationTypes.length, 3, 'G total notification count');
  requireCount(notificationTypes.filter((row) =>
    row.recipient_user_id === ids.payerUser
    && row.notification_type === 'PAYMENT_CONFIRMED'
  ).length, 1, 'G payer payment-confirmed notification');
  requireCount(notificationTypes.filter((row) =>
    row.recipient_user_id === ids.payerUser
    && row.notification_type === 'REFUND_CONFIRMATION_REQUESTED'
  ).length, 1, 'G payer refund-request notification');
  requireCount(notificationTypes.filter((row) =>
    row.recipient_user_id === ids.recipientUser
    && row.notification_type === 'PAYMENT_CONFIRMATION_REQUESTED'
  ).length, 1, 'G recipient confirmation-request notification');
  requireCount(notificationTypes.filter((row) => row.recipient_user_id === ids.outsiderUser).length, 0, 'G outsider notification count');

  return {
    status: 'PASS',
    ids,
    settlementId,
    ledgerBefore,
    visibilityChecks,
    directPermissionAttempts,
    privilegedTriggerAttempts,
    notificationTypes,
  };
}

export async function runH({ psql, fixtures, barriers, runId }) {
  const shortRun = String(runId).slice(0, 12);
  const results = {};
  for (const order of ['reject-first', 'cancel-first']) {
    const shortOrder = order === 'reject-first' ? 'r1' : 'x1';
    const ids = await fixtures.createBase({ name: `P57-H-${order}-${shortRun}`, rideDebtPaise: 10000 });
    const report = await fixtures.reportPayment({
      ids, amountPaise: 10000, key: `p57-H-${order}-report-${runId}`,
      applicationName: `p57-${shortRun}-H-${shortOrder}-rpt`,
    });
    requireWorkerCompleted(report, `H ${order} report`);
    requireEqual(report.exitCode, 0, `H ${order} report`);
    const settlementId = await fixtures.getSettlementId(ids);
    requireEqual(settlementId.length, 36, `H ${order} settlement id`);

    const fixtureId = `p57-H-${order}-${runId}`;
    const gateKey = await barriers.arm(fixtureId, 'settlement_update', settlementId);
    const rejectName = `p57-${shortRun}-H-${shortOrder}-rej`;
    const cancelName = `p57-${shortRun}-H-${shortOrder}-cxl`;
    const gateName = `p57-${shortRun}-H-${shortOrder}-GATE`;
    const winnerName = order === 'reject-first' ? rejectName : cancelName;
    const loserName = order === 'reject-first' ? cancelName : rejectName;

    let gateHolderPromise;
    let winnerPromise;
    let loserPromise;
    let loserActivity;
    let exactLocks;
    let trySucceeded = false;
    try {
      gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);
      if (!(await barriers.waitForGateHolder(fixtureId, gateName, gateKey))) {
        throw new Error(`H ${order}: test gate holder did not acquire gate lock before winner start`);
      }
      winnerPromise = order === 'reject-first'
        ? fixtures.rejectPayment({
            ids, settlementId, key: `p57-H-reject-${order}-${runId}`,
            applicationName: rejectName,
            note: 'P57 reject',
          })
        : fixtures.cancelRide({
            ids, key: `p57-H-cancel-${order}-${runId}`,
            applicationName: cancelName,
          });
      if (!(await barriers.waitUntilReached(fixtureId, winnerName, gateName))) {
        throw new Error(`H ${order}: test gate did not prove exact winner/holder relationship`);
      }
      loserPromise = order === 'reject-first'
        ? fixtures.cancelRide({
            ids, key: `p57-H-cancel-${order}-${runId}`,
            applicationName: cancelName,
          })
        : fixtures.rejectPayment({
            ids, settlementId, key: `p57-H-reject-${order}-${runId}`,
            applicationName: rejectName,
            note: 'P57 reject',
          });
      loserActivity = await waitForBlockingPid(barriers, loserName, 30_000);
      exactLocks = await waitForExactAdvisoryBlocker(barriers, loserName, winnerName, ids.group, 30_000);
      if (!exactLocks?.valid) {
        throw new Error(`H ${order}: exact production advisory-lock blocker evidence missing`);
      }
      await barriers.release(fixtureId);
      trySucceeded = true;
    } finally {
      await cleanupBarrierAndProcesses(
        barriers,
        psql,
        fixtureId,
        [winnerPromise, loserPromise, gateHolderPromise],
        [winnerName, loserName, gateName],
        { trySucceeded },
      );
    }

    let rejectResult;
    let cancelResult;
    let gateHolder;
    if (order === 'reject-first') {
      [rejectResult, cancelResult, gateHolder] = await Promise.all([winnerPromise, loserPromise, gateHolderPromise]);
    } else {
      [rejectResult, cancelResult, gateHolder] = await Promise.all([loserPromise, winnerPromise, gateHolderPromise]);
    }
    await assertBarrierDidNotTimeOut(barriers, fixtureId, `H ${order} gate`);
    requireWorkerCompleted(gateHolder, `H ${order} gate holder`);
    requireEqual(gateHolder.exitCode, 0, `H ${order} gate holder exit`);
    requireWorkerCompleted(rejectResult, `H ${order} reject`);
    requireWorkerCompleted(cancelResult, `H ${order} cancel`);
    if (rejectResult.pid === cancelResult.pid) {
      throw new Error(`H ${order}: expected distinct backend PIDs, got ${rejectResult.pid}`);
    }
    await psql.recordWorkerLockEvidence(loserName, { loserActivity, exactLocks });

    const state = await observerJson(psql, `
      SELECT json_build_object(
        'ride',(SELECT row_to_json(r) FROM public.rides r WHERE id='${ids.ride}'),
        'settlement',(SELECT row_to_json(s) FROM public.settlements s WHERE id='${settlementId}'::uuid),
        'allocations',(SELECT json_agg(row_to_json(a)) FROM public.settlement_allocations a WHERE settlement_id='${settlementId}'::uuid),
        'ledger',(SELECT json_agg(row_to_json(l) ORDER BY l.created_at, l.id) FROM public.ledger_entries l WHERE group_id='${ids.group}'),
        'notifications',(SELECT json_agg(row_to_json(n) ORDER BY n.created_at, n.id) FROM public.notifications n WHERE group_id='${ids.group}')
      )::text
    `);
    const ledger = await ledgerSnapshot(psql, ids);
    const balances = deriveBalances(ledger, [ids.payerMember, ids.recipientMember]);
    requireEqual(balances.sum, '0', `H ${order} ledger zero-sum`);
    requireEqual(balances.balances[ids.payerMember], '0', `H ${order} payer settled zero balance`);
    requireEqual(balances.balances[ids.recipientMember], '0', `H ${order} recipient settled zero balance`);

    requireEqual(state.ride.status, 'CANCELLED', `H ${order} ride`);
    requireEqual(state.settlement.status, 'REJECTED', `H ${order} settlement`);
    requireCount(state.allocations?.length ?? 0, 1, `H ${order} allocations`);
    requireEqual(state.allocations[0].allocation_state, 'RELEASED', `H ${order} allocation state`);
    requireEqual(Number(state.allocations[0].amount_paise), 10000, `H ${order} allocation amount`);
    requireCount(state.ledger.length, 2, `H ${order} ledger`);
    requireCount(state.ledger.filter((entry) => entry.type === 'RIDE_REVERSAL').length, 1, `H ${order} reversal`);
    requireCount(state.ledger.filter((entry) => entry.type === 'SETTLEMENT_CONFIRMED').length, 0, `H ${order} no confirmed entry`);
    requireCount(state.notifications.length, 2, `H ${order} notifications`);

    const reqNotif = state.notifications.find((n) => n.notification_type === 'PAYMENT_CONFIRMATION_REQUESTED');
    const rejNotif = state.notifications.find((n) => n.notification_type === 'PAYMENT_REJECTED');
    if (!reqNotif || !rejNotif) throw new Error(`H ${order}: missing expected notifications`);
    requireEqual(reqNotif.status, 'REJECTED', `H ${order} request notification status`);
    requireEqual(rejNotif.status, 'REJECTED', `H ${order} rejection notification status`);

    if (order === 'reject-first') {
      requireEqual(rejectResult.exitCode, 0, 'H reject-first rejection');
      requireEqual(cancelResult.exitCode, 0, 'H reject-first cancellation');
      const rejectPayload = JSON.parse(lastOutputLine(rejectResult.stdout));
      const cancelPayload = JSON.parse(lastOutputLine(cancelResult.stdout));
      requireEqual(rejectPayload.status, 'REJECTED', 'H reject-first reject payload status');
      requireEqual(cancelPayload.status, 'CANCELLED', 'H reject-first cancel payload status');
      requireEqual(cancelPayload.rejected_pending_settlements, 0, 'H reject-first rejected_pending_settlements');
      if (!String(state.settlement.confirmation_idempotency_key ?? '').startsWith('claim:')) {
        throw new Error(`H reject-first expected claim: confirmation_idempotency_key, got ${state.settlement.confirmation_idempotency_key}`);
      }
      requireEqual(rejNotif.note, 'P57 reject', 'H reject-first rejection note');
    } else {
      requireEqual(cancelResult.exitCode, 0, 'H cancel-first cancellation');
      requireEqual(rejectResult.exitCode, 1, 'H cancel-first rejection failure');
      requireEqual(rejectResult.sqlState, 'P0409', 'H cancel-first rejection SQLSTATE');
      if (!String(rejectResult.stderr ?? '').includes('SETTLEMENT_NOT_PENDING')) {
        throw new Error(`H cancel-first expected SETTLEMENT_NOT_PENDING, got: ${rejectResult.stderr}`);
      }
      const cancelPayload = JSON.parse(lastOutputLine(cancelResult.stdout));
      requireEqual(cancelPayload.status, 'CANCELLED', 'H cancel-first cancel payload status');
      requireEqual(cancelPayload.rejected_pending_settlements, 1, 'H cancel-first rejected_pending_settlements');
      if (!String(state.settlement.confirmation_idempotency_key ?? '').startsWith('void:')) {
        throw new Error(`H cancel-first expected void: confirmation_idempotency_key, got ${state.settlement.confirmation_idempotency_key}`);
      }
      if (!String(rejNotif.note ?? '').includes('Automatically voided because ride')) {
        throw new Error(`H cancel-first expected auto-void note, got ${rejNotif.note}`);
      }
    }

    results[order] = {
      ids,
      settlementId,
      rejectResult,
      cancelResult,
      lockEvidence: { loserActivity, exactLocks, gateKey },
      balances,
      state,
    };
  }
  return {
    status: 'PASS',
    ...results,
    lockEvidence: {
      'reject-first': results['reject-first'].lockEvidence,
      'cancel-first': results['cancel-first'].lockEvidence,
    },
  };
}
