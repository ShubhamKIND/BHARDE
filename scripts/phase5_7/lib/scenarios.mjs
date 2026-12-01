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

function sqlEsc(value) {
  return String(value).replaceAll("'", "''");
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

async function groupCounts(psql, ids) {
  return observerJson(psql, `
    SELECT json_build_object(
      'settlements',(SELECT count(*) FROM public.settlements WHERE group_id='${ids.group}'),
      'settlement_allocations',(SELECT count(*) FROM public.settlement_allocations WHERE group_id='${ids.group}'),
      'ledger',(SELECT count(*) FROM public.ledger_entries WHERE group_id='${ids.group}'),
      'notifications',(SELECT count(*) FROM public.notifications WHERE group_id='${ids.group}')
    )::text
  `);
}

export async function runA({ psql, fixtures, barriers, runId, evidence }) {
  const name = `P57-A-${runId}`;
  const ids = await fixtures.createBase({ name, rideDebtPaise: 10000 });
  const key = `p57-A-${runId}`;
  await barriers.arm(key, 'a-idempotency-claim', ids.group);

  const holderName = `p57-${runId}-A-HOLDER`;
  const holderPromise = barriers.startProductionLockHolder(key, holderName, ids.group);

  const w1Name = `p57-${runId}-A-W1`;
  const w2Name = `p57-${runId}-A-W2`;
  const w1Promise = fixtures.reportPayment({ ids, amountPaise: 6000, key, applicationName: w1Name });
  // Scenario A proves transaction/row contention at private.idempotency_claims,
  // while the external holder preserves the production advisory-lock prerequisite.
  const w2Promise = fixtures.reportPayment({ ids, amountPaise: 6000, key, applicationName: w2Name });

  const w2Activity = await waitForBlockingPid(barriers, w2Name, 30_000);
  const exactLocks = await barriers.exactAdvisoryEvidence([holderName, w1Name, w2Name], ids.group);
  const w1Backend = await barriers.waitForWorkerApplication(w1Name, 100);
  const w2Backend = await barriers.waitForWorkerApplication(w2Name, 100);
  if (!w1Backend || !w2Backend) throw new Error('A worker backend PID evidence missing');
  const w1Pid = Number(w1Backend.split('|')[0]);
  const w2Pid = Number(w2Backend.split('|')[0]);
  if (!Number.isInteger(w1Pid) || !Number.isInteger(w2Pid)) throw new Error('A worker PID evidence ambiguous');
  const blockerText = w2Backend.split('|').slice(3).join('|');
  let w2Blockers;
  try {
    w2Blockers = JSON.parse(blockerText.replace(/^\[/, '['));
  } catch {
    w2Blockers = [];
  }
  if (w2Blockers.length !== 1 || w2Blockers[0] !== w1Pid) {
    throw new Error('A W2 is not blocked exactly by W1');
  }
  const idempotencyEvidence = await barriers.exactIdempotencyClaimEvidence(
    w2Name,
    'rpc_report_payment',
    key,
    ids.payerUser,
  );
  if (!idempotencyEvidence?.claim || idempotencyEvidence.claim.key !== key) {
    throw new Error('A idempotency claim identity is missing');
  }
  if (!String(w2Activity).includes('transactionid')) {
    throw new Error('A W2 is not blocked by an idempotency transaction');
  }
  await barriers.release(key);

  const [w1, w2, holder] = await Promise.all([w1Promise, w2Promise, holderPromise]);
  requireWorkerCompleted(w1, 'A W1');
  requireWorkerCompleted(w2, 'A W2');
  requireWorkerCompleted(holder, 'A holder');
  requireEqual(w1.exitCode, 0, 'A W1 exit');
  requireEqual(w2.exitCode, 0, 'A W2 exit');
  requireEqual(holder.exitCode, 0, 'A holder exit');
  if (!w2Activity || !/^[0-9]+\|/.test(w2Activity)) throw new Error('A W2 activity evidence missing');
  if (!String(w2Activity).includes('transactionid')) throw new Error('A W2 was not waiting on transaction ID');

  const state = await observerJson(psql, `
    SELECT json_build_object(
      'settlements',(SELECT json_agg(row_to_json(s)) FROM public.settlements s WHERE group_id='${ids.group}'),
      'allocations',(SELECT json_agg(row_to_json(a)) FROM public.settlement_allocations a WHERE group_id='${ids.group}'),
      'ledger',(SELECT json_agg(row_to_json(l)) FROM public.ledger_entries l WHERE group_id='${ids.group}' AND type IN ('RIDE_CHARGE','SETTLEMENT_CONFIRMED')),
      'notifications',(SELECT json_agg(row_to_json(n)) FROM public.notifications n WHERE group_id='${ids.group}')
    )::text
  `);
  requireCount(state.settlements?.length ?? 0, 1, 'A settlement count');
  requireCount(state.allocations?.length ?? 0, 1, 'A allocation count');
  requireCount(state.notifications?.length ?? 0, 1, 'A notification count');
  const ledger = await ledgerSnapshot(psql, ids);
  const balances = deriveBalances(ledger, [ids.payerMember, ids.recipientMember]);
  requireEqual(balances.sum, '0', 'A ledger zero-sum');

  return {
    status: 'PASS',
    ids,
    workers: { w1, w2, holder },
    lockEvidence: { w2Activity, exactLocks },
  };
}

async function barrierWaitForAdvisoryHolder(barriers, applicationName, groupId) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const evidence = await barriers.exactAdvisoryEvidence([applicationName], groupId);
    if (evidence && evidence !== 'null') {
      try {
        const rows = JSON.parse(evidence);
        if (rows.some((row) => row.granted === true)) return evidence;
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
      if (!blockerText.includes('[]')) return activity;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

export async function runB({ psql, fixtures, barriers, runId }) {
  const results = {};
  for (const order of ['confirm-first', 'cancel-first']) {
    const ids = await fixtures.createBase({ name: `P57-B-${order}-${runId}`, rideDebtPaise: 10000 });
    const report = await fixtures.reportPayment({
      ids, amountPaise: 10000, key: `p57-B-${order}-report-${runId}`,
      applicationName: `p57-${runId}-B-${order}-report`,
    });
    requireEqual(report.exitCode, 0, `B ${order} report`);
    const settlementId = await fixtures.getSettlementId(ids);
    requireEqual(settlementId.length, 36, `B ${order} settlement id`);

    const fixtureId = `p57-B-${order}-${runId}`;
    await barriers.arm(fixtureId, 'settlement_update', settlementId);
    const confirmName = `p57-${runId}-B-${order}-confirm`;
    const cancelName = `p57-${runId}-B-${order}-cancel`;
    const gateName = `p57-${runId}-B-${order}-GATE`;
    const gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);
    const winnerPromise = order === 'confirm-first'
      ? fixtures.confirmPayment({
          ids, settlementId, key: `p57-B-confirm-${order}-${runId}`,
          applicationName: confirmName,
        })
      : fixtures.cancelRide({
          ids, key: `p57-B-cancel-${order}-${runId}`,
          applicationName: cancelName,
        });
    const winnerName = order === 'confirm-first' ? confirmName : cancelName;
    if (!(await barriers.waitUntilReached(fixtureId, winnerName, gateName))) {
      throw new Error(`B ${order}: test gate did not prove exact winner/holder relationship`);
    }
    const loserPromise = order === 'confirm-first'
      ? fixtures.cancelRide({
          ids, key: `p57-B-cancel-${order}-${runId}`,
          applicationName: cancelName,
        })
      : fixtures.confirmPayment({
          ids, settlementId, key: `p57-B-confirm-${order}-${runId}`,
          applicationName: confirmName,
        });
    const loserName = order === 'confirm-first' ? cancelName : confirmName;
    const loserActivity = await waitForBlockingPid(barriers, loserName, 30_000);
    const exactLocks = await barriers.validateExactAdvisoryBlocker(loserName, winnerName, ids.group);
    if (!exactLocks?.valid) {
      throw new Error(`B ${order}: exact production advisory-lock blocker evidence missing`);
    }
    await barriers.release(fixtureId);
    let confirmResult;
    let cancelResult;
    let gateHolder;
    if (order === 'confirm-first') {
      [confirmResult, cancelResult, gateHolder] = await Promise.all([winnerPromise, loserPromise, gateHolderPromise]);
    } else {
      [confirmResult, cancelResult, gateHolder] = await Promise.all([loserPromise, winnerPromise, gateHolderPromise]);
    }
    if (gateHolder.exitCode !== 0) throw new Error(`B ${order}: test gate holder did not complete cleanly`);
    requireWorkerCompleted(confirmResult, `B ${order} confirm`);
    requireWorkerCompleted(cancelResult, `B ${order} cancel`);

    const state = await observerJson(psql, `
      SELECT json_build_object(
        'ride',(SELECT row_to_json(r) FROM public.rides r WHERE id='${ids.ride}'),
        'settlement',(SELECT row_to_json(s) FROM public.settlements s WHERE id='${settlementId}'::uuid),
        'allocations',(SELECT json_agg(row_to_json(a)) FROM public.settlement_allocations a WHERE settlement_id='${settlementId}'::uuid),
        'ledger',(SELECT json_agg(row_to_json(l)) FROM public.ledger_entries l WHERE group_id='${ids.group}'),
        'notifications',(SELECT json_agg(row_to_json(n)) FROM public.notifications n WHERE group_id='${ids.group}')
      )::text
    `);
    if (order === 'confirm-first') {
      requireEqual(confirmResult.exitCode, 0, 'B confirm-first confirmation');
      requireEqual(cancelResult.exitCode, 0, 'B confirm-first cancellation');
      requireEqual(state.ride.status, 'CANCELLED', 'B confirm-first ride');
      requireEqual(state.settlement.status, 'CONFIRMED', 'B confirm-first settlement');
      requireCount(state.ledger.length, 3, 'B confirm-first ledger');
      requireCount(state.notifications.length, 2, 'B confirm-first notifications');
      requireCount(state.ledger.filter((entry) => entry.type === 'RIDE_REVERSAL').length, 1, 'B confirm-first reversal');
      requireCount(state.ledger.filter((entry) => entry.type === 'SETTLEMENT_CONFIRMED').length, 1, 'B confirm-first confirmed entry');
    } else {
      requireEqual(cancelResult.exitCode, 0, 'B cancel-first cancellation');
      requireEqual(confirmResult.exitCode, 1, 'B cancel-first confirmation failure');
      requireEqual(confirmResult.sqlState, 'P0409', 'B cancel-first confirmation SQLSTATE');
      requireEqual(state.ride.status, 'CANCELLED', 'B cancel-first ride');
      requireEqual(state.settlement.status, 'REJECTED', 'B cancel-first settlement');
      requireCount(state.ledger.length, 2, 'B cancel-first ledger');
      requireCount(state.notifications.length, 2, 'B cancel-first notifications');
      requireCount(state.ledger.filter((entry) => entry.type === 'RIDE_REVERSAL').length, 1, 'B cancel-first reversal');
      requireCount(state.notifications.filter((entry) => entry.notification_type === 'PAYMENT_REJECTED').length, 1, 'B cancel-first rejection notification');
    }
    results[order] = {
      ids,
      settlementId,
      confirmResult,
      cancelResult,
      lockEvidence: { loserActivity, exactLocks },
      state,
    };
  }
  return { status: 'PASS', ...results };
}

export async function runC({ psql, fixtures, barriers, runId }) {
  const ids = await fixtures.createBase({ name: `P57-C-${runId}`, rideDebtPaise: 10000 });
  const fixtureId = `p57-C-${runId}`;
  await barriers.arm(fixtureId, 'settlement_insert', ids.group);
  const gateName = `p57-${runId}-C-GATE`;
  const gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);

  const w1Name = `p57-${runId}-C-W1`;
  const w2Name = `p57-${runId}-C-W2`;
  const w1Promise = fixtures.reportPayment({
    ids, amountPaise: 6000, key: `p57-C-key-1-${runId}`, applicationName: w1Name,
  });
  if (!(await barriers.waitUntilReached(fixtureId, w1Name, gateName))) {
    throw new Error('C: test gate did not prove exact W1/holder relationship');
  }
  const w2Promise = fixtures.reportPayment({
    ids, amountPaise: 6000, key: `p57-C-key-2-${runId}`, applicationName: w2Name,
  });
  const w2Activity = await waitForBlockingPid(barriers, w2Name, 30_000);
  const exactLocks = await barriers.validateExactAdvisoryBlocker(w2Name, w1Name, ids.group);
  if (!exactLocks?.valid) throw new Error('C: exact production advisory-lock blocker evidence missing');
  await barriers.release(fixtureId);
  const [w1, w2, gateHolder] = await Promise.all([w1Promise, w2Promise, gateHolderPromise]);
  if (gateHolder.exitCode !== 0) throw new Error('C: test gate holder did not complete cleanly');
  requireWorkerCompleted(w1, 'C W1');
  requireWorkerCompleted(w2, 'C W2');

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
  requireEqual(report.exitCode, 0, `${scenarioName} report`);
  return fixtures.getSettlementId(ids);
}

export async function runD({ psql, fixtures, barriers, runId }) {
  const ids = await fixtures.createBase({ name: `P57-D-${runId}`, rideDebtPaise: 10000 });
  const settlementId = await reportAndSettle(psql, fixtures, ids, runId, 'D');
  const fixtureId = `p57-D-${runId}`;
  await barriers.arm(fixtureId, 'settlement_update', settlementId);
  const gateName = `p57-${runId}-D-GATE`;
  const gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);

  const w1Name = `p57-${runId}-D-W1`;
  const w2Name = `p57-${runId}-D-W2`;
  const w1Promise = fixtures.confirmPayment({
    ids, settlementId, key: `p57-D-confirm-1-${runId}`, applicationName: w1Name,
  });
  if (!(await barriers.waitUntilReached(fixtureId, w1Name, gateName))) {
    throw new Error('D: test gate did not prove exact W1/holder relationship');
  }
  const w2Promise = fixtures.confirmPayment({
    ids, settlementId, key: `p57-D-confirm-2-${runId}`, applicationName: w2Name,
  });
  const w2Activity = await waitForBlockingPid(barriers, w2Name, 30_000);
  const exactLocks = await barriers.validateExactAdvisoryBlocker(w2Name, w1Name, ids.group);
  if (!exactLocks?.valid) throw new Error('D: exact production advisory-lock blocker evidence missing');
  await barriers.release(fixtureId);
  const [w1, w2, gateHolder] = await Promise.all([w1Promise, w2Promise, gateHolderPromise]);
  if (gateHolder.exitCode !== 0) throw new Error('D: test gate holder did not complete cleanly');
  requireWorkerCompleted(w1, 'D W1');
  requireWorkerCompleted(w2, 'D W2');

  requireCount([w1, w2].filter((worker) => worker.exitCode === 0).length, 1, 'D success count');
  const loser = w1.exitCode === 0 ? w2 : w1;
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
  const results = {};
  for (const winner of ['confirm', 'reject']) {
    const ids = await fixtures.createBase({ name: `P57-E-${winner}-${runId}`, rideDebtPaise: 10000 });
    const settlementId = await reportAndSettle(psql, fixtures, ids, runId, `E-${winner}`);
    const fixtureId = `p57-E-${winner}-${runId}`;
    await barriers.arm(fixtureId, 'settlement_update', settlementId);
    const gateName = `p57-${runId}-E-${winner}-GATE`;
    const gateHolderPromise = barriers.startGateHolder(fixtureId, gateName);

    const confirmName = `p57-${runId}-E-${winner}-confirm`;
    const rejectName = `p57-${runId}-E-${winner}-reject`;
    const winnerPromise = winner === 'confirm'
      ? fixtures.confirmPayment({
          ids, settlementId, key: `p57-E-confirm-${winner}-${runId}`, applicationName: confirmName,
        })
      : fixtures.rejectPayment({
          ids, settlementId, key: `p57-E-reject-${winner}-${runId}`, applicationName: rejectName,
        });
    const winnerName = winner === 'confirm' ? confirmName : rejectName;
    if (!(await barriers.waitUntilReached(fixtureId, winnerName, gateName))) {
      throw new Error(`E ${winner}: test gate did not prove exact winner/holder relationship`);
    }
    const loserName = winner === 'confirm' ? rejectName : confirmName;
    const loserPromise = winner === 'confirm'
      ? fixtures.rejectPayment({
          ids, settlementId, key: `p57-E-reject-${winner}-${runId}`, applicationName: rejectName,
        })
      : fixtures.confirmPayment({
          ids, settlementId, key: `p57-E-confirm-${winner}-${runId}`, applicationName: confirmName,
        });
    const loserActivity = await waitForBlockingPid(barriers, loserName, 30_000);
    const exactLocks = await barriers.validateExactAdvisoryBlocker(loserName, winnerName, ids.group);
    if (!exactLocks?.valid) throw new Error(`E ${winner}: exact production advisory-lock blocker evidence missing`);
    await barriers.release(fixtureId);
    let confirm;
    let reject;
    let gateHolder;
    if (winner === 'confirm') {
      [confirm, reject, gateHolder] = await Promise.all([winnerPromise, loserPromise, gateHolderPromise]);
    } else {
      [confirm, reject, gateHolder] = await Promise.all([loserPromise, winnerPromise, gateHolderPromise]);
    }
    if (gateHolder.exitCode !== 0) throw new Error(`E ${winner}: test gate holder did not complete cleanly`);
    requireWorkerCompleted(confirm, `E ${winner} confirm`);
    requireWorkerCompleted(reject, `E ${winner} reject`);

    const winningWorker = winner === 'confirm' ? confirm : reject;
    const losingWorker = winner === 'confirm' ? reject : confirm;
    requireEqual(winningWorker.exitCode, 0, `E ${winner} winner`);
    requireEqual(losingWorker.exitCode, 1, `E ${winner} loser exit`);
    requireEqual(losingWorker.sqlState, 'P0409', `E ${winner} loser SQLSTATE`);

    const state = await observerJson(psql, `
      SELECT json_build_object(
        'settlement',(SELECT status FROM public.settlements WHERE id='${settlementId}'::uuid),
        'allocation',(SELECT allocation_state FROM public.settlement_allocations WHERE settlement_id='${settlementId}'::uuid LIMIT 1),
        'ledger',(SELECT count(*) FROM public.ledger_entries WHERE settlement_id='${settlementId}'::uuid),
        'notifications',(SELECT json_agg(notification_type) FROM public.notifications WHERE settlement_id='${settlementId}'::uuid)
      )::text
    `);
    if (winner === 'confirm') {
      requireEqual(state.settlement, 'CONFIRMED', 'E confirm-winner settlement');
      requireEqual(state.allocation, 'CONFIRMED', 'E confirm-winner allocation');
      requireCount(state.ledger, 1, 'E confirm-winner ledger');
      requireCount(state.notifications.length, 2, 'E confirm-winner notification count');
      requireCount(state.notifications.filter((type) => type === 'PAYMENT_CONFIRMATION_REQUESTED').length, 1, 'E confirmation request notification');
      requireCount(state.notifications.filter((type) => type === 'PAYMENT_CONFIRMED').length, 1, 'E confirmed terminal notification');
    } else {
      requireEqual(state.settlement, 'REJECTED', 'E reject-winner settlement');
      requireEqual(state.allocation, 'RELEASED', 'E reject-winner allocation');
      requireCount(state.ledger, 0, 'E reject-winner ledger');
      requireCount(state.notifications.length, 2, 'E reject-winner notification count');
      requireCount(state.notifications.filter((type) => type === 'PAYMENT_CONFIRMATION_REQUESTED').length, 1, 'E rejection request notification');
      requireCount(state.notifications.filter((type) => type === 'PAYMENT_REJECTED').length, 1, 'E rejected terminal notification');
    }
    results[winner] = { ids, settlementId, confirm, reject, lockEvidence: { loserActivity, exactLocks }, state };
  }
  return { status: 'PASS', ...results };
}

export async function runF({ psql, fixtures, barriers, runId }) {
  const ids = await fixtures.createBase({ name: `P57-F-${runId}`, rideDebtPaise: 10000 });
  const settlementId = await reportAndSettle(psql, fixtures, ids, runId, 'F');
  await barriers.arm(settlementId, 'f_ledger_failure', settlementId);

  const before = await ledgerSnapshot(psql, ids);
  const workerName = `p57-${runId}-F-confirm`;
  const worker = await fixtures.confirmPayment({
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
  const fEvidence = {
    settlement_status: 'CONFIRMED',
    confirmed_allocations: Number(intermediateMatch[1]),
    reserved_allocations: Number(intermediateMatch[2]),
  };

  const state = await observerJson(psql, `
    SELECT json_build_object(
      'settlement',(SELECT status FROM public.settlements WHERE id='${settlementId}'::uuid),
      'allocations',(SELECT json_agg(row_to_json(a)) FROM public.settlement_allocations WHERE settlement_id='${settlementId}'::uuid),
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
  await psql.query(`DELETE FROM public.group_members WHERE id='${ids.outsiderMember}'`);

  const report = await fixtures.reportPayment({
    ids, amountPaise: 6000, key: `p57-G-report-${runId}`,
    applicationName: `p57-${runId}-G-report`,
  });
  requireEqual(report.exitCode, 0, 'G report');
  const settlementId = await fixtures.getSettlementId(ids);
  const confirm = await fixtures.confirmPayment({
    ids, settlementId, key: `p57-G-confirm-${runId}`,
    applicationName: `p57-${runId}-G-confirm`,
  });
  requireEqual(confirm.exitCode, 0, 'G confirm');
  const refund = await fixtures.reportRefund({
    ids, settlementId, amountPaise: 2000, key: `p57-G-refund-${runId}`,
    applicationName: `p57-${runId}-G-refund`,
  });
  requireEqual(refund.exitCode, 0, 'G refund report');
  requireWorkerCompleted(report, 'G report');
  requireWorkerCompleted(confirm, 'G confirm');
  requireWorkerCompleted(refund, 'G refund report');

  const ledgerBefore = await ledgerSnapshot(psql, ids);
  requireCount(ledgerBefore.length, 2, 'G ledger count');
  requireCount(ledgerBefore.filter((entry) => entry.type === 'SETTLEMENT_REFUNDED').length, 0, 'G pending refund has no ledger effect');

  const visibilityChecks = {};
  for (const [label, userId, memberId, expectedLedger] of [
    ['payer', ids.payerUser, ids.payerMember, 2],
    ['recipient', ids.recipientUser, ids.recipientMember, 2],
    ['outsider', ids.outsiderUser, ids.outsiderMember, 0],
  ]) {
    const financial = await psql.worker({
      applicationName: `p57-${runId}-G-${label}-financial`,
      role: 'authenticated',
      userId,
      sql: `SELECT count(*)::text FROM public.ledger_entries WHERE group_id='${ids.group}';`,
    });
    requireEqual(financial.exitCode, 0, `G ${label} financial SELECT exit`);
    requireCount(Number(financial.stdout.trim().split('\n').find((line) => /^\d+$/.test(line.trim())) ?? -1), expectedLedger, `G ${label} financial visibility`);

    const notifications = await psql.worker({
      applicationName: `p57-${runId}-G-${label}-notifications`,
      role: 'authenticated',
      userId,
      sql: `SELECT count(*)::text||'|'||COALESCE(string_agg(notification_type,',' ORDER BY notification_type),'')
        FROM public.notifications
        WHERE group_id='${ids.group}';`,
    });
    requireWorkerCompleted(financial, `G ${label} financial visibility`);
    requireWorkerCompleted(notifications, `G ${label} notifications`);
    requireEqual(notifications.exitCode, 0, `G ${label} notification SELECT exit`);
    visibilityChecks[label] = notifications.stdout.trim();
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
    requireEqual(attempt.exitCode, 1, `G authenticated ${operation} exit`);
    requireEqual(attempt.sqlState, '42501', `G authenticated ${operation} SQLSTATE`);
    requireWorkerCompleted(attempt, `G authenticated ${operation}`);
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
    requireEqual(attempt.exitCode, 1, `G privileged ${operation} exit`);
    requireEqual(attempt.sqlState, 'P0001', `G privileged ${operation} SQLSTATE`);
    requireWorkerCompleted(attempt, `G privileged ${operation}`);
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
