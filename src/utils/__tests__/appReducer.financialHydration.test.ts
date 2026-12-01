import { describe, expect, it } from 'vitest';
import {
  appFinancialReducer,
  createEmptyAppState,
  type AppFinancialStore,
} from '../appReducer';
import type { GroupFinancials } from '../../lib/groupService';
import type { LedgerEntry, LedgerRide } from '../../types/finance';
import type { GroupMember, GroupSummary } from '../../data/mockData';
import { computeGroupBalances } from '../ledger';
import { computeRideHistory } from '../rideHistory';
import { deriveGroupProjection, deriveHomeProjection } from '../projections';

describe('appFinancialReducer — Phase 5.6.2 SET_GROUP_FINANCIALS', () => {
  const group1: GroupSummary = {
    id: 'grp-1',
    name: 'College Commute',
    memberCount: 2,
    direction: 'receive',
    amountInr: 0,
    lastRideLabel: '',
  };

  const group2: GroupSummary = {
    id: 'grp-2',
    name: 'Weekend Trip',
    memberCount: 2,
    direction: 'receive',
    amountInr: 0,
    lastRideLabel: '',
  };

  const members: GroupMember[] = [
    {
      id: 'mem-1',
      groupId: 'grp-1',
      name: 'Shubham',
      isCurrentUser: true,
      direction: 'settled',
      amountInr: 0,
      role: 'ADMIN',
    },
    {
      id: 'mem-2',
      groupId: 'grp-1',
      name: 'Meera',
      isCurrentUser: false,
      direction: 'settled',
      amountInr: 0,
      role: 'MEMBER',
    },
    {
      id: 'mem-3',
      groupId: 'grp-2',
      name: 'Shubham',
      isCurrentUser: true,
      direction: 'settled',
      amountInr: 0,
      role: 'ADMIN',
    },
    {
      id: 'mem-4',
      groupId: 'grp-2',
      name: 'Rahul',
      isCurrentUser: false,
      direction: 'settled',
      amountInr: 0,
      role: 'MEMBER',
    },
  ];

  const initialState: AppFinancialStore = {
    ...createEmptyAppState(),
    groups: [group1, group2],
    members,
  };

  const mockRide1: LedgerRide = {
    id: 'ride-1',
    groupId: 'grp-1',
    description: 'Auto to Metro',
    dateTimeIso: '2026-11-28T10:00:00Z',
    dateTimeLabel: '28 Nov, 10:00 AM',
    totalPaise: 6000,
    paidByMemberId: 'mem-1',
    paidByNameSnapshot: 'Shubham',
    splitType: 'equal',
    shares: [
      { memberId: 'mem-1', memberNameSnapshot: 'Shubham', amountPaise: 3000 },
      { memberId: 'mem-2', memberNameSnapshot: 'Meera', amountPaise: 3000 },
    ],
    status: 'ACTIVE',
  };

  const mockEntry1: LedgerEntry = {
    id: 'le-1',
    eventId: 'ride_charge:ride-1',
    groupId: 'grp-1',
    type: 'RIDE_CHARGE',
    fromMemberId: 'mem-2',
    fromMemberNameSnapshot: 'Meera',
    toMemberId: 'mem-1',
    toMemberNameSnapshot: 'Shubham',
    amountPaise: 3000,
    referenceId: 'ride-1',
    idempotencyKey: 'charge-1',
    createdAtIso: '2026-11-28T10:00:01Z',
  };

  it('hydrates financial state successfully for a group', () => {
    const financials: GroupFinancials = {
      groupId: 'grp-1',
      rides: [mockRide1],
      entries: [mockEntry1],
    };

    const nextState = appFinancialReducer(initialState, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-1',
      financials,
    });

    expect(nextState.financialStates['grp-1']).toBeDefined();
    expect(nextState.financialStates['grp-1'].rides).toEqual([mockRide1]);
    expect(nextState.financialStates['grp-1'].entries).toEqual([mockEntry1]);
    expect(nextState.groups.find((g) => g.id === 'grp-1')?.lastRideLabel).toBe('Auto to Metro');
  });

  it('handles empty group financial data correctly without crashing', () => {
    const emptyFinancials: GroupFinancials = {
      groupId: 'grp-1',
      rides: [],
      entries: [],
    };

    const nextState = appFinancialReducer(initialState, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-1',
      financials: emptyFinancials,
    });

    expect(nextState.financialStates['grp-1'].rides).toEqual([]);
    expect(nextState.financialStates['grp-1'].entries).toEqual([]);
  });

  it('prevents cross-group data leakage when hydrating one group', () => {
    const financialsGrp1: GroupFinancials = {
      groupId: 'grp-1',
      rides: [mockRide1],
      entries: [mockEntry1],
    };

    const stateAfterGrp1 = appFinancialReducer(initialState, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-1',
      financials: financialsGrp1,
    });

    // Group 2 should remain empty and unpolluted
    expect(stateAfterGrp1.financialStates['grp-2']).toBeUndefined();

    const financialsGrp2: GroupFinancials = {
      groupId: 'grp-2',
      rides: [],
      entries: [],
    };

    const stateAfterGrp2 = appFinancialReducer(stateAfterGrp1, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-2',
      financials: financialsGrp2,
    });

    // Group 1 still has its ride and entry
    expect(stateAfterGrp2.financialStates['grp-1'].rides).toEqual([mockRide1]);
    expect(stateAfterGrp2.financialStates['grp-2'].rides).toEqual([]);
  });

  it('clears all financial states on CLEAR_USER_DATA', () => {
    const financials: GroupFinancials = {
      groupId: 'grp-1',
      rides: [mockRide1],
      entries: [mockEntry1],
    };

    const hydratedState = appFinancialReducer(initialState, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-1',
      financials,
    });

    expect(Object.keys(hydratedState.financialStates)).toHaveLength(1);

    const clearedState = appFinancialReducer(hydratedState, {
      type: 'CLEAR_USER_DATA',
    });

    expect(clearedState.financialStates).toEqual({});
    expect(clearedState.financialStatuses).toEqual({});
    expect(clearedState.financialErrors).toEqual({});
    expect(clearedState.groups).toEqual([]);
    expect(clearedState.members).toEqual([]);
  });

  it('manages loading and error statuses distinctly', () => {
    const loadingState = appFinancialReducer(initialState, {
      type: 'START_FETCH_GROUP_FINANCIALS',
      groupId: 'grp-1',
    });
    expect(loadingState.financialStatuses['grp-1']).toBe('loading');
    expect(loadingState.financialErrors['grp-1']).toBeNull();

    const errorState = appFinancialReducer(loadingState, {
      type: 'SET_GROUP_FINANCIALS_ERROR',
      groupId: 'grp-1',
      error: 'Network timeout',
    });
    expect(errorState.financialStatuses['grp-1']).toBe('error');
    expect(errorState.financialErrors['grp-1']).toBe('Network timeout');

    const successState = appFinancialReducer(errorState, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-1',
      financials: {
        groupId: 'grp-1',
        rides: [mockRide1],
        entries: [mockEntry1],
      },
    });
    expect(successState.financialStatuses['grp-1']).toBe('success');
    expect(successState.financialErrors['grp-1']).toBeNull();
  });

  it('excludes cancelled rides from latest active ride label and normal activities', () => {
    const mockCancelledRide: LedgerRide = {
      id: 'ride-cancelled',
      groupId: 'grp-1',
      description: 'Cancelled Metro Auto',
      dateTimeIso: '2026-11-28T12:00:00Z',
      dateTimeLabel: '28 Nov, 12:00 PM',
      totalPaise: 4000,
      paidByMemberId: 'mem-1',
      paidByNameSnapshot: 'Shubham',
      splitType: 'equal',
      shares: [
        { memberId: 'mem-1', memberNameSnapshot: 'Shubham', amountPaise: 2000 },
        { memberId: 'mem-2', memberNameSnapshot: 'Meera', amountPaise: 2000 },
      ],
      status: 'CANCELLED',
    };

    // Newest ride in array is CANCELLED; older ride is ACTIVE
    const stateWithCancelled = appFinancialReducer(initialState, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-1',
      financials: {
        groupId: 'grp-1',
        rides: [mockCancelledRide, mockRide1],
        entries: [mockEntry1],
      },
    });

    // lastRideLabel should skip the cancelled ride and pick the latest ACTIVE ride
    expect(stateWithCancelled.groups.find((g) => g.id === 'grp-1')?.lastRideLabel).toBe('Auto to Metro');

    // deriveSeedActivities should not include 'Ride added' for the cancelled ride
    const groupActivities = stateWithCancelled.activities.filter((a) => a.groupId === 'grp-1');
    expect(groupActivities.some((a) => a.detail === 'Cancelled Metro Auto')).toBe(false);
    expect(groupActivities.some((a) => a.detail === 'Auto to Metro')).toBe(true);
  });

  it('clears stale/mock settlements and refunds for authenticated production groups upon hydration', () => {
    // Pre-populate initial state with local/mock settlement
    const stateWithLocalSettlement: AppFinancialStore = {
      ...initialState,
      financialStates: {
        'grp-1': {
          groupId: 'grp-1',
          rides: [],
          settlements: [
            {
              id: 'mock-settlement',
              groupId: 'grp-1',
              payerMemberId: 'mem-2',
              payerNameSnapshot: 'Meera',
              recipientMemberId: 'mem-1',
              recipientNameSnapshot: 'Shubham',
              amountPaise: 1000,
              status: 'CONFIRMED',
              paymentMethod: 'CASH',
              reportedByMemberId: 'mem-2',
              confirmationIdempotencyKey: 'idemp-mock',
              createdAtIso: '2026-11-28T10:00:00Z',
              allocations: [],
              reservedAllocations: [],
            },
          ],
          refunds: [],
          entries: [],
        },
      },
    };

    const nextState = appFinancialReducer(stateWithLocalSettlement, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-1',
      financials: {
        groupId: 'grp-1',
        rides: [mockRide1],
        entries: [mockEntry1],
      },
    });

    // For non-demo group, settlements must be wiped clean to prevent stale in-memory data
    expect(nextState.financialStates['grp-1'].settlements).toEqual([]);
    expect(nextState.financialStates['grp-1'].refunds).toEqual([]);
  });

  it('correctly calculates balances and ride history after hydration', () => {
    const financials: GroupFinancials = {
      groupId: 'grp-1',
      rides: [mockRide1],
      entries: [mockEntry1],
    };

    const hydratedState = appFinancialReducer(initialState, {
      type: 'SET_GROUP_FINANCIALS',
      groupId: 'grp-1',
      financials,
    });

    const finState = hydratedState.financialStates['grp-1'];

    // 1. computeGroupBalances
    const balances = computeGroupBalances('grp-1', members, finState.entries);
    const shubhamBalance = balances.find((b) => b.memberId === 'mem-1');
    const meeraBalance = balances.find((b) => b.memberId === 'mem-2');

    // Shubham paid ₹60 and is owed ₹30 by Meera
    expect(shubhamBalance?.netPaise).toBe(3000);
    expect(meeraBalance?.netPaise).toBe(-3000);

    // 2. computeRideHistory
    const history = computeRideHistory('grp-1', finState);
    expect(history).toHaveLength(1);
    expect(history[0].ride.id).toBe('ride-1');
    expect(history[0].debts[0].passengerId).toBe('mem-2');
    expect(history[0].debts[0].remainingDebtPaise).toBe(3000);

    // 3. deriveGroupProjection
    const groupProj = deriveGroupProjection('grp-1', finState, members);
    expect(groupProj.currentUserNetPaise).toBe(3000);
    expect(groupProj.direction).toBe('receive');
    expect(groupProj.absNetPaise).toBe(3000);

    // 4. deriveHomeProjection
    const homeProj = deriveHomeProjection(hydratedState.groups, hydratedState.financialStates, hydratedState.members);
    expect(homeProj.totalYouGetPaise).toBe(3000);
    expect(homeProj.totalYouOwePaise).toBe(0);
    expect(homeProj.getGroupCount).toBe(1);
  });
});
