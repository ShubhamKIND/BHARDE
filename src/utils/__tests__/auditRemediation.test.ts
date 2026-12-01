/**
 * BHARDE Phase 4 — Audit Remediation Regression Tests
 *
 * Covers every P0, P1, and P2 correction with exact assertions on balances,
 * ledger entries, reservations, lifecycle statuses, refund obligations,
 * reconciliation checks, reducer transitions, and UI projections.
 */

import { describe, expect, it } from 'vitest';
import { MOCK_GROUP_MEMBERS, MOCK_GROUPS } from '../../data/mockData';
import {
  SEED_FINANCIAL_STATE_CF,
  SEED_FINANCIAL_STATE_DC,
} from '../../data/seedFinancialState';
import type { FinancialState, RefundRecord, SettlementRecord } from '../../types/finance';
import {
  appFinancialReducer,
  createInitialAppState,
} from '../appReducer';
import {
  applyConfirmRefund,
  applyConfirmSettlement,
  applyCreatePendingRefund,
  applyCreatePendingSettlement,
  applyRideCancellation,
  applyRideOperation,
  createEmptyFinancialState,
} from '../coordinator';
import {
  computeAvailableRideDebts,
  computeGroupBalances,
  confirmRefund,
  confirmSettlement,
  createPendingRefund,
  createPendingSettlement,
  rejectRefund,
  rejectSettlement,
} from '../ledger';
import {
  deriveGroupProjection,
  deriveHomeProjection,
} from '../projections';
import { reconcileGroupFinancials } from '../reconciliation';
import type { CreateRidePayload } from '../ride';
import { computeRideHistory } from '../rideHistory';

const NOW = '2026-11-28T10:00:00.000Z';

function ridePayload(
  totalPaise = 10000,
  description = 'Station to Campus',
): CreateRidePayload {
  const share = totalPaise / 2;
  return {
    groupId: 'college-friends',
    totalPaise,
    paidByMemberId: 'mem-cf-1',
    paidByName: 'Shubham',
    splitType: 'equal',
    shares: [
      { memberId: 'mem-cf-1', memberName: 'Shubham', amountPaise: share },
      { memberId: 'mem-cf-2', memberName: 'Meera', amountPaise: share },
    ],
    dateTimeIso: NOW,
    dateTimeLabel: 'Today, 10:00 AM',
    description,
  };
}

function setupActiveRide(totalPaise = 20000): {
  state: FinancialState;
  rideId: string;
} {
  // Shubham pays 20000, Meera owes 10000
  const res = applyRideOperation(
    ridePayload(totalPaise),
    createEmptyFinancialState('college-friends'),
    MOCK_GROUPS,
    MOCK_GROUP_MEMBERS,
    NOW,
  );
  if (!res.success) throw new Error(res.error);
  return { state: res.value.state, rideId: res.value.ledgerRide.id };
}

// ---------------------------------------------------------------------------
// P0.1 & P0.2: Pending settlement creation, competing reservations, confirmation
// ---------------------------------------------------------------------------

describe('P0: Pending settlement reservations & confirmation', () => {
  it('blocks competing pending settlements from reserving the same debt', () => {
    const { state, rideId } = setupActiveRide(20000); // Meera owes 10000

    const first = createPendingSettlement(
      {
        id: 'set-a',
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 7000,
        allocations: [
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 7000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof first).not.toBe('string');
    if (typeof first === 'string') return;

    // Pending settlement has ZERO effect on balances
    const balances = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      first.state.entries,
    );
    expect(balances.find((b) => b.memberId === 'mem-cf-2')?.netPaise).toBe(-10000);

    // Available debt is reduced to 3000
    const avail = computeAvailableRideDebts(
      'college-friends',
      first.state.rides,
      first.state.settlements,
      first.state.entries,
    );
    expect(avail[0].availablePaise).toBe(3000);
    expect(avail[0].pendingReservedPaise).toBe(7000);

    // Competing settlement for 7000 fails
    const second = createPendingSettlement(
      {
        id: 'set-b',
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 7000,
        allocations: [
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 7000,
          },
        ],
      },
      first.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof second).toBe('string');

    // Rejection releases reservation so 7000 can be reserved again
    const rejectedList = rejectSettlement('set-a', first.state.settlements, NOW);
    expect(typeof rejectedList).not.toBe('string');
    if (typeof rejectedList === 'string') return;
    const afterReject = { ...first.state, settlements: rejectedList };
    const availAfterReject = computeAvailableRideDebts(
      'college-friends',
      afterReject.rides,
      afterReject.settlements,
      afterReject.entries,
    );
    expect(availAfterReject[0].availablePaise).toBe(10000);
  });

  it('rejects settlement allocation mismatch, duplicate-key over-allocation, and invalid group', () => {
    const { state, rideId } = setupActiveRide(20000);

    // Allocation sum mismatch
    const mismatch = createPendingSettlement(
      {
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 5000,
        allocations: [
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 4000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof mismatch).toBe('string');

    // Duplicate keys summing > available debt (6000 + 6000 = 12000 > 10000)
    const dupOver = createPendingSettlement(
      {
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 12000,
        allocations: [
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 6000,
          },
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 6000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof dupOver).toBe('string');

    // Cross-group member
    const wrongGroup = createPendingSettlement(
      {
        groupId: 'daily-commute',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 5000,
        allocations: [
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 5000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof wrongGroup).toBe('string');
  });

  it('revalidates debt at confirmation time and preserves idempotency on duplicate confirmation', () => {
    const { state, rideId } = setupActiveRide(20000); // Meera owes 10000

    const s1 = applyCreatePendingSettlement(
      {
        id: 'set-1',
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 6000,
        allocations: [
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 6000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(s1.success).toBe(true);
    if (!s1.success) return;

    const confirmed1 = applyConfirmSettlement(
      'set-1',
      s1.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(confirmed1.success).toBe(true);
    if (!confirmed1.success) return;

    // Duplicate confirmation is idempotent (no second SETTLEMENT_CONFIRMED entry)
    const duplicate = confirmSettlement(
      'set-1',
      confirmed1.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof duplicate).not.toBe('string');
    if (typeof duplicate === 'string') return;
    expect(
      duplicate.entries.filter((e) => e.type === 'SETTLEMENT_CONFIRMED'),
    ).toHaveLength(1);

    // Tampered pending settlement with > remaining debt fails revalidation at confirm time
    const tamperedPending: SettlementRecord = {
      id: 'set-tampered',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-2',
      payerNameSnapshot: 'Meera',
      recipientMemberId: 'mem-cf-1',
      recipientNameSnapshot: 'Shubham',
      amountPaise: 6000,
      status: 'PENDING',
      allocations: [],
      reservedAllocations: [
        {
          rideId,
          debtorMemberId: 'mem-cf-2',
          creditorMemberId: 'mem-cf-1',
          amountPaise: 6000,
        },
      ],
      createdAtIso: NOW,
      confirmationIdempotencyKey: 'confirm:set-tampered',
    };
    const tamperedState: FinancialState = {
      ...confirmed1.value.state,
      settlements: [tamperedPending, ...confirmed1.value.state.settlements],
    };
    const revalFail = applyConfirmSettlement(
      'set-tampered',
      tamperedState,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(revalFail.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P0.1 & P0.3: Double-refund prevention, pending refund reservations, party/group checks
// ---------------------------------------------------------------------------

describe('P0: Pending refund reservations & double-refund prevention', () => {
  function setupCancelledPaidRide(paidPaise = 10000): {
    state: FinancialState;
    rideId: string;
    settlementId: string;
  } {
    const { state: s0, rideId } = setupActiveRide(20000); // Meera owes 10000
    const createdSet = applyCreatePendingSettlement(
      {
        id: 'set-paid',
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: paidPaise,
        allocations: [
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: paidPaise,
          },
        ],
      },
      s0,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!createdSet.success) throw new Error(createdSet.error);
    const confirmedSet = applyConfirmSettlement(
      'set-paid',
      createdSet.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!confirmedSet.success) throw new Error(confirmedSet.error);
    const cancelled = applyRideCancellation(
      rideId,
      confirmedSet.value.state,
      NOW,
    );
    if (!cancelled.success) throw new Error(cancelled.error);
    return {
      state: cancelled.value.state,
      rideId,
      settlementId: 'set-paid',
    };
  }

  it('prevents two sequential refunds from refunding the same payment twice', () => {
    const { state, rideId, settlementId } = setupCancelledPaidRide(10000);

    // First refund for 10000 succeeds
    const r1 = applyCreatePendingRefund(
      {
        id: 'ref-1',
        groupId: 'college-friends',
        refundingMemberId: 'mem-cf-1',
        receivingMemberId: 'mem-cf-2',
        amountPaise: 10000,
        allocations: [
          {
            settlementId,
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 10000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(r1.success).toBe(true);
    if (!r1.success) return;

    const c1 = applyConfirmRefund('ref-1', r1.value.state, NOW, MOCK_GROUP_MEMBERS);
    expect(c1.success).toBe(true);
    if (!c1.success) return;

    // Balances are now 0 for both Shubham and Meera
    const balances = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      c1.value.state.entries,
    );
    expect(balances.find((b) => b.memberId === 'mem-cf-1')?.netPaise).toBe(0);
    expect(balances.find((b) => b.memberId === 'mem-cf-2')?.netPaise).toBe(0);

    // Duplicate confirmation of ref-1 is idempotent
    const dupC1 = confirmRefund('ref-1', c1.value.state, NOW, MOCK_GROUP_MEMBERS);
    expect(typeof dupC1).not.toBe('string');
    if (typeof dupC1 !== 'string') {
      expect(
        dupC1.entries.filter((e) => e.type === 'SETTLEMENT_REFUNDED'),
      ).toHaveLength(1);
    }

    // Creating a second refund against the already-refunded payment is rejected
    const r2 = createPendingRefund(
      {
        id: 'ref-2',
        groupId: 'college-friends',
        refundingMemberId: 'mem-cf-1',
        receivingMemberId: 'mem-cf-2',
        amountPaise: 1000,
        allocations: [
          {
            settlementId,
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 1000,
          },
        ],
      },
      c1.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof r2).toBe('string');

    // Even if a pre-existing tampered pending refund existed, confirmRefund rejects it!
    const tamperedRefund: RefundRecord = {
      id: 'ref-tampered',
      groupId: 'college-friends',
      refundingMemberId: 'mem-cf-1',
      refundingNameSnapshot: 'Shubham',
      receivingMemberId: 'mem-cf-2',
      receivingNameSnapshot: 'Meera',
      amountPaise: 5000,
      status: 'PENDING',
      allocations: [],
      reservedAllocations: [
        {
          settlementId,
          rideId,
          debtorMemberId: 'mem-cf-2',
          creditorMemberId: 'mem-cf-1',
          amountPaise: 5000,
        },
      ],
      createdAtIso: NOW,
      idempotencyKey: 'refund_confirm:ref-tampered',
    };
    const tamperedState: FinancialState = {
      ...c1.value.state,
      refunds: [tamperedRefund, ...c1.value.state.refunds],
    };
    const confirmTampered = applyConfirmRefund(
      'ref-tampered',
      tamperedState,
      NOW,
      MOCK_GROUP_MEMBERS,
    );
    expect(confirmTampered.success).toBe(false);
  });

  it('blocks competing pending refunds and releases reservation on rejection', () => {
    const { state, rideId, settlementId } = setupCancelledPaidRide(10000);

    const p1 = createPendingRefund(
      {
        id: 'ref-p1',
        groupId: 'college-friends',
        refundingMemberId: 'mem-cf-1',
        receivingMemberId: 'mem-cf-2',
        amountPaise: 6000,
        allocations: [
          {
            settlementId,
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 6000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof p1).not.toBe('string');
    if (typeof p1 === 'string') return;

    // Competing pending refund for 5000 (6000 + 5000 > 10000) is rejected
    const p2 = createPendingRefund(
      {
        id: 'ref-p2',
        groupId: 'college-friends',
        refundingMemberId: 'mem-cf-1',
        receivingMemberId: 'mem-cf-2',
        amountPaise: 5000,
        allocations: [
          {
            settlementId,
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 5000,
          },
        ],
      },
      p1.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof p2).toBe('string');

    // Rejecting ref-p1 releases its 6000 reservation
    const rejected = rejectRefund('ref-p1', p1.state.refunds, NOW);
    expect(typeof rejected).not.toBe('string');
    if (typeof rejected === 'string') return;

    const p2AfterReject = createPendingRefund(
      {
        id: 'ref-p2',
        groupId: 'college-friends',
        refundingMemberId: 'mem-cf-1',
        receivingMemberId: 'mem-cf-2',
        amountPaise: 5000,
        allocations: [
          {
            settlementId,
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 5000,
          },
        ],
      },
      { ...p1.state, refunds: rejected },
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof p2AfterReject).not.toBe('string');
  });

  it('rejects refund party and group mismatches', () => {
    const { state, rideId, settlementId } = setupCancelledPaidRide(10000);

    // Reversed party direction (Meera trying to refund Shubham)
    const wrongParty = createPendingRefund(
      {
        groupId: 'college-friends',
        refundingMemberId: 'mem-cf-2',
        receivingMemberId: 'mem-cf-1',
        amountPaise: 5000,
        allocations: [
          {
            settlementId,
            rideId,
            debtorMemberId: 'mem-cf-1',
            creditorMemberId: 'mem-cf-2',
            amountPaise: 5000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof wrongParty).toBe('string');

    // Wrong group
    const wrongGroup = createPendingRefund(
      {
        groupId: 'daily-commute',
        refundingMemberId: 'mem-cf-1',
        receivingMemberId: 'mem-cf-2',
        amountPaise: 5000,
        allocations: [
          {
            settlementId,
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 5000,
          },
        ],
      },
      state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(typeof wrongGroup).toBe('string');
  });
});

// ---------------------------------------------------------------------------
// P1: Cancellation, refund obligations, Ride History, and Reconciliation
// ---------------------------------------------------------------------------

describe('P1: Cancellation, Ride History, and Reconciliation', () => {
  it('handles cancellation with confirmed partial & full payment without auto-confirming refunds', () => {
    const { state: s0, rideId } = setupActiveRide(20000); // Meera owes 10000
    const created = applyCreatePendingSettlement(
      {
        id: 'set-part',
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 4000,
        allocations: [
          {
            rideId,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 4000,
          },
        ],
      },
      s0,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const confirmed = applyConfirmSettlement(
      'set-part',
      created.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(confirmed.success).toBe(true);
    if (!confirmed.success) return;

    const cancelled = applyRideCancellation(rideId, confirmed.value.state, NOW);
    expect(cancelled.success).toBe(true);
    if (!cancelled.success) return;

    // Refund obligation of 4000 surfaced, NO refund auto-confirmed
    expect(cancelled.value.refundObligations).toHaveLength(1);
    expect(cancelled.value.refundObligations[0].amountPaise).toBe(4000);
    expect(cancelled.value.state.refunds).toHaveLength(0);
    expect(
      cancelled.value.state.entries.filter((e) => e.type === 'SETTLEMENT_REFUNDED'),
    ).toHaveLength(0);

    // Ride history shows 0 remainingDebtPaise and 4000 refundDuePaise
    const histPartial = computeRideHistory(
      'college-friends',
      cancelled.value.state,
    );
    expect(histPartial[0].debts[0].remainingDebtPaise).toBe(0);
    expect(histPartial[0].debts[0].refundDuePaise).toBe(4000);
    expect(histPartial[0].debts[0].confirmedPaidPaise).toBe(4000);

    // Reconcile passes
    const report = reconcileGroupFinancials(
      MOCK_GROUP_MEMBERS,
      cancelled.value.state,
      NOW,
    );
    expect(report.allPassed).toBe(true);
  });

  it('computes Ride History accurately across unpaid, partially refunded, and fully refunded cancellations', () => {
    const { state: s0, rideId } = setupActiveRide(20000); // Meera owes 10000

    // Unpaid cancelled ride -> remainingDebtPaise = 0, refundDuePaise = 0
    const unpaidCancel = applyRideCancellation(rideId, s0, NOW);
    expect(unpaidCancel.success).toBe(true);
    if (!unpaidCancel.success) return;
    const unpaidHist = computeRideHistory('college-friends', unpaidCancel.value.state);
    expect(unpaidHist[0].debts[0].remainingDebtPaise).toBe(0);
    expect(unpaidHist[0].debts[0].refundDuePaise).toBe(0);

    // Paid full -> cancelled -> partially refunded (6000) -> remaining refundDuePaise = 4000
    const { state: s1, rideId: r2Id } = setupActiveRide(20000);
    const setRes = applyCreatePendingSettlement(
      {
        id: 'set-full',
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 10000,
        allocations: [
          {
            rideId: r2Id,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 10000,
          },
        ],
      },
      s1,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!setRes.success) return;
    const confSet = applyConfirmSettlement(
      'set-full',
      setRes.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!confSet.success) return;
    const cancelFull = applyRideCancellation(r2Id, confSet.value.state, NOW);
    if (!cancelFull.success) return;

    const partRef = applyCreatePendingRefund(
      {
        id: 'ref-part',
        groupId: 'college-friends',
        refundingMemberId: 'mem-cf-1',
        receivingMemberId: 'mem-cf-2',
        amountPaise: 6000,
        allocations: [
          {
            settlementId: 'set-full',
            rideId: r2Id,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 6000,
          },
        ],
      },
      cancelFull.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!partRef.success) return;
    const confPartRef = applyConfirmRefund(
      'ref-part',
      partRef.value.state,
      NOW,
      MOCK_GROUP_MEMBERS,
    );
    if (!confPartRef.success) return;

    const histAfterPartRef = computeRideHistory(
      'college-friends',
      confPartRef.value.state,
    );
    expect(histAfterPartRef[0].debts[0].remainingDebtPaise).toBe(0);
    expect(histAfterPartRef[0].debts[0].refundedPaise).toBe(6000);
    expect(histAfterPartRef[0].debts[0].refundDuePaise).toBe(4000);

    // Remaining 4000 refunded -> refundDuePaise = 0
    const remRef = applyCreatePendingRefund(
      {
        id: 'ref-rem',
        groupId: 'college-friends',
        refundingMemberId: 'mem-cf-1',
        receivingMemberId: 'mem-cf-2',
        amountPaise: 4000,
        allocations: [
          {
            settlementId: 'set-full',
            rideId: r2Id,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 4000,
          },
        ],
      },
      confPartRef.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!remRef.success) return;
    const confRemRef = applyConfirmRefund(
      'ref-rem',
      remRef.value.state,
      NOW,
      MOCK_GROUP_MEMBERS,
    );
    if (!confRemRef.success) return;

    const histAfterFullRef = computeRideHistory(
      'college-friends',
      confRemRef.value.state,
    );
    expect(histAfterFullRef[0].debts[0].remainingDebtPaise).toBe(0);
    expect(histAfterFullRef[0].debts[0].refundedPaise).toBe(10000);
    expect(histAfterFullRef[0].debts[0].refundDuePaise).toBe(0);

    // Full reconciliation passes after partial + full refund
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, confRemRef.value.state, NOW)
        .allPassed,
    ).toBe(true);
  });

  it('auto-rejects invalid pending refunds on cancellation', () => {
    const { state, rideId } = setupActiveRide(20000);
    // Inject a pending refund referencing an ACTIVE ride (invalid)
    const invalidPendingRefund: RefundRecord = {
      id: 'ref-invalid',
      groupId: 'college-friends',
      refundingMemberId: 'mem-cf-1',
      refundingNameSnapshot: 'Shubham',
      receivingMemberId: 'mem-cf-2',
      receivingNameSnapshot: 'Meera',
      amountPaise: 2000,
      status: 'PENDING',
      allocations: [],
      reservedAllocations: [
        {
          settlementId: 'set-missing',
          rideId,
          debtorMemberId: 'mem-cf-2',
          creditorMemberId: 'mem-cf-1',
          amountPaise: 2000,
        },
      ],
      createdAtIso: NOW,
      idempotencyKey: 'refund_confirm:ref-invalid',
    };
    const cancelled = applyRideCancellation(
      rideId,
      { ...state, refunds: [invalidPendingRefund] },
      NOW,
    );
    expect(cancelled.success).toBe(true);
    if (!cancelled.success) return;
    expect(cancelled.value.autoRejectedRefundIds).toContain('ref-invalid');
    expect(
      cancelled.value.state.refunds.find((r) => r.id === 'ref-invalid')?.status,
    ).toBe('REJECTED');
  });

  it('reconciles both seed states cleanly and detects invalid group/refund tampering', () => {
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, SEED_FINANCIAL_STATE_CF, NOW)
        .allPassed,
    ).toBe(true);
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, SEED_FINANCIAL_STATE_DC, NOW)
        .allPassed,
    ).toBe(true);

    // Invalid group reference on a settlement
    const badGroupState: FinancialState = {
      ...SEED_FINANCIAL_STATE_CF,
      settlements: SEED_FINANCIAL_STATE_CF.settlements.map((s) => ({
        ...s,
        groupId: 'daily-commute',
      })),
    };
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, badGroupState, NOW).allPassed,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P2: Reducer atomicity & UI projections
// ---------------------------------------------------------------------------

describe('P2: Reducer rapid consecutive operations & ledger-derived UI projections', () => {
  it('handles rapid consecutive ride operations without stale state loss', () => {
    let store = createInitialAppState();
    const initialCfEntries = store.financialStates['college-friends'].entries.length;
    const initialCfRides = store.financialStates['college-friends'].rides.length;

    store = appFinancialReducer(store, {
      type: 'ADD_RIDE',
      payload: ridePayload(10000, 'Ride 1'),
      nowIso: NOW,
    });
    store = appFinancialReducer(store, {
      type: 'ADD_RIDE',
      payload: ridePayload(6000, 'Ride 2'),
      nowIso: NOW,
    });

    const cfState = store.financialStates['college-friends'];
    expect(cfState.rides).toHaveLength(initialCfRides + 2);
    expect(cfState.entries).toHaveLength(initialCfEntries + 2);

    // Seed CF had Shubham +6000, Meera 0, Aarav -3000, Kabir -3000.
    // Ride 1 (+5000 Shubham, -5000 Meera) + Ride 2 (+3000 Shubham, -3000 Meera)
    // => Shubham +14000, Meera -8000
    const home = deriveHomeProjection(
      store.groups,
      store.financialStates,
      MOCK_GROUP_MEMBERS,
    );
    expect(home.totalYouGetPaise).toBe(14000);
    expect(home.totalYouOwePaise).toBe(0);
    expect(home.groupProjections['college-friends'].absNetPaise).toBe(14000);
    expect(home.groupProjections['college-friends'].direction).toBe('receive');

    const groupProj = deriveGroupProjection(
      'college-friends',
      cfState,
      MOCK_GROUP_MEMBERS,
    );
    expect(
      groupProj.memberBalances.find((b) => b.memberId === 'mem-cf-2')?.netPaise,
    ).toBe(-8000);
    expect(groupProj.smartSettlements.length).toBeGreaterThan(0);
    expect(groupProj.rideHistory).toHaveLength(initialCfRides + 2);
  });
});
