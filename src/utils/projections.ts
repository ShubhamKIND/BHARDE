/**
 * BHARDE Phase 4 — Ledger-Derived UI Projections
 *
 * Pure functions that derive Home dashboard, Group Workspace, Settlements,
 * Smart Settlement, and Ride History views strictly from FinancialState.
 */

import type { GroupMember, GroupSummary } from '../data/mockData';
import type {
  FinancialState,
  MemberBalance,
  RideHistoryItem,
  SettlementRecord,
  SmartSettlementSuggestion,
} from '../types/finance';
import { computeAvailableRideDebts, computeGroupBalances } from './ledger';
import { computeRideHistory } from './rideHistory';
import { computeSmartSettlements } from './smartSettlement';

export type BalanceDirection = 'give' | 'receive' | 'settled';

export interface OutstandingDebtSummary {
  readonly debtorMemberId: string;
  readonly debtorDisplayName: string;
  readonly creditorMemberId: string;
  readonly creditorDisplayName: string;
  readonly availablePaise: number;
  readonly confirmedPaidPaise: number;
  readonly pendingReservedPaise: number;
}

export interface GroupProjection {
  readonly groupId: string;
  readonly memberBalances: ReadonlyArray<MemberBalance>;
  readonly currentUserNetPaise: number;
  readonly direction: BalanceDirection;
  readonly absNetPaise: number;
  readonly totalMembersOwePaise: number;
  readonly totalMembersReceivePaise: number;
  readonly smartSettlements: ReadonlyArray<SmartSettlementSuggestion>;
  readonly rideHistory: ReadonlyArray<RideHistoryItem>;
  readonly settlements: ReadonlyArray<SettlementRecord>;
  readonly outstandingDebts: ReadonlyArray<OutstandingDebtSummary>;
}

export interface HomeProjection {
  readonly totalYouOwePaise: number;
  readonly totalYouGetPaise: number;
  readonly oweGroupCount: number;
  readonly getGroupCount: number;
  readonly groupProjections: Readonly<Record<string, GroupProjection>>;
}

export function deriveGroupProjection(
  groupId: string,
  financialState: FinancialState,
  members: ReadonlyArray<GroupMember>,
): GroupProjection {
  const memberBalances = computeGroupBalances(
    groupId,
    members,
    financialState.entries,
  );
  const currentUserMember = members.find(
    (m) => m.groupId === groupId && m.isCurrentUser === true,
  );
  const currentUserNetPaise =
    memberBalances.find((b) => b.memberId === currentUserMember?.id)?.netPaise ??
    0;

  const direction: BalanceDirection =
    currentUserNetPaise > 0
      ? 'receive'
      : currentUserNetPaise < 0
        ? 'give'
        : 'settled';

  const totalMembersOwePaise = memberBalances
    .filter((b) => b.netPaise < 0)
    .reduce((sum, b) => sum + -b.netPaise, 0);

  const totalMembersReceivePaise = memberBalances
    .filter((b) => b.netPaise > 0)
    .reduce((sum, b) => sum + b.netPaise, 0);

  const smartSettlements = computeSmartSettlements(memberBalances);
  const rideHistory = computeRideHistory(groupId, financialState);

  const memberNameMap = new Map(
    members.filter((m) => m.groupId === groupId).map((m) => [m.id, m.name]),
  );
  const rideDebts = computeAvailableRideDebts(
    groupId,
    financialState.rides,
    financialState.settlements,
    financialState.entries,
  );
  const debtSummaryMap = new Map<string, OutstandingDebtSummary>();
  for (const d of rideDebts) {
    if (
      d.availablePaise === 0 &&
      d.pendingReservedPaise === 0
    ) {
      continue;
    }
    const key = `${d.debtorMemberId}:${d.creditorMemberId}`;
    const prev = debtSummaryMap.get(key);
    debtSummaryMap.set(
      key,
      Object.freeze<OutstandingDebtSummary>({
        debtorMemberId: d.debtorMemberId,
        debtorDisplayName: memberNameMap.get(d.debtorMemberId) ?? d.debtorMemberId,
        creditorMemberId: d.creditorMemberId,
        creditorDisplayName:
          memberNameMap.get(d.creditorMemberId) ?? d.creditorMemberId,
        availablePaise: (prev?.availablePaise ?? 0) + d.availablePaise,
        confirmedPaidPaise:
          (prev?.confirmedPaidPaise ?? 0) + d.confirmedPaidPaise,
        pendingReservedPaise:
          (prev?.pendingReservedPaise ?? 0) + d.pendingReservedPaise,
      }),
    );
  }
  const outstandingDebts = Array.from(debtSummaryMap.values()).filter(
    (d) => d.availablePaise > 0 || d.pendingReservedPaise > 0,
  );

  return Object.freeze<GroupProjection>({
    groupId,
    memberBalances,
    currentUserNetPaise,
    direction,
    absNetPaise: Math.abs(currentUserNetPaise),
    totalMembersOwePaise,
    totalMembersReceivePaise,
    smartSettlements,
    rideHistory,
    settlements: financialState.settlements,
    outstandingDebts,
  });
}

export function deriveHomeProjection(
  groups: ReadonlyArray<GroupSummary>,
  financialStates: Readonly<Record<string, FinancialState>>,
  members: ReadonlyArray<GroupMember>,
): HomeProjection {
  const groupProjections: Record<string, GroupProjection> = {};
  let totalYouOwePaise = 0;
  let totalYouGetPaise = 0;
  let oweGroupCount = 0;
  let getGroupCount = 0;

  for (const group of groups) {
    const state: FinancialState = financialStates[group.id] ?? {
      groupId: group.id,
      rides: [],
      settlements: [],
      refunds: [],
      entries: [],
    };
    const projection = deriveGroupProjection(group.id, state, members);
    groupProjections[group.id] = projection;

    if (projection.currentUserNetPaise < 0) {
      totalYouOwePaise += -projection.currentUserNetPaise;
      oweGroupCount += 1;
    } else if (projection.currentUserNetPaise > 0) {
      totalYouGetPaise += projection.currentUserNetPaise;
      getGroupCount += 1;
    }
  }

  return Object.freeze<HomeProjection>({
    totalYouOwePaise,
    totalYouGetPaise,
    oweGroupCount,
    getGroupCount,
    groupProjections,
  });
}
