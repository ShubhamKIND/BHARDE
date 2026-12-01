/**
 * BHARDE Phase 4 — Final Remediation Regression Tests
 *
 * Covers:
 * 1. Reconciliation RIDE_CHARGE-to-ride.shares parity.
 * 2. Reconciliation duplicate financial record IDs & multi-line eventId validity.
 * 3. Reducer error visibility, modal retention on failure, and error clearing on retry.
 * 4. Smart Settlement strict input validation.
 */

import { describe, expect, it } from 'vitest';
import { MOCK_GROUP_MEMBERS, MOCK_GROUPS } from '../../data/mockData';
import type { FinancialState, MemberBalance, RefundRecord, SettlementRecord } from '../../types/finance';
import { appFinancialReducer, createInitialAppState } from '../appReducer';
import {
  applyConfirmSettlement,
  applyCreatePendingSettlement,
  applyRideCancellation,
  applyRideOperation,
  createEmptyFinancialState,
} from '../coordinator';
import { reconcileGroupFinancials } from '../reconciliation';
import type { CreateRidePayload } from '../ride';
import { computeSmartSettlements } from '../smartSettlement';

const NOW = '2026-11-28T11:00:00.000Z';

function threePassengerPayload(): CreateRidePayload {
  return {
    groupId: 'college-friends',
    totalPaise: 9000,
    paidByMemberId: 'mem-cf-1',
    paidByName: 'Shubham',
    splitType: 'equal',
    shares: [
      { memberId: 'mem-cf-1', memberName: 'Shubham', amountPaise: 3000 }, // payer self-share
      { memberId: 'mem-cf-2', memberName: 'Meera', amountPaise: 3000 },
      { memberId: 'mem-cf-3', memberName: 'Aarav', amountPaise: 3000 },
    ],
    dateTimeIso: NOW,
    dateTimeLabel: 'Today, 11:00 AM',
    description: 'Metro to Campus',
  };
}

// ---------------------------------------------------------------------------
// 1. Reconciliation: RIDE_CHARGE parity
// ---------------------------------------------------------------------------

describe('Reconciliation RIDE_CHARGE-to-ride.shares parity', () => {
  it('passes when payer self-share has no charge and non-payer shares match 1-to-1 under one eventId', () => {
    const res = applyRideOperation(
      threePassengerPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(res.success).toBe(true);
    if (!res.success) return;

    // 2 RIDE_CHARGE lines sharing the same eventId (ride_post:...)
    expect(res.value.state.entries).toHaveLength(2);
    expect(res.value.state.entries[0].eventId).toBe(res.value.state.entries[1].eventId);
    expect(
      res.value.state.entries.some((e) => e.fromMemberId === 'mem-cf-1'),
    ).toBe(false);

    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, res.value.state, NOW);
    expect(report.allPassed).toBe(true);
  });

  it('passes for a cancelled ride retaining original charges and reversals', () => {
    const res = applyRideOperation(
      threePassengerPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!res.success) return;

    const cancelled = applyRideCancellation(
      res.value.ledgerRide.id,
      res.value.state,
      NOW,
    );
    expect(cancelled.success).toBe(true);
    if (!cancelled.success) return;

    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, cancelled.value.state, NOW);
    expect(report.allPassed).toBe(true);
  });

  it('detects missing RIDE_CHARGE', () => {
    const res = applyRideOperation(
      threePassengerPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!res.success) return;

    const tampered: FinancialState = {
      ...res.value.state,
      entries: res.value.state.entries.slice(0, 1), // drop Aarav's charge
    };
    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, tampered, NOW);
    expect(report.allPassed).toBe(false);
    expect(
      report.checks.find((c) => c.name.includes('matching RIDE_CHARGE'))?.passed,
    ).toBe(false);
  });

  it('detects extra and duplicate RIDE_CHARGE entries', () => {
    const res = applyRideOperation(
      threePassengerPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!res.success) return;

    const extraEntry = {
      ...res.value.state.entries[0],
      id: 'le-extra',
      fromMemberId: 'mem-cf-4',
      fromMemberNameSnapshot: 'Kabir',
      idempotencyKey: 'ride_charge:extra:mem-cf-4',
    };
    const withExtra: FinancialState = {
      ...res.value.state,
      entries: [...res.value.state.entries, extraEntry],
    };
    expect(reconcileGroupFinancials(MOCK_GROUP_MEMBERS, withExtra, NOW).allPassed).toBe(false);

    const dupEntry = {
      ...res.value.state.entries[0],
      id: 'le-dup',
      idempotencyKey: 'ride_charge:dup:mem-cf-2',
    };
    const withDup: FinancialState = {
      ...res.value.state,
      entries: [...res.value.state.entries, dupEntry],
    };
    expect(reconcileGroupFinancials(MOCK_GROUP_MEMBERS, withDup, NOW).allPassed).toBe(false);
  });

  it('detects incorrect charge amount and wrong passenger or payer', () => {
    const res = applyRideOperation(
      threePassengerPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!res.success) return;

    // Incorrect amount (2999 instead of 3000)
    const wrongAmount: FinancialState = {
      ...res.value.state,
      entries: res.value.state.entries.map((e, i) =>
        i === 0 ? { ...e, amountPaise: 2999 } : e,
      ),
    };
    expect(reconcileGroupFinancials(MOCK_GROUP_MEMBERS, wrongAmount, NOW).allPassed).toBe(false);

    // Wrong passenger (mem-cf-4 instead of mem-cf-2)
    const wrongPassenger: FinancialState = {
      ...res.value.state,
      entries: res.value.state.entries.map((e, i) =>
        i === 0 ? { ...e, fromMemberId: 'mem-cf-4' } : e,
      ),
    };
    expect(reconcileGroupFinancials(MOCK_GROUP_MEMBERS, wrongPassenger, NOW).allPassed).toBe(false);

    // Wrong payer (mem-cf-5 instead of mem-cf-1)
    const wrongPayer: FinancialState = {
      ...res.value.state,
      entries: res.value.state.entries.map((e, i) =>
        i === 0 ? { ...e, toMemberId: 'mem-cf-5' } : e,
      ),
    };
    expect(reconcileGroupFinancials(MOCK_GROUP_MEMBERS, wrongPayer, NOW).allPassed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Reconciliation: Record ID uniqueness
// ---------------------------------------------------------------------------

describe('Reconciliation duplicate financial record IDs', () => {
  it('detects duplicate ride IDs, settlement IDs, and refund IDs', () => {
    const res = applyRideOperation(
      threePassengerPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!res.success) return;

    // Duplicate ride ID
    const dupRideState: FinancialState = {
      ...res.value.state,
      rides: [...res.value.state.rides, res.value.state.rides[0]],
    };
    const rideReport = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, dupRideState, NOW);
    expect(rideReport.allPassed).toBe(false);
    expect(rideReport.checks.find((c) => c.name.includes('ride IDs'))?.passed).toBe(false);

    // Duplicate settlement ID
    const setRes = applyCreatePendingSettlement(
      {
        id: 'set-dup',
        groupId: 'college-friends',
        payerMemberId: 'mem-cf-2',
        recipientMemberId: 'mem-cf-1',
        amountPaise: 3000,
        allocations: [
          {
            rideId: res.value.ledgerRide.id,
            debtorMemberId: 'mem-cf-2',
            creditorMemberId: 'mem-cf-1',
            amountPaise: 3000,
          },
        ],
      },
      res.value.state,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!setRes.success) return;
    const dupSetState: FinancialState = {
      ...setRes.value.state,
      settlements: [...setRes.value.state.settlements, setRes.value.settlement],
    };
    const setReport = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, dupSetState, NOW);
    expect(setReport.allPassed).toBe(false);
    expect(setReport.checks.find((c) => c.name.includes('settlement IDs'))?.passed).toBe(false);

    // Duplicate refund ID
    const confSet = applyConfirmSettlement('set-dup', setRes.value.state, MOCK_GROUP_MEMBERS, NOW);
    if (!confSet.success) return;
    const cancelled = applyRideCancellation(res.value.ledgerRide.id, confSet.value.state, NOW);
    if (!cancelled.success) return;
    const refRecord: RefundRecord = {
      id: 'ref-dup',
      groupId: 'college-friends',
      refundingMemberId: 'mem-cf-1',
      refundingNameSnapshot: 'Shubham',
      receivingMemberId: 'mem-cf-2',
      receivingNameSnapshot: 'Meera',
      amountPaise: 3000,
      status: 'PENDING',
      allocations: [],
      reservedAllocations: [
        {
          settlementId: 'set-dup' as SettlementRecord['id'],
          rideId: res.value.ledgerRide.id,
          debtorMemberId: 'mem-cf-2',
          creditorMemberId: 'mem-cf-1',
          amountPaise: 3000,
        },
      ],
      createdAtIso: NOW,
      idempotencyKey: 'refund_confirm:ref-dup',
    };
    const dupRefState: FinancialState = {
      ...cancelled.value.state,
      refunds: [refRecord, refRecord],
    };
    const refReport = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, dupRefState, NOW);
    expect(refReport.allPassed).toBe(false);
    expect(refReport.checks.find((c) => c.name.includes('refund IDs'))?.passed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Reducer error visibility & modal retention
// ---------------------------------------------------------------------------

describe('Reducer ADD_RIDE error visibility and retry clearing', () => {
  it('keeps Add Ride modal open, preserves state, surfaces friendly error, and clears on successful retry', () => {
    let store = appFinancialReducer(createInitialAppState(), {
      type: 'OPEN_ADD_RIDE',
      initialGroupId: 'college-friends',
    });
    expect(store.addRideModal.isOpen).toBe(true);

    const initialRideCount = store.financialStates['college-friends'].rides.length;
    const initialActivityCount = store.activities.length;

    // Invalid ADD_RIDE (shares sum 6000 !== totalPaise 9000)
    const badPayload: CreateRidePayload = {
      ...threePassengerPayload(),
      totalPaise: 9000,
      shares: [
        { memberId: 'mem-cf-1', memberName: 'Shubham', amountPaise: 3000 },
        { memberId: 'mem-cf-2', memberName: 'Meera', amountPaise: 3000 },
      ],
    };

    store = appFinancialReducer(store, {
      type: 'ADD_RIDE',
      payload: badPayload,
      nowIso: NOW,
    });

    // Modal stays open, error is visible & user-friendly, no ride/activity added
    expect(store.addRideModal.isOpen).toBe(true);
    expect(store.lastError).toBeTruthy();
    expect(store.lastError).not.toContain('Error:');
    expect(store.financialStates['college-friends'].rides).toHaveLength(initialRideCount);
    expect(store.activities).toHaveLength(initialActivityCount);

    // Successful retry clears error, closes modal, adds ride, navigates to rides tab
    store = appFinancialReducer(store, {
      type: 'ADD_RIDE',
      payload: threePassengerPayload(),
      nowIso: NOW,
    });

    expect(store.addRideModal.isOpen).toBe(false);
    expect(store.lastError).toBeNull();
    expect(store.financialStates['college-friends'].rides).toHaveLength(initialRideCount + 1);
    expect(store.activities).toHaveLength(initialActivityCount + 1);
    expect(store.selectedGroupId).toBe('college-friends');
    expect(store.groupSection).toBe('rides');
  });
});

// ---------------------------------------------------------------------------
// 4. Smart Settlement input validation
// ---------------------------------------------------------------------------

describe('Smart Settlement input validation', () => {
  it('rejects NaN, Infinity, decimal paise, unsafe integers, invalid IDs, and duplicate member IDs', () => {
    expect(() =>
      computeSmartSettlements([
        { memberId: 'a', displayName: 'A', netPaise: Number.NaN },
      ]),
    ).toThrow();

    expect(() =>
      computeSmartSettlements([
        { memberId: 'a', displayName: 'A', netPaise: Number.POSITIVE_INFINITY },
      ]),
    ).toThrow();

    expect(() =>
      computeSmartSettlements([
        { memberId: 'a', displayName: 'A', netPaise: 12.5 },
        { memberId: 'b', displayName: 'B', netPaise: -12.5 },
      ]),
    ).toThrow();

    expect(() =>
      computeSmartSettlements([
        { memberId: 'a', displayName: 'A', netPaise: Number.MAX_SAFE_INTEGER + 1 },
      ]),
    ).toThrow();

    expect(() =>
      computeSmartSettlements([
        { memberId: '  ', displayName: 'Blank', netPaise: 100 },
      ]),
    ).toThrow();

    expect(() =>
      computeSmartSettlements([
        { memberId: 'a', displayName: 'Alice 1', netPaise: 1000 },
        { memberId: 'a', displayName: 'Alice 2', netPaise: -1000 },
      ]),
    ).toThrow();
  });

  it('handles duplicate display names with distinct valid member IDs deterministically', () => {
    const balances: MemberBalance[] = [
      { memberId: 'mem-1', displayName: 'Rahul', netPaise: 5000 },
      { memberId: 'mem-2', displayName: 'Rahul', netPaise: -3000 },
      { memberId: 'mem-3', displayName: 'Priya', netPaise: -2000 },
    ];
    const result = computeSmartSettlements(balances);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      fromMemberId: 'mem-2',
      fromDisplayName: 'Rahul',
      toMemberId: 'mem-1',
      toDisplayName: 'Rahul',
      amountPaise: 3000,
    });
    expect(result[1]).toEqual({
      fromMemberId: 'mem-3',
      fromDisplayName: 'Priya',
      toMemberId: 'mem-1',
      toDisplayName: 'Rahul',
      amountPaise: 2000,
    });
  });
});
