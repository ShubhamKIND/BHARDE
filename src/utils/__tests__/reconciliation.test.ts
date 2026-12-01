/**
 * BHARDE Phase 4 — Reconciliation Tests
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

const NOW = '2026-11-27T10:00:00.000Z';

function validPayload(): CreateRidePayload {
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
    dateTimeLabel: 'Today, 10:00 AM',
    description: 'Station to Campus Gate',
  };
}

describe('reconcileGroupFinancials', () => {
  it('passes all checks on empty state', () => {
    const state = createEmptyFinancialState('college-friends');
    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, state, NOW);
    expect(report.allPassed).toBe(true);
    expect(report.checks.every((c) => c.passed)).toBe(true);
  });

  it('passes all checks after adding a valid ride', () => {
    const created = applyRideOperation(
      validPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, created.value.state, NOW);
    expect(report.allPassed).toBe(true);
  });

  it('passes all checks after cancellation', () => {
    const created = applyRideOperation(
      validPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const rideId = created.value.ledgerRide.id;
    const cancelled = applyRideCancellation(rideId, created.value.state, NOW);
    expect(cancelled.success).toBe(true);
    if (!cancelled.success) return;

    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, cancelled.value.state, NOW);
    expect(report.allPassed).toBe(true);
  });

  it('detects duplicate idempotency keys', () => {
    const state = createEmptyFinancialState('college-friends');
    const created = applyRideOperation(validPayload(), state, MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(created.success).toBe(true);
    if (!created.success) return;

    // Inject a duplicate entry manually
    const dupEntry = { ...created.value.state.entries[0] };
    const tampered: FinancialState = {
      ...created.value.state,
      entries: [...created.value.state.entries, dupEntry],
    };

    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, tampered, NOW);
    const dupeCheck = report.checks.find((c) => c.name.includes('idempotency keys'));
    expect(dupeCheck?.passed).toBe(false);
    // allPassed should be false
    expect(report.allPassed).toBe(false);
  });

  it('detects non-zero-sum balance violation', () => {
    // Double-entry bookkeeping means any single RIDE_CHARGE corruption keeps net-sum = 0
    // (from loses X, to gains X — symmetric). To break zero-sum we inject an orphan
    // entry where toMemberId is NOT a known group member so only the debit side counts.
    const created = applyRideOperation(
      validPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const orphanEntry = {
      id: 'le-orphan',
      eventId: 'ride_post:ride-orphan',
      groupId: 'college-friends',
      type: 'RIDE_CHARGE' as const,
      fromMemberId: 'mem-cf-2',          // valid CF member — debit counted
      fromMemberNameSnapshot: 'Meera',
      toMemberId: 'mem-NONEXISTENT',     // not a CF member — credit NOT counted
      toMemberNameSnapshot: 'Ghost',
      amountPaise: 100,
      referenceId: 'ride-orphan',
      idempotencyKey: 'ride_charge:ride-orphan:mem-cf-2',
      createdAtIso: NOW,
    };

    const tampered: FinancialState = {
      ...created.value.state,
      entries: [...created.value.state.entries, orphanEntry],
    };
    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, tampered, NOW);
    const zeroSumCheck = report.checks.find((c) => c.name.includes('zero-sum'));
    expect(zeroSumCheck?.passed).toBe(false);
    expect(report.allPassed).toBe(false);
  });

  it('reports groupId correctly', () => {
    const state = createEmptyFinancialState('college-friends');
    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, state, NOW);
    expect(report.groupId).toBe('college-friends');
  });

  it('detects ride share sum mismatch', () => {
    const created = applyRideOperation(
      validPayload(),
      createEmptyFinancialState('college-friends'),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    // Corrupt the ride's total to mismatch shares
    const rides = created.value.state.rides.map((r, i) =>
      i === 0 ? { ...r, totalPaise: r.totalPaise + 100 } : r,
    );
    const tampered: FinancialState = { ...created.value.state, rides };
    const report = reconcileGroupFinancials(MOCK_GROUP_MEMBERS, tampered, NOW);
    const shareCheck = report.checks.find((c) => c.name.includes('share sums'));
    expect(shareCheck?.passed).toBe(false);
    expect(report.allPassed).toBe(false);
  });
});
