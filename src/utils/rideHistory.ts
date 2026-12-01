/**
 * BHARDE Phase 4 — Ride History & Allocation Helpers
 *
 * computeRideHistory: builds a per-ride debt audit trail from the ledger.
 * proposeOldestFirstAllocations: allocates a payment to the oldest outstanding debts first.
 */

import type {
  FinancialState,
  LedgerRide,
  RideHistoryItem,
  RidePassengerDebt,
  SettlementAllocation,
} from '../types/finance';

// ---------------------------------------------------------------------------
// computeRideHistory
// ---------------------------------------------------------------------------

/**
 * Returns the full debt history for every ACTIVE and CANCELLED ride in the group,
 * sorted newest-first by dateTimeIso.
 *
 * For each ride, for each passenger (share where memberId !== paidByMemberId):
 *   - originalSharePaise: from the ride record
 *   - confirmedPaidPaise: sum of confirmed settlement allocations for this passenger<->payer pair
 *   - refundedPaise: sum of confirmed refund allocations for this pair
 *   - ACTIVE ride:
 *       remainingDebtPaise = max(0, originalSharePaise - confirmedPaidPaise + refundedPaise)
 *       refundDuePaise     = 0
 *   - CANCELLED ride:
 *       remainingDebtPaise = 0 (ride was cancelled; debt was reversed)
 *       refundDuePaise     = max(0, confirmedPaidPaise - refundedPaise)
 */
export function computeRideHistory(
  groupId: string,
  state: FinancialState,
): ReadonlyArray<RideHistoryItem> {
  const { rides, settlements, refunds } = state;

  const confirmedPaidMap: Record<string, number> = {};
  for (const s of settlements) {
    if (s.groupId !== groupId || s.status !== 'CONFIRMED') continue;
    for (const alloc of s.allocations) {
      const key = `${alloc.rideId}:${alloc.debtorMemberId}:${alloc.creditorMemberId}`;
      confirmedPaidMap[key] = (confirmedPaidMap[key] ?? 0) + alloc.amountPaise;
    }
  }

  const refundedMap: Record<string, number> = {};
  for (const r of refunds) {
    if (r.groupId !== groupId || r.status !== 'CONFIRMED') continue;
    for (const alloc of r.allocations) {
      const key = `${alloc.rideId}:${alloc.debtorMemberId}:${alloc.creditorMemberId}`;
      refundedMap[key] = (refundedMap[key] ?? 0) + alloc.amountPaise;
    }
  }

  const groupRides = rides.filter((r) => r.groupId === groupId);

  const sorted = [...groupRides].sort((a, b) => {
    if (b.dateTimeIso > a.dateTimeIso) return 1;
    if (b.dateTimeIso < a.dateTimeIso) return -1;
    return 0;
  });

  const items: RideHistoryItem[] = sorted.map((ride) => {
    const passengerShares = ride.shares.filter(
      (s) => s.memberId !== ride.paidByMemberId,
    );

    const isCancelled = ride.status === 'CANCELLED';

    const debts: RidePassengerDebt[] = passengerShares.map((share) => {
      const key = `${ride.id}:${share.memberId}:${ride.paidByMemberId}`;
      const confirmedPaidPaise = confirmedPaidMap[key] ?? 0;
      const refundedPaise = refundedMap[key] ?? 0;

      const remainingDebtPaise = isCancelled
        ? 0
        : Math.max(0, share.amountPaise - confirmedPaidPaise + refundedPaise);

      const refundDuePaise = isCancelled
        ? Math.max(0, confirmedPaidPaise - refundedPaise)
        : 0;

      return Object.freeze<RidePassengerDebt>({
        passengerId: share.memberId,
        passengerNameSnapshot: share.memberNameSnapshot,
        originalSharePaise: share.amountPaise,
        confirmedPaidPaise,
        refundedPaise,
        remainingDebtPaise,
        refundDuePaise,
      });
    });

    return Object.freeze<RideHistoryItem>({
      ride,
      debts,
    });
  });

  return items;
}

// ---------------------------------------------------------------------------
// proposeOldestFirstAllocations
// ---------------------------------------------------------------------------

/**
 * Proposes ride-level allocations for a new settlement by consuming the
 * oldest outstanding debts first (oldest ride dateTimeIso first).
 *
 * Returns null if the total available debt is less than paymentPaise.
 */
export function proposeOldestFirstAllocations(
  debtorId: string,
  creditorId: string,
  paymentPaise: number,
  availableDebts: ReadonlyArray<{
    rideId: string;
    debtorMemberId: string;
    creditorMemberId: string;
    availablePaise: number;
  }>,
  rides: ReadonlyArray<LedgerRide>,
): ReadonlyArray<SettlementAllocation> | null {
  const relevant = availableDebts.filter(
    (d) =>
      d.debtorMemberId === debtorId &&
      d.creditorMemberId === creditorId &&
      d.availablePaise > 0,
  );

  const rideOrder: Record<string, string> = {};
  for (const ride of rides) {
    rideOrder[ride.id] = ride.dateTimeIso;
  }

  const sorted = [...relevant].sort((a, b) => {
    const dateA = rideOrder[a.rideId] ?? '';
    const dateB = rideOrder[b.rideId] ?? '';
    if (dateA < dateB) return -1;
    if (dateA > dateB) return 1;
    return a.rideId < b.rideId ? -1 : a.rideId > b.rideId ? 1 : 0;
  });

  const totalAvailable = sorted.reduce((sum, d) => sum + d.availablePaise, 0);
  if (totalAvailable < paymentPaise) {
    return null;
  }

  const allocations: SettlementAllocation[] = [];
  let remaining = paymentPaise;

  for (const debt of sorted) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, debt.availablePaise);
    allocations.push(
      Object.freeze<SettlementAllocation>({
        rideId: debt.rideId,
        debtorMemberId: debtorId,
        creditorMemberId: creditorId,
        amountPaise: take,
      }),
    );
    remaining -= take;
  }

  return allocations;
}
