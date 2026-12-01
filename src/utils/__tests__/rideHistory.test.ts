/**
 * BHARDE Phase 4 — Ride History & Allocation Tests
 */
import { describe, expect, it } from 'vitest';
import type { FinancialState, LedgerRide, SettlementRecord } from '../../types/finance';
import { postRideToLedger } from '../ledger';
import { computeRideHistory, proposeOldestFirstAllocations } from '../rideHistory';

const NOW = '2026-11-27T10:00:00.000Z';
const NOW2 = '2026-11-26T10:00:00.000Z'; // older ride

function makeRide(id: string, dateTimeIso: string, overrides: Partial<LedgerRide> = {}): LedgerRide {
  return Object.freeze({
    id,
    groupId: 'college-friends',
    description: `Test ride ${id}`,
    dateTimeIso,
    dateTimeLabel: 'Today',
    totalPaise: 12000,
    paidByMemberId: 'mem-cf-1',
    paidByNameSnapshot: 'Shubham',
    splitType: 'equal' as const,
    shares: [
      { memberId: 'mem-cf-1', memberNameSnapshot: 'Shubham', amountPaise: 4000 },
      { memberId: 'mem-cf-2', memberNameSnapshot: 'Meera', amountPaise: 4000 },
      { memberId: 'mem-cf-3', memberNameSnapshot: 'Aarav', amountPaise: 4000 },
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

describe('computeRideHistory', () => {
  it('returns empty for empty state', () => {
    expect(computeRideHistory('college-friends', makeState())).toHaveLength(0);
  });

  it('returns one item per ride, newest first', () => {
    const ride1 = makeRide('r1', NOW);
    const ride2 = makeRide('r2', NOW2);
    const state = makeState({ rides: [ride1, ride2] });
    const history = computeRideHistory('college-friends', state);
    expect(history).toHaveLength(2);
    expect(history[0].ride.id).toBe('r1'); // newer first
    expect(history[1].ride.id).toBe('r2');
  });

  it('computes zero remaining debt when fully settled', () => {
    const ride = makeRide('r1', NOW);
    const entries = postRideToLedger(ride, [], NOW);

    const settlement: SettlementRecord = {
      id: 'set-1',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-2',
      payerNameSnapshot: 'Meera',
      recipientMemberId: 'mem-cf-1',
      recipientNameSnapshot: 'Shubham',
      amountPaise: 4000,
      status: 'CONFIRMED',
      allocations: [
        { rideId: 'r1', debtorMemberId: 'mem-cf-2', creditorMemberId: 'mem-cf-1', amountPaise: 4000 },
      ],
      reservedAllocations: [],
      createdAtIso: NOW,
      resolvedAtIso: NOW,
      confirmationIdempotencyKey: 'confirm:set-1',
    };

    const state = makeState({ rides: [ride], settlements: [settlement], entries });
    const history = computeRideHistory('college-friends', state);
    expect(history).toHaveLength(1);

    const meeraDebt = history[0].debts.find((d) => d.passengerId === 'mem-cf-2');
    expect(meeraDebt?.confirmedPaidPaise).toBe(4000);
    expect(meeraDebt?.remainingDebtPaise).toBe(0);
  });

  it('computes partial remaining debt', () => {
    const ride = makeRide('r1', NOW);
    const entries = postRideToLedger(ride, [], NOW);

    const settlement: SettlementRecord = {
      id: 'set-2',
      groupId: 'college-friends',
      payerMemberId: 'mem-cf-2',
      payerNameSnapshot: 'Meera',
      recipientMemberId: 'mem-cf-1',
      recipientNameSnapshot: 'Shubham',
      amountPaise: 2000,
      status: 'CONFIRMED',
      allocations: [
        { rideId: 'r1', debtorMemberId: 'mem-cf-2', creditorMemberId: 'mem-cf-1', amountPaise: 2000 },
      ],
      reservedAllocations: [],
      createdAtIso: NOW,
      resolvedAtIso: NOW,
      confirmationIdempotencyKey: 'confirm:set-2',
    };

    const state = makeState({ rides: [ride], settlements: [settlement], entries });
    const history = computeRideHistory('college-friends', state);

    const meeraDebt = history[0].debts.find((d) => d.passengerId === 'mem-cf-2');
    expect(meeraDebt?.originalSharePaise).toBe(4000);
    expect(meeraDebt?.confirmedPaidPaise).toBe(2000);
    expect(meeraDebt?.remainingDebtPaise).toBe(2000);
  });

  it('excludes payer from debts', () => {
    const ride = makeRide('r1', NOW);
    const state = makeState({ rides: [ride] });
    const history = computeRideHistory('college-friends', state);
    const payerDebt = history[0].debts.find((d) => d.passengerId === 'mem-cf-1');
    expect(payerDebt).toBeUndefined();
  });
});

describe('proposeOldestFirstAllocations', () => {
  const availableDebts = [
    { rideId: 'r1', debtorMemberId: 'mem-cf-2', creditorMemberId: 'mem-cf-1', availablePaise: 4000 },
    { rideId: 'r2', debtorMemberId: 'mem-cf-2', creditorMemberId: 'mem-cf-1', availablePaise: 4000 },
  ];

  const rides: LedgerRide[] = [
    makeRide('r1', NOW2), // older
    makeRide('r2', NOW),  // newer
  ];

  it('allocates to oldest debt first', () => {
    const result = proposeOldestFirstAllocations(
      'mem-cf-2',
      'mem-cf-1',
      5000,
      availableDebts,
      rides,
    );
    expect(result).not.toBeNull();
    expect(result).toHaveLength(2);
    // Oldest ride (r2 is newer, r1 is older by dateTimeIso)
    expect(result![0].rideId).toBe('r1');
    expect(result![0].amountPaise).toBe(4000);
    expect(result![1].rideId).toBe('r2');
    expect(result![1].amountPaise).toBe(1000);
  });

  it('returns null if payment exceeds available debt', () => {
    const result = proposeOldestFirstAllocations(
      'mem-cf-2',
      'mem-cf-1',
      9000, // 8000 available
      availableDebts,
      rides,
    );
    expect(result).toBeNull();
  });

  it('allocates exact amount in one ride when sufficient', () => {
    const result = proposeOldestFirstAllocations(
      'mem-cf-2',
      'mem-cf-1',
      3000,
      availableDebts,
      rides,
    );
    expect(result).not.toBeNull();
    expect(result).toHaveLength(1);
    expect(result![0].amountPaise).toBe(3000);
  });

  it('returns empty array for 0 payment against valid debts', () => {
    // 0 payment — total is 0, which is <= available 8000
    // so returns empty allocations (no iteration needed)
    const result = proposeOldestFirstAllocations(
      'mem-cf-2',
      'mem-cf-1',
      0,
      availableDebts,
      rides,
    );
    // 0 <= 8000, so not null; but no actual allocations
    expect(result).not.toBeNull();
    expect(result).toHaveLength(0);
  });
});
