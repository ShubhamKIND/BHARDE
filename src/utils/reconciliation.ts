/**
 * BHARDE Phase 4 — Reconciliation Engine
 *
 * Validates all financial relationships in a group's FinancialState.
 * This is a READ-ONLY audit function. It never mutates state.
 */

import type { GroupMember } from '../data/mockData';
import type {
  FinancialState,
  ReconciliationCheck,
  ReconciliationReport,
} from '../types/finance';
import { computeGroupBalances } from './ledger';

function check(
  name: string,
  condition: boolean,
  detail?: string,
): ReconciliationCheck {
  return Object.freeze({ name, passed: condition, detail });
}

export function reconcileGroupFinancials(
  members: ReadonlyArray<GroupMember>,
  state: FinancialState,
  nowIso: string = new Date().toISOString(),
): ReconciliationReport {
  const { groupId, rides, settlements, refunds, entries } = state;
  const checks: ReconciliationCheck[] = [];

  const memberIds = new Set(
    members.filter((m) => m.groupId === groupId).map((m) => m.id),
  );

  // -------------------------------------------------------------------------
  // 1. Group isolation across all collections and member references
  // -------------------------------------------------------------------------
  const allRecordsMatchGroup =
    rides.every((r) => r.groupId === groupId) &&
    settlements.every((s) => s.groupId === groupId) &&
    refunds.every((r) => r.groupId === groupId) &&
    entries.every((e) => e.groupId === groupId);
  checks.push(
    check(
      'All rides, settlements, refunds, and entries belong to the state groupId',
      allRecordsMatchGroup,
    ),
  );

  const allReferencedMembersInGroup =
    rides.every(
      (r) =>
        memberIds.has(r.paidByMemberId) &&
        r.shares.every((s) => memberIds.has(s.memberId)),
    ) &&
    settlements.every(
      (s) =>
        memberIds.has(s.payerMemberId) && memberIds.has(s.recipientMemberId),
    ) &&
    refunds.every(
      (r) =>
        memberIds.has(r.refundingMemberId) &&
        memberIds.has(r.receivingMemberId),
    ) &&
    entries.every(
      (e) => memberIds.has(e.fromMemberId) && memberIds.has(e.toMemberId),
    );
  checks.push(
    check(
      'All referenced members belong to the group',
      allReferencedMembersInGroup,
    ),
  );

  // -------------------------------------------------------------------------
  // 2. Integer-paise invariants (no floating-point, positive safe integers)
  // -------------------------------------------------------------------------
  const allAmountsValid =
    entries.every(
      (e) => Number.isSafeInteger(e.amountPaise) && e.amountPaise > 0,
    ) &&
    rides.every(
      (r) =>
        Number.isSafeInteger(r.totalPaise) &&
        r.totalPaise > 0 &&
        r.shares.every(
          (s) => Number.isSafeInteger(s.amountPaise) && s.amountPaise > 0,
        ),
    ) &&
    settlements.every(
      (s) =>
        Number.isSafeInteger(s.amountPaise) &&
        s.amountPaise > 0 &&
        [...s.allocations, ...s.reservedAllocations].every(
          (a) => Number.isSafeInteger(a.amountPaise) && a.amountPaise > 0,
        ),
    ) &&
    refunds.every(
      (r) =>
        Number.isSafeInteger(r.amountPaise) &&
        r.amountPaise > 0 &&
        [...r.allocations, ...r.reservedAllocations].every(
          (a) => Number.isSafeInteger(a.amountPaise) && a.amountPaise > 0,
        ),
    );
  checks.push(
    check(
      'All monetary amounts across entries, rides, settlements, and refunds are positive safe integers',
      allAmountsValid,
    ),
  );

  // -------------------------------------------------------------------------
  // 3. Unique ledger entry IDs and idempotency keys
  // -------------------------------------------------------------------------
  const keys = entries.map((e) => e.idempotencyKey);
  checks.push(
    check(
      'All ledger entry idempotency keys are unique',
      keys.length === new Set(keys).size,
    ),
  );

  const entryIds = entries.map((e) => e.id);
  checks.push(
    check(
      'All ledger entry IDs are unique',
      entryIds.length === new Set(entryIds).size,
    ),
  );

  const rideIdList = rides.map((r) => r.id);
  checks.push(
    check(
      'All ride IDs are unique',
      rideIdList.length === new Set(rideIdList).size,
    ),
  );

  const settlementIdList = settlements.map((s) => s.id);
  checks.push(
    check(
      'All settlement IDs are unique',
      settlementIdList.length === new Set(settlementIdList).size,
    ),
  );

  const refundIdList = refunds.map((r) => r.id);
  checks.push(
    check(
      'All refund IDs are unique',
      refundIdList.length === new Set(refundIdList).size,
    ),
  );

  // -------------------------------------------------------------------------
  // 4. Zero-sum group balance invariant
  // -------------------------------------------------------------------------
  const balances = computeGroupBalances(groupId, members, entries);
  const netTotal = balances.reduce((sum, b) => sum + b.netPaise, 0);
  checks.push(
    check(
      'Group net balance sums to zero (zero-sum invariant)',
      netTotal === 0,
      netTotal !== 0 ? `Net imbalance: ${netTotal} paise` : undefined,
    ),
  );

  // -------------------------------------------------------------------------
  // 5. Ride & reversal integrity
  // -------------------------------------------------------------------------
  const rideMap = new Map(rides.map((r) => [r.id, r]));
  const cancelledRideIds = new Set(
    rides.filter((r) => r.status === 'CANCELLED').map((r) => r.id),
  );

  let rideShareSumsMatch = true;
  let rideShareSumDetail: string | undefined;
  for (const ride of rides) {
    if (ride.shares.length === 0) continue;
    const shareSum = ride.shares.reduce((s, sh) => s + sh.amountPaise, 0);
    if (shareSum !== ride.totalPaise) {
      rideShareSumsMatch = false;
      rideShareSumDetail = `Ride ${ride.id}: shares sum ${shareSum} !== total ${ride.totalPaise}`;
      break;
    }
  }
  checks.push(
    check('Ride share sums equal ride totals', rideShareSumsMatch, rideShareSumDetail),
  );

  const chargeEntries = entries.filter((e) => e.type === 'RIDE_CHARGE');
  const reversalEntries = entries.filter((e) => e.type === 'RIDE_REVERSAL');

  checks.push(
    check(
      'All RIDE_CHARGE entries reference known rides',
      chargeEntries.every((e) => rideMap.has(e.referenceId)),
    ),
  );

  // Exact per-passenger parity between ride.shares and RIDE_CHARGE entries
  let rideChargesMatchShares = true;
  let rideChargeParityDetail: string | undefined;
  for (const ride of rides) {
    const rideCharges = chargeEntries.filter((e) => e.referenceId === ride.id);
    const expectedShares = ride.shares.filter(
      (s) => s.memberId !== ride.paidByMemberId,
    );

    // No self-debt charges allowed
    const hasSelfCharge = rideCharges.some(
      (c) => c.fromMemberId === c.toMemberId || c.fromMemberId === ride.paidByMemberId,
    );
    if (hasSelfCharge) {
      rideChargesMatchShares = false;
      rideChargeParityDetail = `Ride ${ride.id} has a self-debt RIDE_CHARGE entry`;
      break;
    }

    if (rideCharges.length !== expectedShares.length) {
      rideChargesMatchShares = false;
      rideChargeParityDetail = `Ride ${ride.id}: expected ${expectedShares.length} RIDE_CHARGE entries, found ${rideCharges.length}`;
      break;
    }

    for (const share of expectedShares) {
      const matching = rideCharges.filter(
        (c) =>
          c.groupId === ride.groupId &&
          c.fromMemberId === share.memberId &&
          c.toMemberId === ride.paidByMemberId &&
          c.amountPaise === share.amountPaise,
      );
      if (matching.length !== 1) {
        rideChargesMatchShares = false;
        rideChargeParityDetail = `Ride ${ride.id}: share for ${share.memberId} (${share.amountPaise} paise) matched ${matching.length} RIDE_CHARGE entries`;
        break;
      }
    }
    if (!rideChargesMatchShares) break;
  }
  checks.push(
    check(
      'Every non-payer ride share has exactly one matching RIDE_CHARGE entry',
      rideChargesMatchShares,
      rideChargeParityDetail,
    ),
  );
  checks.push(
    check(
      'All RIDE_REVERSAL entries reference cancelled rides',
      reversalEntries.every((e) => cancelledRideIds.has(e.referenceId)),
    ),
  );

  let reversalsMatchCharges = true;
  for (const rev of reversalEntries) {
    const match = chargeEntries.find(
      (c) =>
        c.referenceId === rev.referenceId &&
        c.groupId === rev.groupId &&
        c.toMemberId === rev.fromMemberId &&
        c.fromMemberId === rev.toMemberId &&
        c.amountPaise === rev.amountPaise,
    );
    if (!match) {
      reversalsMatchCharges = false;
      break;
    }
  }
  checks.push(
    check(
      'All RIDE_REVERSAL entries match their RIDE_CHARGE counterparts',
      reversalsMatchCharges,
    ),
  );

  // Enforce strict 1-to-1 reversal parity per cancelled ride & per original charge
  let cancelledChargesHaveReversals = true;
  let reversalParityDetail: string | undefined;
  for (const ride of rides) {
    if (ride.status !== 'CANCELLED') continue;
    const rideCharges = chargeEntries.filter((e) => e.referenceId === ride.id);
    const rideReversals = reversalEntries.filter((e) => e.referenceId === ride.id);

    if (rideReversals.length !== rideCharges.length) {
      cancelledChargesHaveReversals = false;
      reversalParityDetail = `Cancelled ride ${ride.id}: expected ${rideCharges.length} RIDE_REVERSAL entries, found ${rideReversals.length}`;
      break;
    }

    for (const c of rideCharges) {
      const matching = rideReversals.filter(
        (rev) =>
          rev.groupId === c.groupId &&
          rev.fromMemberId === c.toMemberId &&
          rev.toMemberId === c.fromMemberId &&
          rev.amountPaise === c.amountPaise,
      );
      if (matching.length !== 1) {
        cancelledChargesHaveReversals = false;
        reversalParityDetail = `Cancelled ride ${ride.id}: charge for ${c.fromMemberId} (${c.amountPaise} paise) matched ${matching.length} RIDE_REVERSAL entries`;
        break;
      }
    }
    if (!cancelledChargesHaveReversals) break;
  }
  checks.push(
    check(
      'All RIDE_CHARGE entries for cancelled rides have exactly one matching RIDE_REVERSAL entry',
      cancelledChargesHaveReversals,
      reversalParityDetail,
    ),
  );

  // -------------------------------------------------------------------------
  // 6. Settlement integrity & ledger matching
  // -------------------------------------------------------------------------
  const settlementMap = new Map(settlements.map((s) => [s.id, s]));
  const settlementConfirmedEntries = entries.filter(
    (e) => e.type === 'SETTLEMENT_CONFIRMED',
  );

  const allConfirmedEntriesValid = settlementConfirmedEntries.every((e) => {
    const s = settlementMap.get(e.referenceId);
    return (
      s !== undefined &&
      s.status === 'CONFIRMED' &&
      s.groupId === e.groupId &&
      s.payerMemberId === e.fromMemberId &&
      s.recipientMemberId === e.toMemberId &&
      s.amountPaise === e.amountPaise
    );
  });
  checks.push(
    check(
      'All SETTLEMENT_CONFIRMED entries match confirmed settlements (group, parties, amount)',
      allConfirmedEntriesValid,
    ),
  );

  const eachConfirmedSettlementHasOneEntry = settlements
    .filter((s) => s.status === 'CONFIRMED')
    .every(
      (s) =>
        settlementConfirmedEntries.filter((e) => e.referenceId === s.id)
          .length === 1,
    );
  checks.push(
    check(
      'Each confirmed settlement has exactly one SETTLEMENT_CONFIRMED ledger entry',
      eachConfirmedSettlementHasOneEntry,
    ),
  );

  const settlementStatusShapesValid = settlements.every((s) => {
    if (s.payerMemberId === s.recipientMemberId) return false;
    if (s.status === 'CONFIRMED') {
      const sum = s.allocations.reduce((acc, a) => acc + a.amountPaise, 0);
      return (
        s.allocations.length > 0 &&
        s.reservedAllocations.length === 0 &&
        sum === s.amountPaise
      );
    }
    if (s.status === 'PENDING') {
      const sum = s.reservedAllocations.reduce(
        (acc, a) => acc + a.amountPaise,
        0,
      );
      return (
        s.allocations.length === 0 &&
        s.reservedAllocations.length > 0 &&
        sum === s.amountPaise
      );
    }
    // REJECTED
    return s.allocations.length === 0 && s.reservedAllocations.length === 0;
  });
  checks.push(
    check(
      'Settlement allocation/reservation arrays and totals match status',
      settlementStatusShapesValid,
    ),
  );

  // Build original debt map across ALL rides (active & cancelled) for historical validation
  const allRideDebtMap: Record<string, number> = {};
  const activeRideDebtMap: Record<string, number> = {};
  for (const ride of rides) {
    for (const share of ride.shares) {
      if (share.memberId === ride.paidByMemberId) continue;
      const key = `${ride.id}:${share.memberId}:${ride.paidByMemberId}`;
      allRideDebtMap[key] = share.amountPaise;
      if (ride.status === 'ACTIVE') {
        activeRideDebtMap[key] = share.amountPaise;
      }
    }
  }

  // Validate every allocation key in CONFIRMED and PENDING settlements (no silent skips)
  let settlementAllocationsValid = true;
  let settlementAllocDetail: string | undefined;
  const confirmedPaidMap: Record<string, number> = {};
  const reservedPaidMap: Record<string, number> = {};

  for (const s of settlements) {
    if (s.status === 'CONFIRMED') {
      for (const a of s.allocations) {
        const key = `${a.rideId}:${a.debtorMemberId}:${a.creditorMemberId}`;
        if (
          a.debtorMemberId !== s.payerMemberId ||
          a.creditorMemberId !== s.recipientMemberId ||
          !(key in allRideDebtMap)
        ) {
          settlementAllocationsValid = false;
          settlementAllocDetail = `Confirmed settlement ${s.id} has invalid/unknown allocation ${key}`;
          break;
        }
        confirmedPaidMap[key] = (confirmedPaidMap[key] ?? 0) + a.amountPaise;
      }
    } else if (s.status === 'PENDING') {
      for (const a of s.reservedAllocations) {
        const key = `${a.rideId}:${a.debtorMemberId}:${a.creditorMemberId}`;
        if (
          a.debtorMemberId !== s.payerMemberId ||
          a.creditorMemberId !== s.recipientMemberId ||
          !(key in activeRideDebtMap)
        ) {
          settlementAllocationsValid = false;
          settlementAllocDetail = `Pending settlement ${s.id} has invalid/cancelled/unknown allocation ${key}`;
          break;
        }
        reservedPaidMap[key] = (reservedPaidMap[key] ?? 0) + a.amountPaise;
      }
    }
    if (!settlementAllocationsValid) break;
  }
  checks.push(
    check(
      'All settlement allocations reference valid same-group ride debts and matching parties',
      settlementAllocationsValid,
      settlementAllocDetail,
    ),
  );

  let noOverAllocation = true;
  let overAllocationDetail: string | undefined;
  for (const [key, original] of Object.entries(allRideDebtMap)) {
    const confirmed = confirmedPaidMap[key] ?? 0;
    const reserved = reservedPaidMap[key] ?? 0;
    if (confirmed + reserved > original) {
      noOverAllocation = false;
      overAllocationDetail = `Debt ${key}: original=${original}, confirmed=${confirmed}, reserved=${reserved}`;
      break;
    }
  }
  checks.push(
    check(
      'Confirmed plus pending settlement allocations never exceed ride debt',
      noOverAllocation,
      overAllocationDetail,
    ),
  );

  // -------------------------------------------------------------------------
  // 7. Refund integrity & ledger matching
  // -------------------------------------------------------------------------
  const refundMap = new Map(refunds.map((r) => [r.id, r]));
  const refundConfirmedEntries = entries.filter(
    (e) => e.type === 'SETTLEMENT_REFUNDED',
  );

  const allRefundEntriesValid = refundConfirmedEntries.every((e) => {
    const r = refundMap.get(e.referenceId);
    return (
      r !== undefined &&
      r.status === 'CONFIRMED' &&
      r.groupId === e.groupId &&
      r.refundingMemberId === e.fromMemberId &&
      r.receivingMemberId === e.toMemberId &&
      r.amountPaise === e.amountPaise
    );
  });
  checks.push(
    check(
      'All SETTLEMENT_REFUNDED entries match confirmed refunds (group, parties, amount)',
      allRefundEntriesValid,
    ),
  );

  const eachConfirmedRefundHasOneEntry = refunds
    .filter((r) => r.status === 'CONFIRMED')
    .every(
      (r) =>
        refundConfirmedEntries.filter((e) => e.referenceId === r.id).length ===
        1,
    );
  checks.push(
    check(
      'Each confirmed refund has exactly one SETTLEMENT_REFUNDED ledger entry',
      eachConfirmedRefundHasOneEntry,
    ),
  );

  const refundStatusShapesValid = refunds.every((r) => {
    if (r.refundingMemberId === r.receivingMemberId) return false;
    if (r.status === 'CONFIRMED') {
      const sum = r.allocations.reduce((acc, a) => acc + a.amountPaise, 0);
      return (
        r.allocations.length > 0 &&
        r.reservedAllocations.length === 0 &&
        sum === r.amountPaise
      );
    }
    if (r.status === 'PENDING') {
      const sum = r.reservedAllocations.reduce(
        (acc, a) => acc + a.amountPaise,
        0,
      );
      return (
        r.allocations.length === 0 &&
        r.reservedAllocations.length > 0 &&
        sum === r.amountPaise
      );
    }
    return r.allocations.length === 0 && r.reservedAllocations.length === 0;
  });
  checks.push(
    check(
      'Refund allocation/reservation arrays and totals match status',
      refundStatusShapesValid,
    ),
  );

  // Build confirmed settled amounts per (settlementId, rideId, debtor, creditor)
  const settledPerAllocationMap: Record<string, number> = {};
  for (const s of settlements) {
    if (s.status !== 'CONFIRMED') continue;
    for (const a of s.allocations) {
      const key = `${s.id}:${a.rideId}:${a.debtorMemberId}:${a.creditorMemberId}`;
      settledPerAllocationMap[key] =
        (settledPerAllocationMap[key] ?? 0) + a.amountPaise;
    }
  }

  let refundAllocationsValid = true;
  let refundAllocDetail: string | undefined;
  const confirmedRefundMap: Record<string, number> = {};
  const pendingRefundMap: Record<string, number> = {};

  for (const r of refunds) {
    const targetAllocs =
      r.status === 'CONFIRMED'
        ? r.allocations
        : r.status === 'PENDING'
          ? r.reservedAllocations
          : [];
    for (const a of targetAllocs) {
      const s = settlementMap.get(a.settlementId);
      const ride = rideMap.get(a.rideId);
      const key = `${a.settlementId}:${a.rideId}:${a.debtorMemberId}:${a.creditorMemberId}`;
      if (
        !s ||
        s.status !== 'CONFIRMED' ||
        !ride ||
        ride.status !== 'CANCELLED' ||
        r.refundingMemberId !== s.recipientMemberId ||
        r.receivingMemberId !== s.payerMemberId ||
        a.debtorMemberId !== s.payerMemberId ||
        a.creditorMemberId !== s.recipientMemberId ||
        !(key in settledPerAllocationMap)
      ) {
        refundAllocationsValid = false;
        refundAllocDetail = `Refund ${r.id} has invalid allocation ${key}`;
        break;
      }
      if (r.status === 'CONFIRMED') {
        confirmedRefundMap[key] = (confirmedRefundMap[key] ?? 0) + a.amountPaise;
      } else if (r.status === 'PENDING') {
        pendingRefundMap[key] = (pendingRefundMap[key] ?? 0) + a.amountPaise;
      }
    }
    if (!refundAllocationsValid) break;
  }
  checks.push(
    check(
      'All refund allocations reference confirmed settlements, cancelled rides, and matching parties',
      refundAllocationsValid,
      refundAllocDetail,
    ),
  );

  let refundsWithinSettledBounds = true;
  let refundBoundDetail: string | undefined;
  for (const [key, settled] of Object.entries(settledPerAllocationMap)) {
    const confirmedRef = confirmedRefundMap[key] ?? 0;
    const pendingRef = pendingRefundMap[key] ?? 0;
    if (confirmedRef + pendingRef > settled) {
      refundsWithinSettledBounds = false;
      refundBoundDetail = `Refund key ${key}: settled=${settled}, confirmedRefund=${confirmedRef}, pendingRefund=${pendingRef}`;
      break;
    }
  }
  checks.push(
    check(
      'Confirmed plus pending refund allocations never exceed confirmed settled amounts',
      refundsWithinSettledBounds,
      refundBoundDetail,
    ),
  );

  const allPassed = checks.every((c) => c.passed);

  return Object.freeze<ReconciliationReport>({
    groupId,
    allPassed,
    checks,
    checkedAtIso: nowIso,
  });
}
