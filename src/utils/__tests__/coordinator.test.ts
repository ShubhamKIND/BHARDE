/**
 * BHARDE Phase 4 — Coordinator Tests
 */
import { describe, expect, it } from 'vitest';
import { MOCK_GROUP_MEMBERS, MOCK_GROUPS } from '../../data/mockData';
import type { FinancialState, SettlementRecord } from '../../types/finance';
import {
  applyConfirmSettlement,
  applyRideCancellation,
  applyRideOperation,
  createEmptyFinancialState,
} from '../coordinator';
import type { CreateRidePayload } from '../ride';

const NOW = '2026-11-27T10:00:00.000Z';

function makeState(overrides: Partial<FinancialState> = {}): FinancialState {
  return {
    groupId: 'college-friends',
    rides: [],
    settlements: [],
    refunds: [],
    entries: [],
    ...overrides,
  };
}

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

describe('applyRideOperation', () => {
  it('succeeds with valid payload and returns updated state', () => {
    const state = makeState();
    const result = applyRideOperation(validPayload(), state, MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.state.rides).toHaveLength(1);
    expect(result.value.state.entries).toHaveLength(3); // 3 non-payer passengers
    expect(result.value.ledgerRide.groupId).toBe('college-friends');
    expect(result.value.activity.type).toBe('Ride added');
  });

  it('returns error for unknown group', () => {
    const result = applyRideOperation(
      { ...validPayload(), groupId: 'nonexistent' },
      makeState(),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(result.success).toBe(false);
  });

  it('returns error for unknown payer', () => {
    const result = applyRideOperation(
      { ...validPayload(), paidByMemberId: 'mem-unknown' },
      makeState(),
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      NOW,
    );
    expect(result.success).toBe(false);
  });

  it('returns error when shares sum does not match total', () => {
    const payload = {
      ...validPayload(),
      shares: [
        { memberId: 'mem-cf-1', memberName: 'Shubham', amountPaise: 5000 },
        { memberId: 'mem-cf-2', memberName: 'Meera', amountPaise: 5000 },
      ],
      // shares sum 10000 ≠ totalPaise 12000
    };
    const result = applyRideOperation(payload, makeState(), MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(result.success).toBe(false);
  });

  it('returns error for cross-group member in shares', () => {
    const payload = {
      ...validPayload(),
      totalPaise: 3000,
      shares: [
        { memberId: 'mem-dc-1', memberName: 'Shubham', amountPaise: 3000 }, // daily-commute member
      ],
    };
    const result = applyRideOperation(payload, makeState(), MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(result.success).toBe(false);
  });

  it('accumulates entries across multiple rides', () => {
    const state = makeState();
    const r1 = applyRideOperation(validPayload(), state, MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(r1.success).toBe(true);
    if (!r1.success) return;
    const r2 = applyRideOperation(validPayload(), r1.value.state, MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(r2.success).toBe(true);
    if (!r2.success) return;
    expect(r2.value.state.rides).toHaveLength(2);
    expect(r2.value.state.entries).toHaveLength(6);
  });
});

describe('applyRideCancellation', () => {
  it('cancels a ride and reverses its charges', () => {
    const state = makeState();
    const created = applyRideOperation(validPayload(), state, MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(created.success).toBe(true);
    if (!created.success) return;

    const rideId = created.value.ledgerRide.id;
    const cancelResult = applyRideCancellation(rideId, created.value.state, NOW);
    expect(cancelResult.success).toBe(true);
    if (!cancelResult.success) return;

    const cancelledRide = cancelResult.value.state.rides.find((r) => r.id === rideId);
    expect(cancelledRide?.status).toBe('CANCELLED');

    const reversals = cancelResult.value.state.entries.filter((e) => e.type === 'RIDE_REVERSAL');
    expect(reversals).toHaveLength(3);
  });

  it('auto-rejects pending settlements that allocated to the cancelled ride', () => {
    const state = makeState();
    const created = applyRideOperation(validPayload(), state, MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(created.success).toBe(true);
    if (!created.success) return;

    const rideId = created.value.ledgerRide.id;

    // Create a pending settlement referencing this ride
    const pendingSettlement: SettlementRecord = {
      id: 'set-pending-1',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-2',
      payerNameSnapshot: 'Meera',
      recipientMemberId: 'mem-cf-1',
      recipientNameSnapshot: 'Shubham',
      amountPaise: 3000,
      status: 'PENDING',
      allocations: [],
      reservedAllocations: [
        { rideId, debtorMemberId: 'mem-cf-2', creditorMemberId: 'mem-cf-1', amountPaise: 3000 },
      ],
      createdAtIso: NOW,
      confirmationIdempotencyKey: 'confirm:set-pending-1',
    };

    const stateWithSettlement: FinancialState = {
      ...created.value.state,
      settlements: [pendingSettlement],
    };

    const cancelResult = applyRideCancellation(rideId, stateWithSettlement, NOW);
    expect(cancelResult.success).toBe(true);
    if (!cancelResult.success) return;

    expect(cancelResult.value.autoRejectedSettlementIds).toContain('set-pending-1');
    const updated = cancelResult.value.state.settlements.find((s) => s.id === 'set-pending-1');
    expect(updated?.status).toBe('REJECTED');
  });

  it('returns error for unknown ride', () => {
    const result = applyRideCancellation('nonexistent', makeState(), NOW);
    expect(result.success).toBe(false);
  });
});

describe('applyConfirmSettlement', () => {
  it('confirms a valid pending settlement', () => {
    const rideState = makeState();
    const created = applyRideOperation(validPayload(), rideState, MOCK_GROUPS, MOCK_GROUP_MEMBERS, NOW);
    expect(created.success).toBe(true);
    if (!created.success) return;

    const rideId = created.value.ledgerRide.id;
    const settlement: SettlementRecord = {
      id: 'set-confirm-1',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-2',
      payerNameSnapshot: 'Meera',
      recipientMemberId: 'mem-cf-1',
      recipientNameSnapshot: 'Shubham',
      amountPaise: 3000,
      status: 'PENDING',
      allocations: [],
      reservedAllocations: [
        { rideId, debtorMemberId: 'mem-cf-2', creditorMemberId: 'mem-cf-1', amountPaise: 3000 },
      ],
      createdAtIso: NOW,
      confirmationIdempotencyKey: 'confirm:set-confirm-1',
    };

    const stateWithSettlement: FinancialState = {
      ...created.value.state,
      settlements: [settlement],
    };

    const result = applyConfirmSettlement('set-confirm-1', stateWithSettlement, MOCK_GROUP_MEMBERS, NOW);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const confirmed = result.value.state.settlements.find((s) => s.id === 'set-confirm-1');
    expect(confirmed?.status).toBe('CONFIRMED');
    const confirmEntry = result.value.state.entries.find((e) => e.type === 'SETTLEMENT_CONFIRMED');
    expect(confirmEntry).toBeDefined();
    expect(confirmEntry?.amountPaise).toBe(3000);
  });

  it('returns error for nonexistent settlement', () => {
    const result = applyConfirmSettlement('nonexistent', makeState(), MOCK_GROUP_MEMBERS, NOW);
    expect(result.success).toBe(false);
  });
});

describe('createEmptyFinancialState', () => {
  it('creates empty state for given groupId', () => {
    const state = createEmptyFinancialState('test-group');
    expect(state.groupId).toBe('test-group');
    expect(state.rides).toHaveLength(0);
    expect(state.settlements).toHaveLength(0);
    expect(state.refunds).toHaveLength(0);
    expect(state.entries).toHaveLength(0);
  });
});
