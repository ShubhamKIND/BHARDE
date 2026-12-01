/**
 * BHARDE Phase 4 — Ledger Engine Tests
 */
import { describe, expect, it } from 'vitest';
import { MOCK_GROUP_MEMBERS } from '../../data/mockData';
import type { FinancialState, LedgerRide } from '../../types/finance';
import {
  cancelRideWithReversal,
  computeGroupBalances,
  confirmSettlement,
  postRideToLedger,
  rejectSettlement,
} from '../ledger';

const NOW = '2026-11-27T10:00:00.000Z';

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

function makeRide(overrides: Partial<LedgerRide> = {}): LedgerRide {
  return Object.freeze({
    id: 'ride-test-1',
    groupId: 'college-friends',
    description: 'Test ride',
    dateTimeIso: NOW,
    dateTimeLabel: 'Today',
    totalPaise: 12000,
    paidByMemberId: 'mem-cf-1',
    paidByNameSnapshot: 'Shubham',
    splitType: 'equal' as const,
    shares: [
      { memberId: 'mem-cf-1', memberNameSnapshot: 'Shubham', amountPaise: 3000 },
      { memberId: 'mem-cf-2', memberNameSnapshot: 'Meera', amountPaise: 3000 },
      { memberId: 'mem-cf-3', memberNameSnapshot: 'Aarav', amountPaise: 3000 },
      { memberId: 'mem-cf-4', memberNameSnapshot: 'Kabir', amountPaise: 3000 },
    ],
    status: 'ACTIVE' as const,
    ...overrides,
  });
}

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

// -------------------------------------------------------------------------
// postRideToLedger
// -------------------------------------------------------------------------

describe('postRideToLedger', () => {
  it('emits RIDE_CHARGE for each non-payer passenger', () => {
    const ride = makeRide();
    const result = postRideToLedger(ride, [], NOW);

    // payer (mem-cf-1) is a passenger but no charge emitted for them
    expect(result).toHaveLength(3);
    expect(result.every((e) => e.type === 'RIDE_CHARGE')).toBe(true);
    expect(result.map((e) => e.fromMemberId).sort()).toEqual([
      'mem-cf-2',
      'mem-cf-3',
      'mem-cf-4',
    ]);
    expect(result.every((e) => e.toMemberId === 'mem-cf-1')).toBe(true);
    expect(result.every((e) => e.amountPaise === 3000)).toBe(true);
  });

  it('assigns correct idempotency keys', () => {
    const ride = makeRide();
    const result = postRideToLedger(ride, [], NOW);
    const keys = result.map((e) => e.idempotencyKey);
    expect(keys).toContain('ride_charge:ride-test-1:mem-cf-2');
    expect(keys).toContain('ride_charge:ride-test-1:mem-cf-3');
    expect(keys).toContain('ride_charge:ride-test-1:mem-cf-4');
  });

  it('is idempotent — second call returns original entries unchanged', () => {
    const ride = makeRide();
    const first = postRideToLedger(ride, [], NOW);
    const second = postRideToLedger(ride, first, NOW);
    // Should return the same reference or same length (no new entries)
    expect(second).toHaveLength(3);
    expect(second).toBe(first);
  });

  it('emits no entries when payer is the only passenger', () => {
    const ride = makeRide({
      shares: [
        { memberId: 'mem-cf-1', memberNameSnapshot: 'Shubham', amountPaise: 12000 },
      ],
    });
    const result = postRideToLedger(ride, [], NOW);
    expect(result).toHaveLength(0);
  });

  it('assigns the correct groupId and referenceId to all entries', () => {
    const ride = makeRide();
    const result = postRideToLedger(ride, [], NOW);
    expect(result.every((e) => e.groupId === 'college-friends')).toBe(true);
    expect(result.every((e) => e.referenceId === 'ride-test-1')).toBe(true);
  });
});

// -------------------------------------------------------------------------
// cancelRideWithReversal
// -------------------------------------------------------------------------

describe('cancelRideWithReversal', () => {
  it('appends RIDE_REVERSAL entries that mirror each RIDE_CHARGE', () => {
    const ride = makeRide();
    const charges = postRideToLedger(ride, [], NOW);
    const result = cancelRideWithReversal(ride.id, [ride], charges, NOW);

    expect(typeof result).not.toBe('string');
    if (typeof result === 'string') return;

    const reversals = result.entries.filter((e) => e.type === 'RIDE_REVERSAL');
    expect(reversals).toHaveLength(3);
    expect(reversals.every((e) => e.fromMemberId === 'mem-cf-1')).toBe(true);
    expect(reversals.map((e) => e.toMemberId).sort()).toEqual([
      'mem-cf-2',
      'mem-cf-3',
      'mem-cf-4',
    ]);
    expect(reversals.every((e) => e.amountPaise === 3000)).toBe(true);
  });

  it('marks the ride as CANCELLED', () => {
    const ride = makeRide();
    const charges = postRideToLedger(ride, [], NOW);
    const result = cancelRideWithReversal(ride.id, [ride], charges, NOW);
    if (typeof result === 'string') return;
    const updated = result.rides.find((r) => r.id === ride.id);
    expect(updated?.status).toBe('CANCELLED');
    expect(updated?.cancelledAtIso).toBe(NOW);
  });

  it('returns error string if ride not found', () => {
    const result = cancelRideWithReversal('nonexistent', [], [], NOW);
    expect(typeof result).toBe('string');
  });

  it('returns error string if ride already cancelled', () => {
    const ride = makeRide({ status: 'CANCELLED' });
    const result = cancelRideWithReversal(ride.id, [ride], [], NOW);
    expect(typeof result).toBe('string');
  });

  it('is idempotent — second call does not add more reversals', () => {
    const ride = makeRide();
    const charges = postRideToLedger(ride, [], NOW);
    const first = cancelRideWithReversal(ride.id, [ride], charges, NOW);
    if (typeof first === 'string') return;
    // Second call on already-cancelled ride returns error
    const second = cancelRideWithReversal(ride.id, first.rides, first.entries, NOW);
    expect(typeof second).toBe('string');
  });
});

// -------------------------------------------------------------------------
// computeGroupBalances
// -------------------------------------------------------------------------

describe('computeGroupBalances', () => {
  it('gives payer a positive balance and passengers negative after a ride', () => {
    const ride = makeRide();
    const entries = postRideToLedger(ride, [], NOW);
    const balances = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      entries,
    );

    const payer = balances.find((b) => b.memberId === 'mem-cf-1');
    const passenger = balances.find((b) => b.memberId === 'mem-cf-2');

    // Payer paid ₹120, is owed ₹90 from 3 passengers × ₹30
    expect(payer?.netPaise).toBe(9000); // 3 × 3000
    expect(passenger?.netPaise).toBe(-3000);
  });

  it('nets to zero across all members', () => {
    const ride = makeRide();
    const entries = postRideToLedger(ride, [], NOW);
    const balances = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      entries,
    );
    const total = balances.reduce((s, b) => s + b.netPaise, 0);
    expect(total).toBe(0);
  });

  it('cancellation reversal zeros balances back', () => {
    const ride = makeRide();
    const charges = postRideToLedger(ride, [], NOW);
    const cancelResult = cancelRideWithReversal(ride.id, [ride], charges, NOW);
    if (typeof cancelResult === 'string') return;

    const balances = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      cancelResult.entries,
    );
    expect(balances.every((b) => b.netPaise === 0)).toBe(true);
  });

  it('settlement confirmation adjusts balances correctly', () => {
    const ride = makeRide();
    const charges = postRideToLedger(ride, [], NOW);

    // Create a confirmed settlement: mem-cf-2 pays mem-cf-1 3000 paise
    const settlement = {
      id: 'set-test-1',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-2',
      payerNameSnapshot: 'Meera',
      recipientMemberId: 'mem-cf-1',
      recipientNameSnapshot: 'Shubham',
      amountPaise: 3000,
      status: 'PENDING' as const,
      allocations: [],
      reservedAllocations: [
        {
          rideId: 'ride-test-1',
          debtorMemberId: 'mem-cf-2',
          creditorMemberId: 'mem-cf-1',
          amountPaise: 3000,
        },
      ],
      createdAtIso: NOW,
      confirmationIdempotencyKey: 'confirm:set-test-1',
    };

    const state = makeState({
      rides: [ride],
      settlements: [settlement],
      entries: charges,
    });

    const confirmResult = confirmSettlement('set-test-1', state, MOCK_GROUP_MEMBERS, NOW);
    expect(typeof confirmResult).not.toBe('string');
    if (typeof confirmResult === 'string') return;

    const balances = computeGroupBalances(
      'college-friends',
      MOCK_GROUP_MEMBERS,
      confirmResult.entries,
    );

    // mem-cf-2 was -3000, paid 3000, now 0
    const meera = balances.find((b) => b.memberId === 'mem-cf-2');
    expect(meera?.netPaise).toBe(0);
    // mem-cf-1 was +9000, received 3000 settlement, now +6000
    const shubham = balances.find((b) => b.memberId === 'mem-cf-1');
    expect(shubham?.netPaise).toBe(6000);
  });
});

// -------------------------------------------------------------------------
// rejectSettlement
// -------------------------------------------------------------------------

describe('rejectSettlement', () => {
  it('transitions a PENDING settlement to REJECTED', () => {
    const settlement = {
      id: 'set-rej-1',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-2',
      payerNameSnapshot: 'Meera',
      recipientMemberId: 'mem-cf-1',
      recipientNameSnapshot: 'Shubham',
      amountPaise: 3000,
      status: 'PENDING' as const,
      allocations: [],
      reservedAllocations: [],
      createdAtIso: NOW,
      confirmationIdempotencyKey: 'confirm:set-rej-1',
    };

    const result = rejectSettlement('set-rej-1', [settlement], NOW);
    expect(typeof result).not.toBe('string');
    if (typeof result === 'string') return;
    const updated = result.find((s) => s.id === 'set-rej-1');
    expect(updated?.status).toBe('REJECTED');
    expect(updated?.reservedAllocations).toHaveLength(0);
  });

  it('returns error if settlement not PENDING', () => {
    const settlement = {
      id: 'set-rej-2',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-2',
      payerNameSnapshot: 'Meera',
      recipientMemberId: 'mem-cf-1',
      recipientNameSnapshot: 'Shubham',
      amountPaise: 3000,
      status: 'CONFIRMED' as const,
      allocations: [],
      reservedAllocations: [],
      createdAtIso: NOW,
      confirmationIdempotencyKey: 'confirm:set-rej-2',
    };
    const result = rejectSettlement('set-rej-2', [settlement], NOW);
    expect(typeof result).toBe('string');
  });
});
