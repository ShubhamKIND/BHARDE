/**
 * BHARDE Phase 4 — Seed Financial State
 *
 * Provides a small, internally consistent FinancialState for each group
 * that is derived from seed LedgerRides and SettlementRecords.
 *
 * Rules:
 * - All amounts are integer paise.
 * - Member IDs match MOCK_GROUP_MEMBERS exactly (stable).
 * - The seed is the single source of truth for group balances in Phase 4.
 * - MOCK_BALANCE and GroupMember.amountInr are kept for UI backward-compatibility
 *   but are NOT used for financial calculations.
 *
 * Seed scenario — College Friends:
 *   ride-seed-cf-1: ₹120 paid by Shubham (mem-cf-1), 4 passengers (Shubham, Meera, Aarav, Kabir) — ₹30 each
 *   settle-seed-cf-1: Meera pays Shubham ₹30 (CONFIRMED)
 *   → Meera: 0, Aarav: -3000, Kabir: -3000, Shubham: +6000
 *
 * Seed scenario — Daily Commute:
 *   ride-seed-dc-1: ₹90 paid by Rohan (mem-dc-2), 3 passengers (Shubham, Rohan, Ananya) — ₹30 each
 *   settle-seed-dc-1: Shubham pays Rohan ₹30 (CONFIRMED)
 *   → Shubham: 0, Ananya: -3000, Rohan: +3000
 */

import type { ActivityItem, GroupMember, GroupSummary } from './mockData';
import type { FinancialState, LedgerEntry, LedgerRide, SettlementRecord } from '../types/finance';

const SEED_NOW_CF = '2026-11-27T13:10:00.000Z'; // College Friends seed timestamp
const SEED_NOW_DC = '2026-11-26T09:15:00.000Z'; // Daily Commute seed timestamp

// -------------------------------------------------------------------------
// College Friends seed
// -------------------------------------------------------------------------

const CF_RIDE_1: LedgerRide = Object.freeze({
  id: 'ride-seed-cf-1',
  groupId: 'college-friends',
  description: 'Station to Campus Gate',
  dateTimeIso: SEED_NOW_CF,
  dateTimeLabel: 'Today, 6:40 PM',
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
});

// RIDE_CHARGE entries for CF_RIDE_1 (payer = mem-cf-1; passengers: cf-2, cf-3, cf-4)
const CF_ENTRIES: LedgerEntry[] = [
  Object.freeze({
    id: 'le-seed-cf-1',
    eventId: 'ride_post:ride-seed-cf-1',
    groupId: 'college-friends',
    type: 'RIDE_CHARGE' as const,
    fromMemberId: 'mem-cf-2',
    fromMemberNameSnapshot: 'Meera',
    toMemberId: 'mem-cf-1',
    toMemberNameSnapshot: 'Shubham',
    amountPaise: 3000,
    referenceId: 'ride-seed-cf-1',
    idempotencyKey: 'ride_charge:ride-seed-cf-1:mem-cf-2',
    createdAtIso: SEED_NOW_CF,
  }),
  Object.freeze({
    id: 'le-seed-cf-2',
    eventId: 'ride_post:ride-seed-cf-1',
    groupId: 'college-friends',
    type: 'RIDE_CHARGE' as const,
    fromMemberId: 'mem-cf-3',
    fromMemberNameSnapshot: 'Aarav',
    toMemberId: 'mem-cf-1',
    toMemberNameSnapshot: 'Shubham',
    amountPaise: 3000,
    referenceId: 'ride-seed-cf-1',
    idempotencyKey: 'ride_charge:ride-seed-cf-1:mem-cf-3',
    createdAtIso: SEED_NOW_CF,
  }),
  Object.freeze({
    id: 'le-seed-cf-3',
    eventId: 'ride_post:ride-seed-cf-1',
    groupId: 'college-friends',
    type: 'RIDE_CHARGE' as const,
    fromMemberId: 'mem-cf-4',
    fromMemberNameSnapshot: 'Kabir',
    toMemberId: 'mem-cf-1',
    toMemberNameSnapshot: 'Shubham',
    amountPaise: 3000,
    referenceId: 'ride-seed-cf-1',
    idempotencyKey: 'ride_charge:ride-seed-cf-1:mem-cf-4',
    createdAtIso: SEED_NOW_CF,
  }),
  // SETTLEMENT_CONFIRMED: Meera pays Shubham ₹30
  Object.freeze({
    id: 'le-seed-cf-4',
    eventId: 'settlement_confirm:settle-seed-cf-1',
    groupId: 'college-friends',
    type: 'SETTLEMENT_CONFIRMED' as const,
    fromMemberId: 'mem-cf-2',
    fromMemberNameSnapshot: 'Meera',
    toMemberId: 'mem-cf-1',
    toMemberNameSnapshot: 'Shubham',
    amountPaise: 3000,
    referenceId: 'settle-seed-cf-1',
    idempotencyKey: 'confirm:settle-seed-cf-1',
    createdAtIso: SEED_NOW_CF,
  }),
];

const CF_SETTLEMENT_1: SettlementRecord = Object.freeze({
  id: 'settle-seed-cf-1',
  groupId: 'college-friends',
  payerMemberId: 'mem-cf-2',
  payerNameSnapshot: 'Meera',
  recipientMemberId: 'mem-cf-1',
  recipientNameSnapshot: 'Shubham',
  amountPaise: 3000,
  status: 'CONFIRMED' as const,
  allocations: [
    {
      rideId: 'ride-seed-cf-1',
      debtorMemberId: 'mem-cf-2',
      creditorMemberId: 'mem-cf-1',
      amountPaise: 3000,
    },
  ],
  reservedAllocations: [],
  createdAtIso: SEED_NOW_CF,
  resolvedAtIso: SEED_NOW_CF,
  confirmationIdempotencyKey: 'confirm:settle-seed-cf-1',
});

export const SEED_FINANCIAL_STATE_CF: FinancialState = Object.freeze({
  groupId: 'college-friends',
  rides: [CF_RIDE_1],
  settlements: [CF_SETTLEMENT_1],
  refunds: [],
  entries: CF_ENTRIES,
});

// -------------------------------------------------------------------------
// Daily Commute seed
// -------------------------------------------------------------------------

const DC_RIDE_1: LedgerRide = Object.freeze({
  id: 'ride-seed-dc-1',
  groupId: 'daily-commute',
  description: 'Metro Exit 2 to Tech Park',
  dateTimeIso: SEED_NOW_DC,
  dateTimeLabel: 'Yesterday, 9:15 AM',
  totalPaise: 9000,
  paidByMemberId: 'mem-dc-2',
  paidByNameSnapshot: 'Rohan',
  splitType: 'equal' as const,
  shares: [
    { memberId: 'mem-dc-1', memberNameSnapshot: 'Shubham', amountPaise: 3000 },
    { memberId: 'mem-dc-2', memberNameSnapshot: 'Rohan', amountPaise: 3000 },
    { memberId: 'mem-dc-3', memberNameSnapshot: 'Ananya', amountPaise: 3000 },
  ],
  status: 'ACTIVE' as const,
});

const DC_ENTRIES: LedgerEntry[] = [
  Object.freeze({
    id: 'le-seed-dc-1',
    eventId: 'ride_post:ride-seed-dc-1',
    groupId: 'daily-commute',
    type: 'RIDE_CHARGE' as const,
    fromMemberId: 'mem-dc-1',
    fromMemberNameSnapshot: 'Shubham',
    toMemberId: 'mem-dc-2',
    toMemberNameSnapshot: 'Rohan',
    amountPaise: 3000,
    referenceId: 'ride-seed-dc-1',
    idempotencyKey: 'ride_charge:ride-seed-dc-1:mem-dc-1',
    createdAtIso: SEED_NOW_DC,
  }),
  Object.freeze({
    id: 'le-seed-dc-2',
    eventId: 'ride_post:ride-seed-dc-1',
    groupId: 'daily-commute',
    type: 'RIDE_CHARGE' as const,
    fromMemberId: 'mem-dc-3',
    fromMemberNameSnapshot: 'Ananya',
    toMemberId: 'mem-dc-2',
    toMemberNameSnapshot: 'Rohan',
    amountPaise: 3000,
    referenceId: 'ride-seed-dc-1',
    idempotencyKey: 'ride_charge:ride-seed-dc-1:mem-dc-3',
    createdAtIso: SEED_NOW_DC,
  }),
  // SETTLEMENT_CONFIRMED: Shubham pays Rohan ₹30
  Object.freeze({
    id: 'le-seed-dc-3',
    eventId: 'settlement_confirm:settle-seed-dc-1',
    groupId: 'daily-commute',
    type: 'SETTLEMENT_CONFIRMED' as const,
    fromMemberId: 'mem-dc-1',
    fromMemberNameSnapshot: 'Shubham',
    toMemberId: 'mem-dc-2',
    toMemberNameSnapshot: 'Rohan',
    amountPaise: 3000,
    referenceId: 'settle-seed-dc-1',
    idempotencyKey: 'confirm:settle-seed-dc-1',
    createdAtIso: SEED_NOW_DC,
  }),
];

const DC_SETTLEMENT_1: SettlementRecord = Object.freeze({
  id: 'settle-seed-dc-1',
  groupId: 'daily-commute',
  payerMemberId: 'mem-dc-1',
  payerNameSnapshot: 'Shubham',
  recipientMemberId: 'mem-dc-2',
  recipientNameSnapshot: 'Rohan',
  amountPaise: 3000,
  status: 'CONFIRMED' as const,
  allocations: [
    {
      rideId: 'ride-seed-dc-1',
      debtorMemberId: 'mem-dc-1',
      creditorMemberId: 'mem-dc-2',
      amountPaise: 3000,
    },
  ],
  reservedAllocations: [],
  createdAtIso: SEED_NOW_DC,
  resolvedAtIso: SEED_NOW_DC,
  confirmationIdempotencyKey: 'confirm:settle-seed-dc-1',
});

export const SEED_FINANCIAL_STATE_DC: FinancialState = Object.freeze({
  groupId: 'daily-commute',
  rides: [DC_RIDE_1],
  settlements: [DC_SETTLEMENT_1],
  refunds: [],
  entries: DC_ENTRIES,
});

/** Lookup by groupId. Returns undefined for unknown groups. */
export function getSeedFinancialState(groupId: string): FinancialState | undefined {
  if (groupId === 'college-friends') return SEED_FINANCIAL_STATE_CF;
  if (groupId === 'daily-commute') return SEED_FINANCIAL_STATE_DC;
  return undefined;
}

/**
 * Derives initial ActivityItem[] directly from the seed FinancialStates so
 * the Activity feed never contradicts ledger-derived balances or Ride History.
 */
export function deriveSeedActivities(
  groups: ReadonlyArray<GroupSummary>,
  members: ReadonlyArray<GroupMember>,
  financialStates: Readonly<Record<string, FinancialState>>,
): ActivityItem[] {
  const items: ActivityItem[] = [];

  for (const group of groups) {
    const state = financialStates[group.id];
    if (!state) continue;
    const currentUserId = members.find(
      (m) => m.groupId === group.id && m.isCurrentUser === true,
    )?.id;

    for (const ride of state.rides) {
      if (ride.status === 'CANCELLED') continue;
      items.push({
        id: `act-${ride.id}`,
        groupId: group.id,
        type: 'Ride added',
        detail: ride.description,
        groupName: group.name,
        timestamp: ride.dateTimeLabel,
        amountInr: Math.trunc(ride.totalPaise / 100),
        amountPaise: ride.totalPaise,
        direction: ride.paidByMemberId === currentUserId ? 'receive' : 'give',
      });
    }

    for (const settlement of state.settlements) {
      if (settlement.status !== 'CONFIRMED') continue;
      const isCurrentUserReceiver = settlement.recipientMemberId === currentUserId;
      items.push({
        id: `act-${settlement.id}`,
        groupId: group.id,
        type: 'Payment confirmed',
        detail: isCurrentUserReceiver
          ? `${settlement.payerNameSnapshot} paid you`
          : `${settlement.recipientNameSnapshot} confirmed your payment`,
        groupName: group.name,
        timestamp: settlement.createdAtIso.slice(0, 10),
        amountInr: Math.trunc(settlement.amountPaise / 100),
        amountPaise: settlement.amountPaise,
        direction: isCurrentUserReceiver ? 'receive' : 'give',
      });
    }

    for (const refund of state.refunds) {
      if (refund.status !== 'CONFIRMED') continue;
      const isCurrentUserReceiver = refund.receivingMemberId === currentUserId;
      items.push({
        id: `act-${refund.id}`,
        groupId: group.id,
        type: 'Refund confirmed',
        detail: isCurrentUserReceiver
          ? `${refund.refundingNameSnapshot} refunded you`
          : `${refund.receivingNameSnapshot} confirmed your refund`,
        groupName: group.name,
        timestamp: (refund.resolvedAtIso ?? refund.createdAtIso).slice(0, 10),
        amountInr: Math.trunc(refund.amountPaise / 100),
        amountPaise: refund.amountPaise,
        direction: isCurrentUserReceiver ? 'receive' : 'give',
      });
    }
  }

  return items;
}
