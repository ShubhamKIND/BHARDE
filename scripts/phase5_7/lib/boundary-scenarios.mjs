import crypto from 'node:crypto';
import { requireCount, requireEqual, deriveBalances } from './assertions.mjs';

function lastOutputLine(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? '';
}

function requireWorkerCompleted(worker, label) {
  if (!worker) throw new Error(`${label}: worker result missing`);
  if (worker.uncertain || worker.timedOut) throw new Error(`${label}: worker completion uncertain or timed out`);
  if (worker.pid == null) throw new Error(`${label}: backend PID missing`);
  if (worker.exitCode == null || worker.exitCode < 0) throw new Error(`${label}: invalid exit code`);
  return worker;
}

async function queryJson(db, sql, params) {
  const res = await db.query(sql, params ? { params } : undefined);
  if (res.exitCode !== 0) {
    throw new Error(`Boundary query failed: ${res.error ?? res.stderr}`);
  }
  const text = res.stdout.trim();
  return text ? JSON.parse(text) : null;
}

export async function runRpc001Boundary({ db, fixtures, runId }) {
  const prefix = 'Automatically voided because ride "';
  const suffix = '" was cancelled. Please submit a new payment for any remaining valid rides.';
  const maxDescLen = 280 - [...prefix].length - [...suffix].length; // 170 chars
  requireEqual(maxDescLen, 170, 'RPC-001 expected max description length');

  const cases = [
    {
      caseId: 'long-ascii-200',
      description: 'A'.repeat(200),
      expectTruncated: true,
      expectedNoteLen: 280,
    },
    {
      caseId: 'long-multibyte-198',
      // 18 * 11 = 198 chars (well within rides.description <= 200 chars, > 500 UTF-8 bytes)
      description: 'रिक्शा🚕सफर '.repeat(18),
      expectTruncated: true,
      expectedNoteLen: 280,
    },
    {
      caseId: 'exact-boundary-170',
      description: 'B'.repeat(170),
      expectTruncated: false,
      expectedNoteLen: 280,
    },
    {
      caseId: 'short-40',
      description: 'Short Airport Ride 🛺',
      expectTruncated: false,
      expectedNoteLen: [...prefix].length + [...'Short Airport Ride 🛺'].length + [...suffix].length,
    },
  ];

  const caseResults = [];
  for (const testCase of cases) {
    const ids = await fixtures.createBase({
      name: `P57-RPC001-${testCase.caseId}-${runId}`,
      rideDebtPaise: 10000,
      rideDescription: testCase.description,
    });

    const report = await fixtures.reportPayment({
      ids,
      amountPaise: 5000,
      key: `p57-rpc001-rep-${testCase.caseId}-${runId}`,
      applicationName: `p57-${runId}-rpc001-${testCase.caseId}-rep`,
    });
    requireWorkerCompleted(report, `RPC-001 ${testCase.caseId} report`);
    requireEqual(report.exitCode, 0, `RPC-001 ${testCase.caseId} report exit`);
    const settlementId = await fixtures.getSettlementId(ids);

    const cancel = await fixtures.cancelRide({
      ids,
      key: `p57-rpc001-can-${testCase.caseId}-${runId}`,
      applicationName: `p57-${runId}-rpc001-${testCase.caseId}-can`,
    });
    requireWorkerCompleted(cancel, `RPC-001 ${testCase.caseId} cancel`);
    requireEqual(cancel.exitCode, 0, `RPC-001 ${testCase.caseId} cancel exit`);

    const state = await queryJson(
      db,
      `SELECT json_build_object(
        'settlement_status', (SELECT status FROM public.settlements WHERE id = $1::uuid),
        'alloc_state', (SELECT allocation_state FROM public.settlement_allocations WHERE settlement_id = $1::uuid LIMIT 1),
        'note', (SELECT note FROM public.notifications WHERE settlement_id = $1::uuid AND notification_type = 'PAYMENT_REJECTED'),
        'note_char_len', (SELECT char_length(note) FROM public.notifications WHERE settlement_id = $1::uuid AND notification_type = 'PAYMENT_REJECTED'),
        'note_octet_len', (SELECT octet_length(note) FROM public.notifications WHERE settlement_id = $1::uuid AND notification_type = 'PAYMENT_REJECTED')
      )::text`,
      [settlementId],
    );

    requireEqual(state.settlement_status, 'REJECTED', `RPC-001 ${testCase.caseId} settlement voided`);
    requireEqual(state.alloc_state, 'RELEASED', `RPC-001 ${testCase.caseId} allocation released`);
    if (state.note_char_len > 280) {
      throw new Error(`RPC-001 ${testCase.caseId} note exceeded 280 chars: ${state.note_char_len}`);
    }
    requireEqual(state.note_char_len, testCase.expectedNoteLen, `RPC-001 ${testCase.caseId} note char length`);
    if (!state.note.startsWith(prefix) || !state.note.endsWith(suffix)) {
      throw new Error(`RPC-001 ${testCase.caseId} prefix/suffix mismatch`);
    }
    const inner = state.note.slice(prefix.length, state.note.length - suffix.length);
    if (testCase.expectTruncated) {
      if (!inner.endsWith('...')) {
        throw new Error(`RPC-001 ${testCase.caseId} expected ellipsis truncation`);
      }
    } else if (inner !== testCase.description) {
      throw new Error(`RPC-001 ${testCase.caseId} untruncated description mismatch`);
    }

    caseResults.push({
      caseId: testCase.caseId,
      noteCharLen: state.note_char_len,
      noteOctetLen: state.note_octet_len,
      truncated: testCase.expectTruncated,
    });
  }

  return { status: 'PASS', cases: caseResults };
}

export async function runRpc002Boundary({ db, fixtures, runId }) {
  // Part 1: ACTIVE ride refund rejection, legacy PENDING refund confirm rejection + reject recovery,
  // then valid CANCELLED ride refund report & confirmation
  const ids = await fixtures.createBase({
    name: `P57-RPC002-main-${runId}`,
    rideDebtPaise: 10000,
  });

  const rep = await fixtures.reportPayment({
    ids,
    amountPaise: 6000,
    key: `p57-rpc002-rep-${runId}`,
    applicationName: `p57-${runId}-rpc002-rep`,
  });
  requireWorkerCompleted(rep, 'RPC-002 reportPayment');
  requireEqual(rep.exitCode, 0, 'RPC-002 reportPayment exit');
  const settlementId = await fixtures.getSettlementId(ids);

  const conf = await fixtures.confirmPayment({
    ids,
    settlementId,
    key: `p57-rpc002-conf-${runId}`,
    applicationName: `p57-${runId}-rpc002-conf`,
  });
  requireWorkerCompleted(conf, 'RPC-002 confirmPayment');
  requireEqual(conf.exitCode, 0, 'RPC-002 confirmPayment exit');

  // 1a. Attempt rpc_report_refund while ride is still ACTIVE -> P0409 RIDE_NOT_CANCELLED
  const activeRefundAttempt = await fixtures.reportRefund({
    ids,
    settlementId,
    amountPaise: 2000,
    key: `p57-rpc002-active-ref-${runId}`,
    applicationName: `p57-${runId}-rpc002-active-ref`,
  });
  requireWorkerCompleted(activeRefundAttempt, 'RPC-002 active ride refund attempt');
  requireEqual(activeRefundAttempt.exitCode, 1, 'RPC-002 active ride refund exit');
  requireEqual(activeRefundAttempt.sqlState, 'P0409', 'RPC-002 active ride refund SQLSTATE');
  if (!String(activeRefundAttempt.error ?? activeRefundAttempt.stderr).includes('RIDE_NOT_CANCELLED')) {
    throw new Error(`RPC-002 expected RIDE_NOT_CANCELLED, got ${activeRefundAttempt.error}`);
  }

  // 1b. Seed an invalid legacy PENDING refund on the ACTIVE ride; verify rpc_confirm_refund rejects with P0409
  //     and rpc_reject_refund recovers it cleanly by releasing RESERVED refund allocations.
  const legacyRefundId = crypto.randomUUID();
  const seedLegacy = await db.query(
    `WITH ins_refund AS (
       INSERT INTO public.refunds(
         id, group_id, original_settlement_id,
         refunding_member_id, refunding_name_snapshot,
         receiving_member_id, receiving_name_snapshot,
         reported_by_member_id, amount_paise, status, note,
         request_idempotency_key, confirmation_idempotency_key
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid,
         $4::uuid, 'P57 Recipient',
         $5::uuid, 'P57 Payer',
         $4::uuid, 2000, 'PENDING', 'Legacy pre-5.7 pending refund',
         $6, $7
       )
       RETURNING id, group_id, original_settlement_id
     )
     INSERT INTO public.refund_allocations(
       refund_id, settlement_id, group_id, ride_id,
       debtor_member_id, creditor_member_id, amount_paise, allocation_state
     )
     SELECT
       id, original_settlement_id, group_id, $8::uuid,
       $5::uuid, $4::uuid, 2000, 'RESERVED'
     FROM ins_refund`,
    {
      params: [
        legacyRefundId,
        ids.group,
        settlementId,
        ids.recipientMember,
        ids.payerMember,
        `legacy-req:${legacyRefundId}`,
        `legacy-conf:${legacyRefundId}`,
        ids.ride,
      ],
    },
  );
  if (seedLegacy.exitCode !== 0) {
    throw new Error(`RPC-002 failed to seed legacy pending refund: ${seedLegacy.error ?? seedLegacy.stderr}`);
  }

  const confirmLegacyAttempt = await db.worker({
    applicationName: `p57-${runId}-rpc002-conf-legacy`,
    role: 'authenticated',
    userId: ids.payerUser,
    sql: `SELECT public.rpc_confirm_refund($1::uuid, $2);`,
    params: [legacyRefundId, `p57-rpc002-conf-legacy-${runId}`],
  });
  requireWorkerCompleted(confirmLegacyAttempt, 'RPC-002 confirm legacy refund');
  requireEqual(confirmLegacyAttempt.exitCode, 1, 'RPC-002 confirm legacy refund exit');
  requireEqual(confirmLegacyAttempt.sqlState, 'P0409', 'RPC-002 confirm legacy refund SQLSTATE');
  if (!String(confirmLegacyAttempt.error ?? confirmLegacyAttempt.stderr).includes('RIDE_NOT_CANCELLED')) {
    throw new Error(`RPC-002 legacy confirm expected RIDE_NOT_CANCELLED, got ${confirmLegacyAttempt.error}`);
  }

  // Reject legacy refund -> must succeed & release capacity
  const rejectLegacy = await db.worker({
    applicationName: `p57-${runId}-rpc002-rej-legacy`,
    role: 'authenticated',
    userId: ids.payerUser,
    sql: `SELECT public.rpc_reject_refund($1::uuid, 'Reject invalid active-ride refund', $2);`,
    params: [legacyRefundId, `p57-rpc002-rej-legacy-${runId}`],
  });
  requireWorkerCompleted(rejectLegacy, 'RPC-002 reject legacy refund');
  requireEqual(rejectLegacy.exitCode, 0, 'RPC-002 reject legacy refund exit');

  const legacyState = await queryJson(
    db,
    `SELECT json_build_object(
      'refund_status', (SELECT status FROM public.refunds WHERE id = $1::uuid),
      'alloc_state', (SELECT allocation_state FROM public.refund_allocations WHERE refund_id = $1::uuid LIMIT 1)
    )::text`,
    [legacyRefundId],
  );
  requireEqual(legacyState.refund_status, 'REJECTED', 'RPC-002 legacy refund status');
  requireEqual(legacyState.alloc_state, 'RELEASED', 'RPC-002 legacy allocation released');

  // 1c. Cancel the ride -> produces exact RIDE_REVERSAL -> report & confirm valid refund
  const cancel = await fixtures.cancelRide({
    ids,
    key: `p57-rpc002-cancel-${runId}`,
    applicationName: `p57-${runId}-rpc002-cancel`,
  });
  requireWorkerCompleted(cancel, 'RPC-002 cancel ride');
  requireEqual(cancel.exitCode, 0, 'RPC-002 cancel ride exit');

  const validReport = await fixtures.reportRefund({
    ids,
    settlementId,
    amountPaise: 6000,
    key: `p57-rpc002-valid-rep-${runId}`,
    applicationName: `p57-${runId}-rpc002-valid-rep`,
  });
  requireWorkerCompleted(validReport, 'RPC-002 valid reportRefund');
  requireEqual(validReport.exitCode, 0, 'RPC-002 valid reportRefund exit');
  const validRefundId = JSON.parse(lastOutputLine(validReport.stdout)).refund_id;

  const validConfirm = await db.worker({
    applicationName: `p57-${runId}-rpc002-valid-conf`,
    role: 'authenticated',
    userId: ids.payerUser,
    sql: `SELECT public.rpc_confirm_refund($1::uuid, $2);`,
    params: [validRefundId, `p57-rpc002-valid-conf-${runId}`],
  });
  requireWorkerCompleted(validConfirm, 'RPC-002 valid confirmRefund');
  requireEqual(validConfirm.exitCode, 0, 'RPC-002 valid confirmRefund exit');

  const finalLedger = await queryJson(
    db,
    `SELECT COALESCE(json_agg(row_to_json(e) ORDER BY e.created_at, e.id), '[]'::json)::text
     FROM (
       SELECT id::text, created_at, type, from_member_id::text, to_member_id::text, amount_paise::text
       FROM public.ledger_entries
       WHERE group_id = $1::uuid
     ) e`,
    [ids.group],
  );
  requireCount(finalLedger.length, 4, 'RPC-002 final ledger entries');
  const balances = deriveBalances(finalLedger, [ids.payerMember, ids.recipientMember]);
  requireEqual(balances.sum, '0', 'RPC-002 ledger zero-sum');
  requireEqual(balances.balances[ids.payerMember], '0', 'RPC-002 payer net balance settled to zero');
  requireEqual(balances.balances[ids.recipientMember], '0', 'RPC-002 recipient net balance settled to zero');

  // Part 2: CANCELLED ride missing matching RIDE_REVERSAL must reject refund reporting
  const idsNoRev = await fixtures.createBase({
    name: `P57-RPC002-norev-${runId}`,
    rideDebtPaise: 10000,
  });
  const rep2 = await fixtures.reportPayment({
    ids: idsNoRev,
    amountPaise: 5000,
    key: `p57-rpc002-norev-rep-${runId}`,
    applicationName: `p57-${runId}-rpc002-norev-rep`,
  });
  requireEqual(rep2.exitCode, 0, 'RPC-002 no-reversal reportPayment');
  const settlement2 = await fixtures.getSettlementId(idsNoRev);
  const conf2 = await fixtures.confirmPayment({
    ids: idsNoRev,
    settlementId: settlement2,
    key: `p57-rpc002-norev-conf-${runId}`,
    applicationName: `p57-${runId}-rpc002-norev-conf`,
  });
  requireEqual(conf2.exitCode, 0, 'RPC-002 no-reversal confirmPayment');

  // Force ride to CANCELLED without appending RIDE_REVERSAL to verify reversal invariant
  const forceCancel = await db.query(
    `UPDATE public.rides
     SET status = 'CANCELLED', cancelled_at = now(), cancelled_by_member_id = $2::uuid
     WHERE id = $1::uuid`,
    { params: [idsNoRev.ride, idsNoRev.recipientMember] },
  );
  if (forceCancel.exitCode !== 0) {
    throw new Error(`RPC-002 failed to mark ride cancelled without reversal: ${forceCancel.error ?? forceCancel.stderr}`);
  }

  const missingReversalRefund = await fixtures.reportRefund({
    ids: idsNoRev,
    settlementId: settlement2,
    amountPaise: 5000,
    key: `p57-rpc002-norev-ref-${runId}`,
    applicationName: `p57-${runId}-rpc002-norev-ref`,
  });
  requireWorkerCompleted(missingReversalRefund, 'RPC-002 missing reversal refund');
  requireEqual(missingReversalRefund.exitCode, 1, 'RPC-002 missing reversal exit');
  requireEqual(missingReversalRefund.sqlState, 'P0409', 'RPC-002 missing reversal SQLSTATE');
  if (!String(missingReversalRefund.error ?? missingReversalRefund.stderr).includes('CANCELLED_RIDE_MISSING_REVERSAL')) {
    throw new Error(`RPC-002 expected CANCELLED_RIDE_MISSING_REVERSAL, got ${missingReversalRefund.error}`);
  }

  return {
    status: 'PASS',
    checks: [
      'active_ride_refund_rejected_P0409',
      'legacy_pending_refund_confirm_rejected_P0409',
      'legacy_pending_refund_reject_released_allocations',
      'cancelled_ride_with_reversal_refund_confirmed_zero_sum',
      'cancelled_ride_missing_reversal_rejected_P0409',
    ],
  };
}

export async function runRpc003Boundary({ db, fixtures, runId }) {
  const ids = await fixtures.createBase({
    name: `P57-RPC003-${runId}`,
    rideDebtPaise: 10000,
  });

  // Create and confirm a valid settlement so rpc_report_refund validation can also be tested
  const setupPay = await fixtures.reportPayment({
    ids,
    amountPaise: 5000,
    key: `p57-rpc003-setup-rep-${runId}`,
    applicationName: `p57-${runId}-rpc003-setup-rep`,
  });
  requireEqual(setupPay.exitCode, 0, 'RPC-003 setup reportPayment');
  const settlementId = await fixtures.getSettlementId(ids);
  const setupConf = await fixtures.confirmPayment({
    ids,
    settlementId,
    key: `p57-rpc003-setup-conf-${runId}`,
    applicationName: `p57-${runId}-rpc003-setup-conf`,
  });
  requireEqual(setupConf.exitCode, 0, 'RPC-003 setup confirmPayment');

  const validAllocBase = {
    ride_id: ids.ride,
    debtor_member_id: ids.payerMember,
    creditor_member_id: ids.recipientMember,
    amount_paise: 1000,
  };

  const malformedPayloads = [
    { label: 'null_allocations', json: null, expectedMsg: 'ALLOCATIONS_REQUIRED' },
    { label: 'empty_array', json: JSON.stringify([]), expectedMsg: 'ALLOCATIONS_REQUIRED' },
    { label: 'non_array_object', json: JSON.stringify({ ride_id: ids.ride }), expectedMsg: 'ALLOCATIONS_REQUIRED' },
    { label: 'non_array_string', json: JSON.stringify('not-an-array'), expectedMsg: 'ALLOCATIONS_REQUIRED' },
    { label: 'array_with_null_element', json: JSON.stringify([null]), expectedMsg: 'INVALID_ALLOCATION_ENTRY' },
    { label: 'array_with_number_element', json: JSON.stringify([123]), expectedMsg: 'INVALID_ALLOCATION_ENTRY' },
    {
      label: 'missing_ride_id',
      json: JSON.stringify([{ debtor_member_id: ids.payerMember, creditor_member_id: ids.recipientMember, amount_paise: 1000 }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
    {
      label: 'missing_amount_paise',
      json: JSON.stringify([{ ride_id: ids.ride, debtor_member_id: ids.payerMember, creditor_member_id: ids.recipientMember }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
    {
      label: 'wrong_type_ride_id_number',
      json: JSON.stringify([{ ...validAllocBase, ride_id: 12345 }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
    {
      label: 'wrong_type_amount_boolean',
      json: JSON.stringify([{ ...validAllocBase, amount_paise: true }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
    {
      label: 'blank_ride_id',
      json: JSON.stringify([{ ...validAllocBase, ride_id: '   ' }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
    {
      label: 'malformed_uuid_ride_id',
      json: JSON.stringify([{ ...validAllocBase, ride_id: 'not-a-valid-uuid' }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
    {
      label: 'malformed_uuid_debtor',
      json: JSON.stringify([{ ...validAllocBase, debtor_member_id: 'bad-uuid' }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
    {
      label: 'bigint_overflow_string',
      json: JSON.stringify([{ ...validAllocBase, amount_paise: '99999999999999999999999999' }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
    {
      label: 'non_numeric_amount_string',
      json: JSON.stringify([{ ...validAllocBase, amount_paise: 'abc' }]),
      expectedMsg: 'INVALID_ALLOCATION_ENTRY',
    },
  ];

  const rejectedKeys = [];
  for (const tc of malformedPayloads) {
    const payKey = `p57-rpc003-pay-${tc.label}-${runId}`;
    rejectedKeys.push(payKey);
    const payRes = await db.worker({
      applicationName: `p57-${runId}-rpc003-pay-${tc.label}`,
      role: 'authenticated',
      userId: ids.payerUser,
      sql: `SELECT public.rpc_report_payment($1::uuid, $2::uuid, 1000, 'CASH', $3::jsonb, NULL, $4);`,
      params: [ids.group, ids.recipientMember, tc.json, payKey],
    });
    requireWorkerCompleted(payRes, `RPC-003 payment ${tc.label}`);
    requireEqual(payRes.exitCode, 1, `RPC-003 payment ${tc.label} exit`);
    requireEqual(payRes.sqlState, 'P0400', `RPC-003 payment ${tc.label} SQLSTATE`);
    if (!String(payRes.error ?? payRes.stderr).includes(tc.expectedMsg)) {
      throw new Error(`RPC-003 payment ${tc.label} expected ${tc.expectedMsg}, got ${payRes.error}`);
    }

    const refKey = `p57-rpc003-ref-${tc.label}-${runId}`;
    rejectedKeys.push(refKey);
    const refRes = await db.worker({
      applicationName: `p57-${runId}-rpc003-ref-${tc.label}`,
      role: 'authenticated',
      userId: ids.recipientUser,
      sql: `SELECT public.rpc_report_refund($1::uuid, 1000, $2::jsonb, NULL, $3);`,
      params: [settlementId, tc.json, refKey],
    });
    requireWorkerCompleted(refRes, `RPC-003 refund ${tc.label}`);
    requireEqual(refRes.exitCode, 1, `RPC-003 refund ${tc.label} exit`);
    requireEqual(refRes.sqlState, 'P0400', `RPC-003 refund ${tc.label} SQLSTATE`);
    if (!String(refRes.error ?? refRes.stderr).includes(tc.expectedMsg)) {
      throw new Error(`RPC-003 refund ${tc.label} expected ${tc.expectedMsg}, got ${refRes.error}`);
    }
  }

  // Also test NULL payment_method check preserved from Phase 5.3.2
  const nullMethodKey = `p57-rpc003-null-method-${runId}`;
  rejectedKeys.push(nullMethodKey);
  const nullMethodRes = await db.worker({
    applicationName: `p57-${runId}-rpc003-null-method`,
    role: 'authenticated',
    userId: ids.payerUser,
    sql: `SELECT public.rpc_report_payment($1::uuid, $2::uuid, 1000, NULL, $3::jsonb, NULL, $4);`,
    params: [ids.group, ids.recipientMember, JSON.stringify([validAllocBase]), nullMethodKey],
  });
  requireWorkerCompleted(nullMethodRes, 'RPC-003 null payment method');
  requireEqual(nullMethodRes.exitCode, 1, 'RPC-003 null payment method exit');
  requireEqual(nullMethodRes.sqlState, 'P0400', 'RPC-003 null payment method SQLSTATE');

  // Assert zero idempotency_claims were created for any rejected malformed call
  const leakedClaims = await queryJson(
    db,
    `SELECT count(*)::text AS count
     FROM private.idempotency_claims
     WHERE key = ANY($1::text[])`,
    [rejectedKeys],
  );
  requireCount(leakedClaims.count ?? leakedClaims, 0, 'RPC-003 no idempotency claim leaked before validation');

  return {
    status: 'PASS',
    testedPayloadCount: malformedPayloads.length * 2 + 1,
    leakedIdempotencyClaims: 0,
  };
}

export async function runRpc004Boundary({ db, fixtures, runId }) {
  // Case 1: Receiver leaves group via rpc_leave_group -> rpc_report_refund rejected (P0409 RECEIVING_MEMBER_NOT_ACTIVE),
  // then receiver rejoins via invite obtaining a NEW group_members.id -> refund against old membership STILL rejected!
  const idsLeave = await fixtures.createBase({
    name: `P57-RPC004-leave-${runId}`,
    rideDebtPaise: 10000,
  });

  const rep1 = await fixtures.reportPayment({
    ids: idsLeave,
    amountPaise: 6000,
    key: `p57-rpc004-rep1-${runId}`,
    applicationName: `p57-${runId}-rpc004-rep1`,
  });
  requireEqual(rep1.exitCode, 0, 'RPC-004 leave-case reportPayment');
  const settlement1 = await fixtures.getSettlementId(idsLeave);

  const conf1 = await fixtures.confirmPayment({
    ids: idsLeave,
    settlementId: settlement1,
    key: `p57-rpc004-conf1-${runId}`,
    applicationName: `p57-${runId}-rpc004-conf1`,
  });
  requireEqual(conf1.exitCode, 0, 'RPC-004 leave-case confirmPayment');

  const cancel1 = await fixtures.cancelRide({
    ids: idsLeave,
    key: `p57-rpc004-cancel1-${runId}`,
    applicationName: `p57-${runId}-rpc004-cancel1`,
  });
  requireEqual(cancel1.exitCode, 0, 'RPC-004 leave-case cancelRide');

  const leave = await db.worker({
    applicationName: `p57-${runId}-rpc004-leave`,
    role: 'authenticated',
    userId: idsLeave.payerUser,
    sql: `SELECT public.rpc_leave_group($1::uuid, $2);`,
    params: [idsLeave.group, `p57-rpc004-leave-${runId}`],
  });
  requireWorkerCompleted(leave, 'RPC-004 leave group');
  requireEqual(leave.exitCode, 0, 'RPC-004 leave group exit');

  const refundAfterLeave = await fixtures.reportRefund({
    ids: idsLeave,
    settlementId: settlement1,
    amountPaise: 2000,
    key: `p57-rpc004-ref-after-leave-${runId}`,
    applicationName: `p57-${runId}-rpc004-ref-after-leave`,
  });
  requireWorkerCompleted(refundAfterLeave, 'RPC-004 refund after leave');
  requireEqual(refundAfterLeave.exitCode, 1, 'RPC-004 refund after leave exit');
  requireEqual(refundAfterLeave.sqlState, 'P0409', 'RPC-004 refund after leave SQLSTATE');
  if (!String(refundAfterLeave.error ?? refundAfterLeave.stderr).includes('RECEIVING_MEMBER_NOT_ACTIVE')) {
    throw new Error(`RPC-004 expected RECEIVING_MEMBER_NOT_ACTIVE after leave, got ${refundAfterLeave.error}`);
  }

  // Rejoin with invite -> gets a NEW group_members.id for the same user_id
  const createInvite = await db.worker({
    applicationName: `p57-${runId}-rpc004-create-invite`,
    role: 'authenticated',
    userId: idsLeave.recipientUser,
    sql: `SELECT public.rpc_create_group_invite($1::uuid, $2, 24, 5);`,
    params: [idsLeave.group, `p57-rpc004-invite-${runId}`],
  });
  requireWorkerCompleted(createInvite, 'RPC-004 create invite');
  requireEqual(createInvite.exitCode, 0, 'RPC-004 create invite exit');
  const inviteCode = JSON.parse(lastOutputLine(createInvite.stdout)).invite_code;

  const rejoin = await db.worker({
    applicationName: `p57-${runId}-rpc004-rejoin`,
    role: 'authenticated',
    userId: idsLeave.payerUser,
    sql: `SELECT public.rpc_join_group_with_invite($1, NULL, $2);`,
    params: [inviteCode, `p57-rpc004-rejoin-${runId}`],
  });
  requireWorkerCompleted(rejoin, 'RPC-004 rejoin');
  requireEqual(rejoin.exitCode, 0, 'RPC-004 rejoin exit');
  const newMemberId = JSON.parse(lastOutputLine(rejoin.stdout)).member_id;
  if (!newMemberId || newMemberId === idsLeave.payerMember) {
    throw new Error(`RPC-004 rejoin did not create distinct membership ID: old=${idsLeave.payerMember}, new=${newMemberId}`);
  }

  // Refund referencing original settlement (bound to oldMemberId) MUST STILL fail with P0409 RECEIVING_MEMBER_NOT_ACTIVE
  const refundAfterRejoin = await fixtures.reportRefund({
    ids: idsLeave,
    settlementId: settlement1,
    amountPaise: 2000,
    key: `p57-rpc004-ref-after-rejoin-${runId}`,
    applicationName: `p57-${runId}-rpc004-ref-after-rejoin`,
  });
  requireWorkerCompleted(refundAfterRejoin, 'RPC-004 refund after rejoin');
  requireEqual(refundAfterRejoin.exitCode, 1, 'RPC-004 refund after rejoin exit');
  requireEqual(refundAfterRejoin.sqlState, 'P0409', 'RPC-004 refund after rejoin SQLSTATE');
  if (!String(refundAfterRejoin.error ?? refundAfterRejoin.stderr).includes('RECEIVING_MEMBER_NOT_ACTIVE')) {
    throw new Error(`RPC-004 expected RECEIVING_MEMBER_NOT_ACTIVE after rejoin, got ${refundAfterRejoin.error}`);
  }

  // Case 2: Receiver removed by admin via rpc_remove_group_member -> rejected P0409 RECEIVING_MEMBER_NOT_ACTIVE
  const idsRemove = await fixtures.createBase({
    name: `P57-RPC004-remove-${runId}`,
    rideDebtPaise: 10000,
  });
  const rep2 = await fixtures.reportPayment({
    ids: idsRemove,
    amountPaise: 4000,
    key: `p57-rpc004-rep2-${runId}`,
    applicationName: `p57-${runId}-rpc004-rep2`,
  });
  requireEqual(rep2.exitCode, 0, 'RPC-004 remove-case reportPayment');
  const settlement2 = await fixtures.getSettlementId(idsRemove);

  const conf2 = await fixtures.confirmPayment({
    ids: idsRemove,
    settlementId: settlement2,
    key: `p57-rpc004-conf2-${runId}`,
    applicationName: `p57-${runId}-rpc004-conf2`,
  });
  requireEqual(conf2.exitCode, 0, 'RPC-004 remove-case confirmPayment');

  const cancel2 = await fixtures.cancelRide({
    ids: idsRemove,
    key: `p57-rpc004-cancel2-${runId}`,
    applicationName: `p57-${runId}-rpc004-cancel2`,
  });
  requireEqual(cancel2.exitCode, 0, 'RPC-004 remove-case cancelRide');

  const remove = await db.worker({
    applicationName: `p57-${runId}-rpc004-remove`,
    role: 'authenticated',
    userId: idsRemove.recipientUser,
    sql: `SELECT public.rpc_remove_group_member($1::uuid, $2::uuid, $3);`,
    params: [idsRemove.group, idsRemove.payerMember, `p57-rpc004-remove-${runId}`],
  });
  requireWorkerCompleted(remove, 'RPC-004 remove group member');
  requireEqual(remove.exitCode, 0, 'RPC-004 remove group member exit');

  const refundAfterRemove = await fixtures.reportRefund({
    ids: idsRemove,
    settlementId: settlement2,
    amountPaise: 2000,
    key: `p57-rpc004-ref-after-remove-${runId}`,
    applicationName: `p57-${runId}-rpc004-ref-after-remove`,
  });
  requireWorkerCompleted(refundAfterRemove, 'RPC-004 refund after removal');
  requireEqual(refundAfterRemove.exitCode, 1, 'RPC-004 refund after removal exit');
  requireEqual(refundAfterRemove.sqlState, 'P0409', 'RPC-004 refund after removal SQLSTATE');
  if (!String(refundAfterRemove.error ?? refundAfterRemove.stderr).includes('RECEIVING_MEMBER_NOT_ACTIVE')) {
    throw new Error(`RPC-004 expected RECEIVING_MEMBER_NOT_ACTIVE after removal, got ${refundAfterRemove.error}`);
  }

  return {
    status: 'PASS',
    oldMemberId: idsLeave.payerMember,
    rejoinedMemberId: newMemberId,
    checks: [
      'inactive_receiver_after_leave_rejected_P0409',
      'rejoin_creates_distinct_membership_id',
      'refund_after_rejoin_still_rejected_against_old_membership_P0409',
      'inactive_receiver_after_admin_removal_rejected_P0409',
    ],
  };
}
