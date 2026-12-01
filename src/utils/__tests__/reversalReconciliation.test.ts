/**
 * BHARDE Phase 4 — One-to-One Ride Charge Reversal Reconciliation Tests
 *
 * Covers:
 * - One valid reversal per original charge.
 * - Multiple passengers on a cancelled ride, each correctly reversed.
 * - Missing reversal.
 * - Duplicate reversal with a different idempotency key.
 * - Partial reversal.
 * - Excessive reversal.
 * - Reversal referencing the wrong ride (active or another cancelled ride).
 * - Reversal with incorrect member or amount.
 * - Active ride with a reversal entry.
 */

import { describe, expect, it } from 'vitest';
import { MOCK_GROUP_MEMBERS, MOCK_GROUPS } from '../../data/mockData';
import type { FinancialState } from '../../types/finance';
import {
  applyRideCancellation,
  applyRideOperation,
  createEmptyFinancialState,
} from '../coordinator';
import { reconcileGroupFinancials } from '../reconciliation';
import type { CreateRidePayload } from '../ride';

const NOW = '2026-11-28T12:00:00.000Z';

function multiPassengerPayload(description = 'Station to Campus'): CreateRidePayload {
  return {
    groupId: 'college-friends',
    totalPaise: 12000,
    paidByMemberId: 'mem-cf-1',
    paidByName: 'Shubham',
    splitType: 'equal',
    shares: [
      { memberId: 'mem-cf-1', memberName: 'Shubham', amountPaise: 3000 },
      { memberId: 'mem-cf-2', memberName: 'Meera', amountPaise: 3000 },
      { memberId: 'mem-cf-3', memberName: 'Aarav', amountPaise: 3000 },
      { memberId: 'mem-cf-4', memberName: 'Kabir', amountPaise: 3000 },
    ],
    dateTimeIso: NOW,
    dateTimeLabel: 'Today, 12:00 PM',
    description,
  };
}

function setupCancelledMultiPassengerRide(): {
  state: FinancialState;
  rideId: string;
} {
  const created = applyRideOperation(
    multiPassengerPayload(),
    createEmptyFinancialState('college-friends'),
    MOCK_GROUPS,
    MOCK_GROUP_MEMBERS,
    NOW,
  );
  if (!created.success) throw new Error(created.error);
  const cancelled = applyRideCancellation(
    created.value.ledgerRide.id,
    created.value.state,
    NOW,
  );
  if (!cancelled.success) throw new Error(cancelled.error);
  return { state: cancelled.value.state, rideId: created.value.ledgerRide.id };
}

describe('One-to-one RIDE_REVERSAL reconciliation', () => {
  it('passes when a cancelled ride with multiple passengers has exactly one reversal per original charge', () => {
    const { state } = setupCancelledMultiPassengerRide();
    expect(state.entries.filter((e) => e.type === 'RIDE_CHARGE')).toHaveLength(3);
    expect(state.entries.filter((e) => e.type === 'RIDE_REVERSAL')).toHaveLength(3);

    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, state, NOW);
    expect(report.allPassed).toBe(true);
  });

  it('rejects missing reversal on a cancelled ride', () => {
    const { state } = setupCancelledMultiPassengerRide();
    const reversals = state.entries.filter((e) => e.type === 'RIDE_REVERSAL');
    const nonReversals = state.entries.filter((e) => e.type !== 'RIDE_REVERSAL');

    const tampered: FinancialState = {
      ...state,
      entries: [...nonReversals, ...reversals.slice(0, 2)], // drop 1 reversal
    };
    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, tampered, NOW);
    expect(report.allPassed).toBe(false);
    expect(
      report.checks.find((c) => c.name.includes('exactly one matching RIDE_REVERSAL'))
        ?.passed,
    ).toBe(false);
  });

  it('rejects duplicate reversal even with a different idempotency key', () => {
    const { state } = setupCancelledMultiPassengerRide();
    const firstReversal = state.entries.find((e) => e.type === 'RIDE_REVERSAL')!;
    const dupReversal = {
      ...firstReversal,
      id: 'le-dup-rev',
      idempotencyKey: 'ride_reversal:forged-unique-key',
    };

    const tampered: FinancialState = {
      ...state,
      entries: [...state.entries, dupReversal],
    };
    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, tampered, NOW);
    expect(report.allPassed).toBe(false);
    expect(
      report.checks.find((c) => c.name.includes('exactly one matching RIDE_REVERSAL'))
        ?.passed,
    ).toBe(false);
  });

  it('rejects partial reversal and excessive reversal', () => {
    const { state } = setupCancelledMultiPassengerRide();
    const firstRevIdx = state.entries.findIndex((e) => e.type === 'RIDE_REVERSAL');

    // Partial reversal (1500 instead of 3000)
    const partialState: FinancialState = {
      ...state,
      entries: state.entries.map((e, i) =>
        i === firstRevIdx ? { ...e, amountPaise: 1500 } : e,
      ),
    };
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, partialState, NOW).allPassed,
    ).toBe(false);

    // Excessive reversal (4500 instead of 3000)
    const excessiveState: FinancialState = {
      ...state,
      entries: state.entries.map((e, i) =>
        i === firstRevIdx ? { ...e, amountPaise: 4500 } : e,
      ),
    };
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, excessiveState, NOW).allPassed,
    ).toBe(false);
  });

  it('rejects reversal referencing the wrong ride (active ride or another cancelled ride)', () => {
    // Two rides: r1 cancelled, r2 active
    const r1 = applyRideOperation(
      multiPassengerPayload('Ride 1'),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!r1.success) return;
    const r2 = applyRideOperation(
      multiPassengerPayload('Ride 2'),
      r1.value.state,
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    if (!r2.success) return;
    const cancelled1 = applyRideCancellation(
      r1.value.ledgerRide.id,
      r2.value.state,
      NOW,
    );
    if (!cancelled1.success) return;

    // Point a reversal of r1 to active ride r2
    const revIdx = cancelled1.value.state.entries.findIndex(
      (e) => e.type === 'RIDE_REVERSAL',
    );
    const wrongActiveRide: FinancialState = {
      ...cancelled1.value.state,
      entries: cancelled1.value.state.entries.map((e, i) =>
        i === revIdx ? { ...e, referenceId: r2.value.ledgerRide.id } : e,
      ),
    };
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, wrongActiveRide, NOW).allPassed,
    ).toBe(false);

    // Cancel r2 as well, then move one reversal from r1 to r2
    const cancelled2 = applyRideCancellation(
      r2.value.ledgerRide.id,
      cancelled1.value.state,
      NOW,
    );
    if (!cancelled2.success) return;
    const r1RevIdx = cancelled2.value.state.entries.findIndex(
      (e) =>
        e.type === 'RIDE_REVERSAL' && e.referenceId === r1.value.ledgerRide.id,
    );
    const wrongCancelledRide: FinancialState = {
      ...cancelled2.value.state,
      entries: cancelled2.value.state.entries.map((e, i) =>
        i === r1RevIdx ? { ...e, referenceId: r2.value.ledgerRide.id } : e,
      ),
    };
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, wrongCancelledRide, NOW)
        .allPassed,
    ).toBe(false);
  });

  it('rejects reversal with incorrect member', () => {
    const { state } = setupCancelledMultiPassengerRide();
    const revIdx = state.entries.findIndex((e) => e.type === 'RIDE_REVERSAL');
    const wrongMember: FinancialState = {
      ...state,
      entries: state.entries.map((e, i) =>
        i === revIdx ? { ...e, toMemberId: 'mem-cf-5' } : e, // Priya wasn't a passenger
      ),
    };
    expect(
      reconcileGroupFinancials(MOCK_GROUP_MEMBERS, wrongMember, NOW).allPassed,
    ).toBe(false);
  });
});
