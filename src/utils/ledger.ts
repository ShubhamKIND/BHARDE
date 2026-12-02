/**
 * BHARDE Phase 4 — Ledger Engine
 *
 * Pure functions that operate on the immutable ledger.
 * No mutations, no floating-point arithmetic, no side effects.
 *
 * Balance sign convention (consistent for all entry types):
 *   RIDE_CHARGE:          balance[from] -= X;  balance[to] += X
 *   RIDE_REVERSAL:        balance[from] -= X;  balance[to] += X  (from/to already swapped vs charge)
 *   SETTLEMENT_CONFIRMED: balance[from] += X;  balance[to] -= X  (debtor paying reduces their deficit)
 *   SETTLEMENT_REFUNDED:  balance[from] += X;  balance[to] -= X  (same algebraic rule)
 */

import type { GroupMember, GroupRide, RideShare } from '../data/mockData';
import type {
  FinancialState,
  LedgerEntry,
  LedgerEntryType,
  LedgerRide,
  LedgerRideShare,
  MemberBalance,
  PaymentMethod,
  RefundAllocation,
  RefundRecord,
  SettlementAllocation,
  SettlementRecord,
} from '../types/finance';

// ---------------------------------------------------------------------------
// ID helpers
// ---------------------------------------------------------------------------

let _seq = 0;

/** Generates a simple collision-resistant ID without external dependencies. */
function generateId(prefix: string, nowIso: string): string {
  _seq = (_seq + 1) % 1_000_000;
  return `${prefix}-${nowIso.replace(/[^0-9]/g, '').slice(0, 14)}-${String(_seq).padStart(6, '0')}`;
}

function settlementDebtKey(
  rideId: string,
  debtorMemberId: string,
  creditorMemberId: string,
): string {
  return `${rideId}:${debtorMemberId}:${creditorMemberId}`;
}

function refundAllocKey(
  settlementId: string,
  rideId: string,
  debtorMemberId: string,
  creditorMemberId: string,
): string {
  return `${settlementId}:${rideId}:${debtorMemberId}:${creditorMemberId}`;
}

function aggregateSettlementAllocations(
  allocations: ReadonlyArray<SettlementAllocation>,
): ReadonlyArray<SettlementAllocation> {
  const map = new Map<string, SettlementAllocation>();
  for (const a of allocations) {
    const key = settlementDebtKey(a.rideId, a.debtorMemberId, a.creditorMemberId);
    const prev = map.get(key);
    map.set(
      key,
      Object.freeze<SettlementAllocation>({
        rideId: a.rideId,
        debtorMemberId: a.debtorMemberId,
        creditorMemberId: a.creditorMemberId,
        amountPaise: (prev?.amountPaise ?? 0) + a.amountPaise,
      }),
    );
  }
  return Array.from(map.values());
}

function aggregateRefundAllocations(
  allocations: ReadonlyArray<RefundAllocation>,
): ReadonlyArray<RefundAllocation> {
  const map = new Map<string, RefundAllocation>();
  for (const a of allocations) {
    const key = refundAllocKey(
      a.settlementId,
      a.rideId,
      a.debtorMemberId,
      a.creditorMemberId,
    );
    const prev = map.get(key);
    map.set(
      key,
      Object.freeze<RefundAllocation>({
        settlementId: a.settlementId,
        rideId: a.rideId,
        debtorMemberId: a.debtorMemberId,
        creditorMemberId: a.creditorMemberId,
        amountPaise: (prev?.amountPaise ?? 0) + a.amountPaise,
      }),
    );
  }
  return Array.from(map.values());
}

// ---------------------------------------------------------------------------
// 1. postRideToLedger
// ---------------------------------------------------------------------------

/**
 * Emits RIDE_CHARGE entries for all passengers who owe the payer.
 * If the payer is also a passenger, no charge is emitted for their own share
 * (they already paid for themselves).
 *
 * Idempotent: if any entry with an expected idempotency key already exists
 * in existingEntries, the entire call is a no-op and existingEntries is returned.
 */
export function postRideToLedger(
  ride: LedgerRide,
  existingEntries: ReadonlyArray<LedgerEntry>,
  nowIso: string = new Date().toISOString(),
): ReadonlyArray<LedgerEntry> {
  const chargeable = ride.shares.filter(
    (s) => s.memberId !== ride.paidByMemberId,
  );

  if (chargeable.length === 0) {
    return existingEntries;
  }

  const existingKeys = new Set(existingEntries.map((e) => e.idempotencyKey));
  for (const share of chargeable) {
    const key = `ride_charge:${ride.id}:${share.memberId}`;
    if (existingKeys.has(key)) {
      return existingEntries;
    }
  }

  const newEntries: LedgerEntry[] = chargeable.map((share) => {
    if (!Number.isSafeInteger(share.amountPaise) || share.amountPaise <= 0) {
      throw new Error(
        `Invalid share amount for member ${share.memberId} in ride ${ride.id}`,
      );
    }

    return Object.freeze<LedgerEntry>({
      id: generateId('le', nowIso),
      eventId: `ride_post:${ride.id}`,
      groupId: ride.groupId,
      type: 'RIDE_CHARGE' as LedgerEntryType,
      fromMemberId: share.memberId,
      fromMemberNameSnapshot: share.memberNameSnapshot,
      toMemberId: ride.paidByMemberId,
      toMemberNameSnapshot: ride.paidByNameSnapshot,
      amountPaise: share.amountPaise,
      referenceId: ride.id,
      idempotencyKey: `ride_charge:${ride.id}:${share.memberId}`,
      createdAtIso: nowIso,
    });
  });

  return [...existingEntries, ...newEntries];
}

// ---------------------------------------------------------------------------
// 2. cancelRideWithReversal
// ---------------------------------------------------------------------------

interface CancelRideResult {
  readonly rides: ReadonlyArray<LedgerRide>;
  readonly entries: ReadonlyArray<LedgerEntry>;
}

/**
 * Marks a ride as CANCELLED and appends RIDE_REVERSAL entries that mirror
 * every RIDE_CHARGE for that ride with swapped from/to.
 *
 * Returns an error string if the ride is not found or already cancelled.
 */
export function cancelRideWithReversal(
  rideId: string,
  rides: ReadonlyArray<LedgerRide>,
  existingEntries: ReadonlyArray<LedgerEntry>,
  nowIso: string = new Date().toISOString(),
): CancelRideResult | string {
  const ride = rides.find((r) => r.id === rideId);
  if (!ride) return `Ride ${rideId} not found.`;
  if (ride.status === 'CANCELLED') return `Ride ${rideId} is already cancelled.`;

  const hasReversal = existingEntries.some(
    (e) => e.type === 'RIDE_REVERSAL' && e.referenceId === rideId,
  );
  if (hasReversal) {
    return { rides, entries: existingEntries };
  }

  const charges = existingEntries.filter(
    (e) => e.type === 'RIDE_CHARGE' && e.referenceId === rideId,
  );

  const reversals: LedgerEntry[] = charges.map((charge) =>
    Object.freeze<LedgerEntry>({
      id: generateId('le', nowIso),
      eventId: `ride_cancel:${rideId}`,
      groupId: charge.groupId,
      type: 'RIDE_REVERSAL' as LedgerEntryType,
      fromMemberId: charge.toMemberId,
      fromMemberNameSnapshot: charge.toMemberNameSnapshot,
      toMemberId: charge.fromMemberId,
      toMemberNameSnapshot: charge.fromMemberNameSnapshot,
      amountPaise: charge.amountPaise,
      referenceId: rideId,
      idempotencyKey: `ride_reversal:${rideId}:${charge.fromMemberId}`,
      createdAtIso: nowIso,
    }),
  );

  const updatedRide: LedgerRide = { ...ride, status: 'CANCELLED', cancelledAtIso: nowIso };
  const updatedRides = rides.map((r) => (r.id === rideId ? updatedRide : r));

  return {
    rides: updatedRides,
    entries: [...existingEntries, ...reversals],
  };
}

// ---------------------------------------------------------------------------
// 3. computeGroupBalances
// ---------------------------------------------------------------------------

/**
 * Derives net balances for all group members purely from ledger entries.
 *
 * Sign convention:
 *   Positive netPaise -> others owe this member (they are owed)
 *   Negative netPaise -> this member owes others
 */
export function computeGroupBalances(
  groupId: string,
  members: ReadonlyArray<GroupMember>,
  entries: ReadonlyArray<LedgerEntry>,
): ReadonlyArray<MemberBalance> {
  const groupMembers = members.filter((m) => m.groupId === groupId);
  const netPaise: Record<string, number> = {};
  const nameMap: Record<string, string> = {};

  for (const m of groupMembers) {
    netPaise[m.id] = 0;
    nameMap[m.id] = m.name;
  }

  for (const entry of entries) {
    if (entry.groupId !== groupId) continue;

    switch (entry.type) {
      case 'RIDE_CHARGE':
      case 'RIDE_REVERSAL':
        if (entry.fromMemberId in netPaise) {
          netPaise[entry.fromMemberId] -= entry.amountPaise;
        }
        if (entry.toMemberId in netPaise) {
          netPaise[entry.toMemberId] += entry.amountPaise;
        }
        break;

      case 'SETTLEMENT_CONFIRMED':
      case 'SETTLEMENT_REFUNDED':
        if (entry.fromMemberId in netPaise) {
          netPaise[entry.fromMemberId] += entry.amountPaise;
        }
        if (entry.toMemberId in netPaise) {
          netPaise[entry.toMemberId] -= entry.amountPaise;
        }
        break;
    }
  }

  return groupMembers.map((m) =>
    Object.freeze<MemberBalance>({
      memberId: m.id,
      displayName: nameMap[m.id] ?? m.name,
      netPaise: netPaise[m.id] ?? 0,
    }),
  );
}

// ---------------------------------------------------------------------------
// 4. computeAvailableRideDebts
// ---------------------------------------------------------------------------

export interface AvailableRideDebt {
  readonly rideId: string;
  readonly debtorMemberId: string;
  readonly creditorMemberId: string;
  readonly originalPaise: number;
  readonly confirmedPaidPaise: number;
  readonly pendingReservedPaise: number;
  readonly availablePaise: number;
}

/**
 * Returns the available (un-settled, un-reserved) debt for each
 * {rideId, debtorId, creditorId} triple in the group.
 */
export function computeAvailableRideDebts(
  groupId: string,
  rides: ReadonlyArray<LedgerRide>,
  settlements: ReadonlyArray<SettlementRecord>,
  _entries: ReadonlyArray<LedgerEntry>,
): ReadonlyArray<AvailableRideDebt> {
  void _entries;
  const debtMap: Map<
    string,
    { rideId: string; debtorId: string; creditorId: string; originalPaise: number }
  > = new Map();

  for (const ride of rides) {
    if (ride.groupId !== groupId || ride.status !== 'ACTIVE') continue;
    for (const share of ride.shares) {
      if (share.memberId === ride.paidByMemberId) continue;
      const key = settlementDebtKey(ride.id, share.memberId, ride.paidByMemberId);
      debtMap.set(key, {
        rideId: ride.id,
        debtorId: share.memberId,
        creditorId: ride.paidByMemberId,
        originalPaise: share.amountPaise,
      });
    }
  }

  const confirmedPaidMap: Record<string, number> = {};
  for (const settlement of settlements) {
    if (settlement.groupId !== groupId || settlement.status !== 'CONFIRMED') continue;
    for (const alloc of settlement.allocations) {
      const key = settlementDebtKey(
        alloc.rideId,
        alloc.debtorMemberId,
        alloc.creditorMemberId,
      );
      confirmedPaidMap[key] = (confirmedPaidMap[key] ?? 0) + alloc.amountPaise;
    }
  }

  const pendingReservedMap: Record<string, number> = {};
  for (const settlement of settlements) {
    if (settlement.groupId !== groupId || settlement.status !== 'PENDING') continue;
    for (const alloc of settlement.reservedAllocations) {
      const key = settlementDebtKey(
        alloc.rideId,
        alloc.debtorMemberId,
        alloc.creditorMemberId,
      );
      pendingReservedMap[key] = (pendingReservedMap[key] ?? 0) + alloc.amountPaise;
    }
  }

  const result: AvailableRideDebt[] = [];
  for (const [key, debt] of debtMap) {
    const confirmed = confirmedPaidMap[key] ?? 0;
    const reserved = pendingReservedMap[key] ?? 0;
    const available = Math.max(0, debt.originalPaise - confirmed - reserved);
    result.push(
      Object.freeze<AvailableRideDebt>({
        rideId: debt.rideId,
        debtorMemberId: debt.debtorId,
        creditorMemberId: debt.creditorId,
        originalPaise: debt.originalPaise,
        confirmedPaidPaise: confirmed,
        pendingReservedPaise: reserved,
        availablePaise: available,
      }),
    );
  }

  return result;
}

// ---------------------------------------------------------------------------
// 5. createPendingSettlement
// ---------------------------------------------------------------------------

export interface CreatePendingSettlementInput {
  readonly id?: string;
  readonly groupId: string;
  readonly payerMemberId: string;
  readonly recipientMemberId: string;
  readonly amountPaise: number;
  readonly allocations: ReadonlyArray<SettlementAllocation>;
  readonly paymentMethod?: PaymentMethod;
  readonly note?: string;
  readonly reportedByMemberId?: string;
  readonly recipientUpiIdSnapshot?: string;
  readonly recipientQrPathSnapshot?: string;
}

/**
 * Creates a validated PENDING SettlementRecord with reservedAllocations.
 * Has ZERO effect on ledger entries or member balances.
 */
export function createPendingSettlement(
  input: CreatePendingSettlementInput,
  state: FinancialState,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
): { readonly state: FinancialState; readonly settlement: SettlementRecord } | string {
  const {
    groupId,
    payerMemberId,
    recipientMemberId,
    amountPaise,
    allocations,
    paymentMethod,
    note,
    reportedByMemberId,
    recipientUpiIdSnapshot,
    recipientQrPathSnapshot,
  } = input;

  if (groupId !== state.groupId) {
    return `Group mismatch: ${groupId} !== ${state.groupId}.`;
  }
  if (
    reportedByMemberId !== undefined &&
    reportedByMemberId !== payerMemberId
  ) {
    return 'Only the debtor can report a payment.';
  }
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    return 'Settlement amountPaise must be a positive safe integer.';
  }
  if (payerMemberId === recipientMemberId) {
    return 'Settlement payer and recipient must be distinct members.';
  }

  const groupMembers = members.filter((m) => m.groupId === groupId);
  const payer = groupMembers.find((m) => m.id === payerMemberId);
  const recipient = groupMembers.find((m) => m.id === recipientMemberId);
  if (!payer) return `Payer ${payerMemberId} not found in group ${groupId}.`;
  if (!recipient) return `Recipient ${recipientMemberId} not found in group ${groupId}.`;

  if (allocations.length === 0) {
    return 'Settlement must include at least one allocation.';
  }

  let allocSum = 0;
  for (const alloc of allocations) {
    if (!Number.isSafeInteger(alloc.amountPaise) || alloc.amountPaise <= 0) {
      return `Invalid allocation amount: ${alloc.amountPaise}.`;
    }
    if (
      alloc.debtorMemberId !== payerMemberId ||
      alloc.creditorMemberId !== recipientMemberId
    ) {
      return `Allocation parties (${alloc.debtorMemberId} -> ${alloc.creditorMemberId}) do not match settlement (${payerMemberId} -> ${recipientMemberId}).`;
    }
    allocSum += alloc.amountPaise;
  }

  if (allocSum !== amountPaise) {
    return `Allocation sum (${allocSum}) does not equal settlement amountPaise (${amountPaise}).`;
  }

  const aggregated = aggregateSettlementAllocations(allocations);
  const availableDebts = computeAvailableRideDebts(
    groupId,
    state.rides,
    state.settlements,
    state.entries,
  );
  const availableMap = new Map<string, number>();
  for (const d of availableDebts) {
    availableMap.set(
      settlementDebtKey(d.rideId, d.debtorMemberId, d.creditorMemberId),
      d.availablePaise,
    );
  }

  for (const alloc of aggregated) {
    const key = settlementDebtKey(
      alloc.rideId,
      alloc.debtorMemberId,
      alloc.creditorMemberId,
    );
    const available = availableMap.get(key);
    if (available === undefined) {
      return `No active ride debt found for ride ${alloc.rideId} (${alloc.debtorMemberId} -> ${alloc.creditorMemberId}).`;
    }
    if (alloc.amountPaise > available) {
      return `Allocation for ride ${alloc.rideId} exceeds available debt (${alloc.amountPaise} > ${available} paise).`;
    }
  }

  const id = input.id ?? generateId('set', nowIso);
  if (state.settlements.some((s) => s.id === id)) {
    return `Settlement ${id} already exists.`;
  }

  const trimmedNote = note?.trim();
  const trimmedUpiSnapshot = recipientUpiIdSnapshot?.trim();
  const trimmedQrSnapshot = recipientQrPathSnapshot?.trim();

  const settlement: SettlementRecord = Object.freeze({
    id,
    groupId,
    payerMemberId,
    payerNameSnapshot: payer.name,
    recipientMemberId,
    recipientNameSnapshot: recipient.name,
    amountPaise,
    status: 'PENDING' as const,
    allocations: [],
    reservedAllocations: aggregated,
    createdAtIso: nowIso,
    confirmationIdempotencyKey: `confirm:${id}`,
    ...(paymentMethod ? { paymentMethod } : {}),
    ...(trimmedNote ? { note: trimmedNote } : {}),
    ...(reportedByMemberId ? { reportedByMemberId } : {}),
    ...(trimmedUpiSnapshot ? { recipientUpiIdSnapshot: trimmedUpiSnapshot } : {}),
    ...(trimmedQrSnapshot ? { recipientQrPathSnapshot: trimmedQrSnapshot } : {}),
  });

  return {
    state: {
      ...state,
      settlements: [settlement, ...state.settlements],
    },
    settlement,
  };
}

// ---------------------------------------------------------------------------
// 6. confirmSettlement
// ---------------------------------------------------------------------------

/**
 * Confirms a pending settlement.
 * Revalidates parties, group, allocation sums, and outstanding debt
 * (excluding this settlement's own reservation). Idempotent on confirmationIdempotencyKey.
 */
export function confirmSettlement(
  settlementId: string,
  state: FinancialState,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
  actorMemberId?: string,
): FinancialState | string {
  const settlement = state.settlements.find((s) => s.id === settlementId);
  if (!settlement) return `Settlement ${settlementId} not found.`;
  if (settlement.groupId !== state.groupId) {
    return `Settlement ${settlementId} belongs to group ${settlement.groupId}, expected ${state.groupId}.`;
  }

  if (actorMemberId !== undefined) {
    if (actorMemberId === settlement.payerMemberId) {
      return 'Payer cannot confirm their own payment report.';
    }
    if (actorMemberId !== settlement.recipientMemberId) {
      return 'Only the payment receiver can confirm receipt.';
    }
  }

  // Idempotency: if already confirmed via this key, return unchanged state.
  const alreadyConfirmed = state.entries.some(
    (e) => e.idempotencyKey === settlement.confirmationIdempotencyKey,
  );
  if (alreadyConfirmed) return state;

  if (settlement.status !== 'PENDING') {
    return `Settlement ${settlementId} is not PENDING (status: ${settlement.status}).`;
  }

  if (settlement.payerMemberId === settlement.recipientMemberId) {
    return `Settlement ${settlementId} payer and recipient must be distinct.`;
  }

  const groupMembers = members.filter((m) => m.groupId === settlement.groupId);
  if (!groupMembers.some((m) => m.id === settlement.payerMemberId)) {
    return `Settlement ${settlementId} payer ${settlement.payerMemberId} not in group ${settlement.groupId}.`;
  }
  if (!groupMembers.some((m) => m.id === settlement.recipientMemberId)) {
    return `Settlement ${settlementId} recipient ${settlement.recipientMemberId} not in group ${settlement.groupId}.`;
  }

  if (!Number.isSafeInteger(settlement.amountPaise) || settlement.amountPaise <= 0) {
    return `Settlement ${settlementId} has invalid amountPaise: ${settlement.amountPaise}.`;
  }

  if (settlement.reservedAllocations.length === 0) {
    return `Settlement ${settlementId} has no reserved allocations.`;
  }

  let reservedSum = 0;
  for (const alloc of settlement.reservedAllocations) {
    if (!Number.isSafeInteger(alloc.amountPaise) || alloc.amountPaise <= 0) {
      return `Settlement ${settlementId} contains invalid allocation amount: ${alloc.amountPaise}.`;
    }
    if (
      alloc.debtorMemberId !== settlement.payerMemberId ||
      alloc.creditorMemberId !== settlement.recipientMemberId
    ) {
      return `Settlement ${settlementId} allocation parties do not match settlement parties.`;
    }
    reservedSum += alloc.amountPaise;
  }

  if (reservedSum !== settlement.amountPaise) {
    return `Settlement ${settlementId} reserved allocations sum (${reservedSum}) does not equal amountPaise (${settlement.amountPaise}).`;
  }

  // Aggregate duplicate keys before revalidating against available debt (excluding own reservation).
  const aggregated = aggregateSettlementAllocations(settlement.reservedAllocations);

  const usedMap: Record<string, number> = {};
  for (const s of state.settlements) {
    if (s.groupId !== settlement.groupId) continue;
    if (s.status === 'CONFIRMED') {
      for (const alloc of s.allocations) {
        const key = settlementDebtKey(
          alloc.rideId,
          alloc.debtorMemberId,
          alloc.creditorMemberId,
        );
        usedMap[key] = (usedMap[key] ?? 0) + alloc.amountPaise;
      }
    } else if (s.status === 'PENDING' && s.id !== settlementId) {
      for (const alloc of s.reservedAllocations) {
        const key = settlementDebtKey(
          alloc.rideId,
          alloc.debtorMemberId,
          alloc.creditorMemberId,
        );
        usedMap[key] = (usedMap[key] ?? 0) + alloc.amountPaise;
      }
    }
  }

  const originalMap: Record<string, number> = {};
  for (const ride of state.rides) {
    if (ride.groupId !== settlement.groupId || ride.status !== 'ACTIVE') continue;
    for (const share of ride.shares) {
      if (share.memberId === ride.paidByMemberId) continue;
      const key = settlementDebtKey(ride.id, share.memberId, ride.paidByMemberId);
      originalMap[key] = share.amountPaise;
    }
  }

  for (const alloc of aggregated) {
    const key = settlementDebtKey(
      alloc.rideId,
      alloc.debtorMemberId,
      alloc.creditorMemberId,
    );
    const original = originalMap[key] ?? 0;
    const usedByOthers = usedMap[key] ?? 0;
    const available = Math.max(0, original - usedByOthers);
    if (alloc.amountPaise > available) {
      return `Settlement ${settlementId} allocation for ride ${alloc.rideId} exceeds available debt (${alloc.amountPaise} > ${available} paise).`;
    }
  }

  const confirmEntry: LedgerEntry = Object.freeze({
    id: generateId('le', nowIso),
    eventId: `settlement_confirm:${settlementId}`,
    groupId: settlement.groupId,
    type: 'SETTLEMENT_CONFIRMED' as LedgerEntryType,
    fromMemberId: settlement.payerMemberId,
    fromMemberNameSnapshot: settlement.payerNameSnapshot,
    toMemberId: settlement.recipientMemberId,
    toMemberNameSnapshot: settlement.recipientNameSnapshot,
    amountPaise: settlement.amountPaise,
    referenceId: settlementId,
    idempotencyKey: settlement.confirmationIdempotencyKey,
    createdAtIso: nowIso,
  });

  const updatedSettlement: SettlementRecord = {
    ...settlement,
    status: 'CONFIRMED',
    allocations: aggregated,
    reservedAllocations: [],
    resolvedAtIso: nowIso,
  };

  return {
    ...state,
    settlements: state.settlements.map((s) =>
      s.id === settlementId ? updatedSettlement : s,
    ),
    entries: [...state.entries, confirmEntry],
  };
}

// ---------------------------------------------------------------------------
// 7. rejectSettlement
// ---------------------------------------------------------------------------

/**
 * Rejects a pending settlement. Releases reservations without affecting balances.
 */
export function rejectSettlement(
  settlementId: string,
  settlements: ReadonlyArray<SettlementRecord>,
  nowIso: string = new Date().toISOString(),
  actorMemberId?: string,
): ReadonlyArray<SettlementRecord> | string {
  const settlement = settlements.find((s) => s.id === settlementId);
  if (!settlement) return `Settlement ${settlementId} not found.`;
  if (actorMemberId !== undefined) {
    if (actorMemberId === settlement.payerMemberId) {
      return 'Payer cannot reject their own payment report.';
    }
    if (actorMemberId !== settlement.recipientMemberId) {
      return 'Only the payment receiver can reject this payment report.';
    }
  }
  if (settlement.status !== 'PENDING')
    return `Settlement ${settlementId} is not PENDING (status: ${settlement.status}).`;

  const updated: SettlementRecord = {
    ...settlement,
    status: 'REJECTED',
    reservedAllocations: [],
    resolvedAtIso: nowIso,
  };

  return settlements.map((s) => (s.id === settlementId ? updated : s));
}

// ---------------------------------------------------------------------------
// 8. Refund validation helper & createPendingRefund
// ---------------------------------------------------------------------------

function validateRefundAllocations(
  refundId: string | null,
  groupId: string,
  refundingMemberId: string,
  receivingMemberId: string,
  amountPaise: number,
  rawAllocations: ReadonlyArray<RefundAllocation>,
  state: FinancialState,
  members: ReadonlyArray<GroupMember>,
): ReadonlyArray<RefundAllocation> | string {
  if (groupId !== state.groupId) {
    return `Group mismatch: ${groupId} !== ${state.groupId}.`;
  }
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    return `Refund amountPaise must be a positive safe integer.`;
  }
  if (refundingMemberId === receivingMemberId) {
    return 'Refund sender and recipient must be distinct members.';
  }

  const groupMembers = members.filter((m) => m.groupId === groupId);
  if (!groupMembers.some((m) => m.id === refundingMemberId)) {
    return `Refunding member ${refundingMemberId} not found in group ${groupId}.`;
  }
  if (!groupMembers.some((m) => m.id === receivingMemberId)) {
    return `Receiving member ${receivingMemberId} not found in group ${groupId}.`;
  }

  if (rawAllocations.length === 0) {
    return 'Refund must include at least one allocation.';
  }

  let allocSum = 0;
  for (const alloc of rawAllocations) {
    if (!Number.isSafeInteger(alloc.amountPaise) || alloc.amountPaise <= 0) {
      return `Invalid refund allocation amount: ${alloc.amountPaise}.`;
    }
    if (
      alloc.debtorMemberId !== receivingMemberId ||
      alloc.creditorMemberId !== refundingMemberId
    ) {
      return `Refund allocation parties (${alloc.debtorMemberId} -> ${alloc.creditorMemberId}) do not match refund (${refundingMemberId} -> ${receivingMemberId}).`;
    }
    allocSum += alloc.amountPaise;
  }

  if (allocSum !== amountPaise) {
    return `Refund allocation sum (${allocSum}) does not equal amountPaise (${amountPaise}).`;
  }

  const aggregated = aggregateRefundAllocations(rawAllocations);

  for (const alloc of aggregated) {
    const ride = state.rides.find((r) => r.id === alloc.rideId);
    if (!ride) return `Refund allocation references unknown ride ${alloc.rideId}.`;
    if (ride.groupId !== groupId) {
      return `Refund allocation ride ${alloc.rideId} belongs to group ${ride.groupId}, expected ${groupId}.`;
    }
    if (ride.status !== 'CANCELLED') {
      return `Refund allocation references active ride ${alloc.rideId}; ride must be cancelled.`;
    }

    const s = state.settlements.find((st) => st.id === alloc.settlementId);
    if (!s) return `Refund allocation references unknown settlement ${alloc.settlementId}.`;
    if (s.groupId !== groupId) {
      return `Refund allocation settlement ${alloc.settlementId} belongs to group ${s.groupId}, expected ${groupId}.`;
    }
    if (s.status !== 'CONFIRMED') {
      return `Refund allocation references unconfirmed settlement ${alloc.settlementId}.`;
    }
    if (
      s.recipientMemberId !== refundingMemberId ||
      s.payerMemberId !== receivingMemberId
    ) {
      return `Refund parties do not match original settlement ${alloc.settlementId} parties.`;
    }

    const confirmedSettledForRide = s.allocations
      .filter(
        (a) =>
          a.rideId === alloc.rideId &&
          a.debtorMemberId === alloc.debtorMemberId &&
          a.creditorMemberId === alloc.creditorMemberId,
      )
      .reduce((sum, a) => sum + a.amountPaise, 0);

    // Sum previously CONFIRMED refund allocations for the same (settlementId, rideId, debtor, creditor)
    const confirmedRefunded = state.refunds
      .filter((r) => r.groupId === groupId && r.status === 'CONFIRMED')
      .flatMap((r) => r.allocations)
      .filter(
        (a) =>
          a.settlementId === alloc.settlementId &&
          a.rideId === alloc.rideId &&
          a.debtorMemberId === alloc.debtorMemberId &&
          a.creditorMemberId === alloc.creditorMemberId,
      )
      .reduce((sum, a) => sum + a.amountPaise, 0);

    // Sum PENDING refund reservations from OTHER refunds for the same key
    const otherPendingReserved = state.refunds
      .filter(
        (r) =>
          r.groupId === groupId &&
          r.status === 'PENDING' &&
          r.id !== refundId,
      )
      .flatMap((r) => r.reservedAllocations)
      .filter(
        (a) =>
          a.settlementId === alloc.settlementId &&
          a.rideId === alloc.rideId &&
          a.debtorMemberId === alloc.debtorMemberId &&
          a.creditorMemberId === alloc.creditorMemberId,
      )
      .reduce((sum, a) => sum + a.amountPaise, 0);

    const available = Math.max(
      0,
      confirmedSettledForRide - confirmedRefunded - otherPendingReserved,
    );

    if (alloc.amountPaise > available) {
      return `Refund allocation for ride ${alloc.rideId} exceeds available refundable amount (${alloc.amountPaise} > ${available} paise).`;
    }
  }

  return aggregated;
}

export interface CreatePendingRefundInput {
  readonly id?: string;
  readonly groupId: string;
  readonly refundingMemberId: string;
  readonly receivingMemberId: string;
  readonly amountPaise: number;
  readonly allocations: ReadonlyArray<RefundAllocation>;
}

/**
 * Creates a validated PENDING RefundRecord with reservedAllocations.
 * Has ZERO effect on ledger entries or member balances.
 */
export function createPendingRefund(
  input: CreatePendingRefundInput,
  state: FinancialState,
  members: ReadonlyArray<GroupMember>,
  nowIso: string = new Date().toISOString(),
): { readonly state: FinancialState; readonly refund: RefundRecord } | string {
  const validated = validateRefundAllocations(
    null,
    input.groupId,
    input.refundingMemberId,
    input.receivingMemberId,
    input.amountPaise,
    input.allocations,
    state,
    members,
  );
  if (typeof validated === 'string') return validated;

  const id = input.id ?? generateId('ref', nowIso);
  if (state.refunds.some((r) => r.id === id)) {
    return `Refund ${id} already exists.`;
  }

  const groupMembers = members.filter((m) => m.groupId === input.groupId);
  const refundingMember = groupMembers.find((m) => m.id === input.refundingMemberId)!;
  const receivingMember = groupMembers.find((m) => m.id === input.receivingMemberId)!;

  const refund: RefundRecord = Object.freeze({
    id,
    groupId: input.groupId,
    refundingMemberId: input.refundingMemberId,
    refundingNameSnapshot: refundingMember.name,
    receivingMemberId: input.receivingMemberId,
    receivingNameSnapshot: receivingMember.name,
    amountPaise: input.amountPaise,
    status: 'PENDING' as const,
    allocations: [],
    reservedAllocations: validated,
    createdAtIso: nowIso,
    idempotencyKey: `refund_confirm:${id}`,
  });

  return {
    state: {
      ...state,
      refunds: [refund, ...state.refunds],
    },
    refund,
  };
}

// ---------------------------------------------------------------------------
// 9. confirmRefund & rejectRefund
// ---------------------------------------------------------------------------

/**
 * Confirms a pending refund.
 * Revalidates against previously confirmed refunds and other pending refund reservations.
 */
export function confirmRefund(
  refundId: string,
  state: FinancialState,
  nowIso: string = new Date().toISOString(),
  members: ReadonlyArray<GroupMember> = [],
): FinancialState | string {
  const refund = state.refunds.find((r) => r.id === refundId);
  if (!refund) return `Refund ${refundId} not found.`;

  // Idempotency
  const alreadyConfirmed = state.entries.some(
    (e) => e.idempotencyKey === refund.idempotencyKey,
  );
  if (alreadyConfirmed) return state;

  if (refund.status !== 'PENDING') {
    return `Refund ${refundId} is not PENDING (status: ${refund.status}).`;
  }

  // If callers omit members (backward-compatible 3-arg signature), synthesize minimal
  // member check from refund snapshots only when members array is empty.
  const effectiveMembers: ReadonlyArray<GroupMember> =
    members.length > 0
      ? members
      : [
          {
            id: refund.refundingMemberId,
            groupId: refund.groupId,
            name: refund.refundingNameSnapshot,
            direction: 'settled',
            amountInr: 0,
          },
          {
            id: refund.receivingMemberId,
            groupId: refund.groupId,
            name: refund.receivingNameSnapshot,
            direction: 'settled',
            amountInr: 0,
          },
        ];

  const validated = validateRefundAllocations(
    refundId,
    refund.groupId,
    refund.refundingMemberId,
    refund.receivingMemberId,
    refund.amountPaise,
    refund.reservedAllocations,
    state,
    effectiveMembers,
  );
  if (typeof validated === 'string') return validated;

  const refundEntry: LedgerEntry = Object.freeze({
    id: generateId('le', nowIso),
    eventId: `refund_confirm:${refundId}`,
    groupId: refund.groupId,
    type: 'SETTLEMENT_REFUNDED' as LedgerEntryType,
    fromMemberId: refund.refundingMemberId,
    fromMemberNameSnapshot: refund.refundingNameSnapshot,
    toMemberId: refund.receivingMemberId,
    toMemberNameSnapshot: refund.receivingNameSnapshot,
    amountPaise: refund.amountPaise,
    referenceId: refundId,
    idempotencyKey: refund.idempotencyKey,
    createdAtIso: nowIso,
  });

  const updatedRefund: RefundRecord = {
    ...refund,
    status: 'CONFIRMED',
    allocations: validated,
    reservedAllocations: [],
    resolvedAtIso: nowIso,
  };

  return {
    ...state,
    refunds: state.refunds.map((r) => (r.id === refundId ? updatedRefund : r)),
    entries: [...state.entries, refundEntry],
  };
}

export function rejectRefund(
  refundId: string,
  refunds: ReadonlyArray<RefundRecord>,
  nowIso: string = new Date().toISOString(),
): ReadonlyArray<RefundRecord> | string {
  const refund = refunds.find((r) => r.id === refundId);
  if (!refund) return `Refund ${refundId} not found.`;
  if (refund.status !== 'PENDING')
    return `Refund ${refundId} is not PENDING (status: ${refund.status}).`;

  const updated: RefundRecord = {
    ...refund,
    status: 'REJECTED',
    reservedAllocations: [],
    resolvedAtIso: nowIso,
  };

  return refunds.map((r) => (r.id === refundId ? updated : r));
}

// ---------------------------------------------------------------------------
// 10. buildLedgerRideFromGroupRide (migration helper)
// ---------------------------------------------------------------------------

export function buildLedgerRideFromGroupRide(
  groupRide: GroupRide,
  members: ReadonlyArray<GroupMember>,
): LedgerRide | null {
  const groupMembers = members.filter((m) => m.groupId === groupRide.groupId);
  const payer = groupMembers.find((m) => m.name === groupRide.paidBy);
  if (!payer) return null;

  let shares: ReadonlyArray<LedgerRideShare>;
  if (groupRide.shares && groupRide.shares.length > 0) {
    shares = groupRide.shares.map((s: RideShare) => {
      const member = groupMembers.find((m) => m.id === s.memberId);
      return Object.freeze<LedgerRideShare>({
        memberId: s.memberId,
        memberNameSnapshot: member?.name ?? s.memberName,
        amountPaise: s.amountPaise,
      });
    });
  } else {
    const totalPaise = groupRide.amountPaise ?? groupRide.amountInr * 100;
    const count = Math.min(groupRide.participantCount, groupMembers.length);
    if (count === 0) return null;
    const baseShare = Math.trunc(totalPaise / count);
    const remainder = totalPaise % count;
    shares = groupMembers.slice(0, count).map((m, i) =>
      Object.freeze<LedgerRideShare>({
        memberId: m.id,
        memberNameSnapshot: m.name,
        amountPaise: baseShare + (i < remainder ? 1 : 0),
      }),
    );
  }

  const totalPaise = groupRide.amountPaise ?? groupRide.amountInr * 100;

  return Object.freeze<LedgerRide>({
    id: groupRide.id,
    groupId: groupRide.groupId,
    description: groupRide.description,
    dateTimeIso: new Date().toISOString(),
    dateTimeLabel: groupRide.dateTime,
    totalPaise,
    paidByMemberId: payer.id,
    paidByNameSnapshot: payer.name,
    splitType: groupRide.splitType ?? 'equal',
    shares,
    status: 'ACTIVE',
  });
}
