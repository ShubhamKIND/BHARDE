/**
 * BHARDE Phase 4 — Application Financial State Reducer
 *
 * Pure reducer consolidating financial state, activities, and group summaries
 * so every financial action operates atomically against the latest state.
 * Independent of React.
 */

import {
  MOCK_GROUP_MEMBERS,
  MOCK_GROUPS,
  type ActivityItem,
  type GroupMember,
  type GroupSection,
  type GroupSummary,
  type NavSection,
} from '../data/mockData';
import {
  deriveSeedActivities,
  getSeedFinancialState,
} from '../data/seedFinancialState';
import type {
  FinancialState,
  PaymentMethod,
  PaymentNotification,
  SettlementAllocation,
} from '../types/finance';
import {
  applyConfirmPaymentReport,
  applyConfirmRefund,
  applyConfirmSettlement,
  applyCreatePendingRefund,
  applyCreatePendingSettlement,
  applyRejectPaymentReport,
  applyRejectRefund,
  applyRejectSettlement,
  applyReportOfflinePayment,
  applyRideCancellation,
  applyRideOperation,
  createEmptyFinancialState,
} from './coordinator';
import type {
  CreatePendingRefundInput,
  CreatePendingSettlementInput,
} from './ledger';
import type { CreateRidePayload } from './ride';
import type { GroupFinancials } from '../lib/groupService';
import type { PendingRideSubmission } from './pendingSubmissions';
export type { PendingRideSubmission } from './pendingSubmissions';
import type { PendingPaymentSubmission } from './pendingPaymentSubmissions';
export type { PendingPaymentSubmission } from './pendingPaymentSubmissions';

export interface AddRideModalState {
  readonly isOpen: boolean;
  readonly initialGroupId: string | null;
  readonly instanceKey: number;
}

export type FinancialLoadingStatus = 'idle' | 'loading' | 'success' | 'error';

export interface AppFinancialStore {
  readonly groups: ReadonlyArray<GroupSummary>;
  /**
   * Active members for all visible groups, keyed by groupId via GroupMember.groupId.
   * Populated from real Supabase reads (Phase 5.5.2); starts empty in production.
   */
  readonly members: ReadonlyArray<GroupMember>;
  readonly activities: ReadonlyArray<ActivityItem>;
  readonly financialStates: Readonly<Record<string, FinancialState>>;
  readonly financialStatuses: Readonly<Record<string, FinancialLoadingStatus>>;
  readonly financialErrors: Readonly<Record<string, string | null>>;
  readonly notifications: ReadonlyArray<PaymentNotification>;
  readonly lastError: string | null;
  readonly pendingRideSubmission: PendingRideSubmission | null;
  readonly pendingPaymentSubmission: PendingPaymentSubmission | null;
  readonly addRideModal: AddRideModalState;
  readonly activeSection: NavSection;
  readonly selectedGroupId: string | null;
  readonly groupSection: GroupSection;
}

export type AppFinancialAction =
  | {
      readonly type: 'OPEN_ADD_RIDE';
      readonly initialGroupId: string | null;
    }
  | {
      readonly type: 'CLOSE_ADD_RIDE';
    }
  | {
      readonly type: 'CLEAR_ERROR';
    }
  | {
      readonly type: 'SET_ERROR';
      readonly error: string | null;
    }
  | {
      readonly type: 'SET_PENDING_RIDE_SUBMISSION';
      readonly submission: PendingRideSubmission;
    }
  | {
      readonly type: 'CLEAR_PENDING_RIDE_SUBMISSION';
    }
  | {
      readonly type: 'SET_PENDING_PAYMENT_SUBMISSION';
      readonly submission: PendingPaymentSubmission;
    }
  | {
      readonly type: 'CLEAR_PENDING_PAYMENT_SUBMISSION';
    }
  | {
      readonly type: 'SELECT_NAV';
      readonly section: NavSection;
    }
  | {
      readonly type: 'SELECT_GROUP';
      readonly groupId: string | null;
    }
  | {
      readonly type: 'SELECT_GROUP_SECTION';
      readonly section: GroupSection;
    }
  | {
      /**
       * Phase 5.5.2: Replace the groups list with data from Supabase.
       * Member counts are already embedded in the summaries.
       */
      readonly type: 'SET_GROUPS';
      readonly groups: ReadonlyArray<GroupSummary>;
    }
  | {
      /**
       * Phase 5.5.2: Replace the members list with active members from Supabase.
       * isCurrentUser is pre-computed by groupService before dispatching.
       */
      readonly type: 'SET_MEMBERS';
      readonly members: ReadonlyArray<GroupMember>;
    }
  | {
      /**
       * Phase 5.5.2: Clear all groups, members, activities, and financial state
       * on sign-out or when switching authenticated users.
       */
      readonly type: 'CLEAR_USER_DATA';
    }
  | {
      /**
       * Phase 5.6.2 remediation: Start loading financials for a group.
       */
      readonly type: 'START_FETCH_GROUP_FINANCIALS';
      readonly groupId: string;
    }
  | {
      /**
       * Phase 5.6.2: Hydrate real financial state (rides + ledger entries) from Supabase.
       */
      readonly type: 'SET_GROUP_FINANCIALS';
      readonly groupId: string;
      readonly financials: GroupFinancials;
    }
  | {
      /**
       * Phase 5.6.2 remediation: Record error when fetching financials for a group fails.
       */
      readonly type: 'SET_GROUP_FINANCIALS_ERROR';
      readonly groupId: string;
      readonly error: string;
    }
  | {
      readonly type: 'ADD_RIDE';
      readonly payload: CreateRidePayload;
      readonly nowIso?: string;
      readonly members?: ReadonlyArray<GroupMember>;
    }
  | {
      readonly type: 'CANCEL_RIDE';
      readonly groupId: string;
      readonly rideId: string;
      readonly nowIso?: string;
    }
  | {
      readonly type: 'CREATE_PENDING_SETTLEMENT';
      readonly input: CreatePendingSettlementInput;
      readonly nowIso?: string;
      readonly members?: ReadonlyArray<GroupMember>;
    }
  | {
      readonly type: 'CONFIRM_SETTLEMENT';
      readonly groupId: string;
      readonly settlementId: string;
      readonly nowIso?: string;
      readonly members?: ReadonlyArray<GroupMember>;
    }
  | {
      readonly type: 'REJECT_SETTLEMENT';
      readonly groupId: string;
      readonly settlementId: string;
      readonly nowIso?: string;
    }
  | {
      readonly type: 'CREATE_PENDING_REFUND';
      readonly input: CreatePendingRefundInput;
      readonly nowIso?: string;
      readonly members?: ReadonlyArray<GroupMember>;
    }
  | {
      readonly type: 'CONFIRM_REFUND';
      readonly groupId: string;
      readonly refundId: string;
      readonly nowIso?: string;
      readonly members?: ReadonlyArray<GroupMember>;
    }
  | {
      readonly type: 'REJECT_REFUND';
      readonly groupId: string;
      readonly refundId: string;
      readonly nowIso?: string;
    }
  | {
      readonly type: 'REPORT_PAYMENT';
      readonly groupId: string;
      readonly payerMemberId: string;
      readonly recipientMemberId: string;
      readonly amountPaise: number;
      readonly paymentMethod: PaymentMethod;
      readonly note?: string;
      readonly recipientUpiId?: string;
      readonly allocations?: ReadonlyArray<SettlementAllocation>;
      readonly nowIso?: string;
      readonly members?: ReadonlyArray<GroupMember>;
    }
  | {
      readonly type: 'CONFIRM_PAYMENT';
      readonly groupId: string;
      readonly settlementId: string;
      readonly actorMemberId: string;
      readonly nowIso?: string;
      readonly members?: ReadonlyArray<GroupMember>;
    }
  | {
      readonly type: 'REJECT_PAYMENT';
      readonly groupId: string;
      readonly settlementId: string;
      readonly actorMemberId: string;
      readonly nowIso?: string;
    };

/**
 * Production initial state: starts with strictly empty groups, members, and financial records.
 * Real groups and members are loaded from Supabase upon authentication.
 */
export function createEmptyAppState(): AppFinancialStore {
  return {
    groups: [],
    members: [],
    activities: [],
    financialStates: {},
    financialStatuses: {},
    financialErrors: {},
    notifications: [],
    lastError: null,
    pendingRideSubmission: null,
    pendingPaymentSubmission: null,
    addRideModal: {
      isOpen: false,
      initialGroupId: null,
      instanceKey: 0,
    },
    activeSection: 'home',
    selectedGroupId: null,
    groupSection: 'overview',
  };
}

/**
 * Initial state factory. Defaults to seeded mock state for tests; pass seed=false for empty production state.
 */
export function createInitialAppState(seed = true): AppFinancialStore {
  if (!seed) {
    return createEmptyAppState();
  }

  const financialStates: Record<string, FinancialState> = {};
  const financialStatuses: Record<string, FinancialLoadingStatus> = {};
  const financialErrors: Record<string, string | null> = {};
  for (const group of MOCK_GROUPS) {
    financialStates[group.id] =
      getSeedFinancialState(group.id) ?? createEmptyFinancialState(group.id);
    financialStatuses[group.id] = 'success';
    financialErrors[group.id] = null;
  }

  return {
    groups: MOCK_GROUPS,
    members: MOCK_GROUP_MEMBERS,
    activities: deriveSeedActivities(
      MOCK_GROUPS,
      MOCK_GROUP_MEMBERS,
      financialStates,
    ),
    financialStates,
    financialStatuses,
    financialErrors,
    notifications: [],
    lastError: null,
    pendingRideSubmission: null,
    pendingPaymentSubmission: null,
    addRideModal: {
      isOpen: false,
      initialGroupId: null,
      instanceKey: 0,
    },
    activeSection: 'home',
    selectedGroupId: null,
    groupSection: 'overview',
  };
}

export function appFinancialReducer(
  state: AppFinancialStore,
  action: AppFinancialAction,
): AppFinancialStore {
  switch (action.type) {
    case 'OPEN_ADD_RIDE':
      return {
        ...state,
        lastError: null,
        addRideModal: {
          isOpen: true,
          initialGroupId: action.initialGroupId,
          instanceKey: state.addRideModal.instanceKey + 1,
        },
      };

    case 'CLOSE_ADD_RIDE':
      return {
        ...state,
        lastError: null,
        addRideModal: {
          ...state.addRideModal,
          isOpen: false,
        },
      };

    case 'CLEAR_ERROR':
      return {
        ...state,
        lastError: null,
      };

    case 'SET_ERROR':
      return {
        ...state,
        lastError: action.error,
      };

    case 'SET_PENDING_RIDE_SUBMISSION':
      return {
        ...state,
        pendingRideSubmission: action.submission,
        lastError: action.submission.error,
      };

    case 'CLEAR_PENDING_RIDE_SUBMISSION':
      return {
        ...state,
        pendingRideSubmission: null,
      };

    case 'SET_PENDING_PAYMENT_SUBMISSION':
      return {
        ...state,
        pendingPaymentSubmission: action.submission,
        lastError: action.submission.error,
      };

    case 'CLEAR_PENDING_PAYMENT_SUBMISSION':
      return {
        ...state,
        pendingPaymentSubmission: null,
      };

    case 'SELECT_NAV':
      return {
        ...state,
        activeSection: action.section,
        selectedGroupId:
          action.section === 'home' ? null : state.selectedGroupId,
      };

    case 'SELECT_GROUP':
      return {
        ...state,
        selectedGroupId: action.groupId,
        groupSection: action.groupId ? 'overview' : state.groupSection,
        activeSection: 'home',
      };

    case 'SELECT_GROUP_SECTION':
      return {
        ...state,
        groupSection: action.section,
      };

    case 'SET_GROUPS':
      return {
        ...state,
        groups: action.groups,
      };

    case 'SET_MEMBERS':
      return {
        ...state,
        members: action.members,
      };

    case 'CLEAR_USER_DATA':
      return {
        ...state,
        groups: [],
        members: [],
        selectedGroupId: null,
        activities: [],
        financialStates: {},
        financialStatuses: {},
        financialErrors: {},
        notifications: [],
        lastError: null,
        pendingRideSubmission: null,
        pendingPaymentSubmission: null,
        addRideModal: {
          ...state.addRideModal,
          isOpen: false,
        },
      };

    case 'START_FETCH_GROUP_FINANCIALS': {
      return {
        ...state,
        financialStatuses: {
          ...state.financialStatuses,
          [action.groupId]: 'loading',
        },
        financialErrors: {
          ...state.financialErrors,
          [action.groupId]: null,
        },
      };
    }

    case 'SET_GROUP_FINANCIALS_ERROR': {
      return {
        ...state,
        financialStatuses: {
          ...state.financialStatuses,
          [action.groupId]: 'error',
        },
        financialErrors: {
          ...state.financialErrors,
          [action.groupId]: action.error,
        },
      };
    }

    case 'SET_GROUP_FINANCIALS': {
      // Seeded fixture groups (college-friends, daily-commute) keep in-memory
      // settlements when tests hydrate rides. Production group ids are UUIDs
      // and always replace settlements, refunds, and notifications from Supabase.
      const isDemoGroup = MOCK_GROUPS.some((g) => g.id === action.groupId);
      const existing =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const nextFinancialState: FinancialState = {
        ...existing,
        groupId: action.groupId,
        rides: action.financials.rides,
        entries: action.financials.entries,
        settlements: isDemoGroup
          ? existing.settlements
          : (action.financials.settlements ?? []),
        refunds: isDemoGroup
          ? existing.refunds
          : (action.financials.refunds ?? []),
      };

      const nextFinancialStates = {
        ...state.financialStates,
        [action.groupId]: nextFinancialState,
      };

      const latestActiveRide = action.financials.rides.find(
        (r) => r.status === 'ACTIVE',
      );

      const targetGroup = state.groups.find((g) => g.id === action.groupId);
      const groupName = targetGroup?.name ?? '';

      // Hydrate payment notifications from production backend for this group
      let nextNotifications = state.notifications;
      if (!isDemoGroup && action.financials.notifications) {
        const otherGroupNotifications = state.notifications.filter(
          (n) => n.groupId !== action.groupId,
        );
        const groupNotificationsWithNames = action.financials.notifications.map(
          (n) => ({
            ...n,
            groupName: groupName || n.groupName,
          }),
        );
        nextNotifications = [
          ...groupNotificationsWithNames,
          ...otherGroupNotifications,
        ];
      }

      return {
        ...state,
        groups: state.groups.map((g) =>
          g.id === action.groupId
            ? {
                ...g,
                lastRideLabel: latestActiveRide ? latestActiveRide.description : '',
              }
            : g,
        ),
        financialStates: nextFinancialStates,
        financialStatuses: {
          ...state.financialStatuses,
          [action.groupId]: 'success',
        },
        financialErrors: {
          ...state.financialErrors,
          [action.groupId]: null,
        },
        notifications: nextNotifications,
        activities: deriveSeedActivities(
          state.groups,
          state.members,
          nextFinancialStates,
        ),
      };
    }
  }

  const nowIso = action.nowIso ?? new Date().toISOString();

  switch (action.type) {
    case 'ADD_RIDE': {
      const members = action.members ?? state.members;
      const currentGroupState =
        state.financialStates[action.payload.groupId] ??
        createEmptyFinancialState(action.payload.groupId);

      const result = applyRideOperation(
        action.payload,
        currentGroupState,
        state.groups,
        members,
        nowIso,
      );

      if (!result.success) {
        return {
          ...state,
          lastError:
            'Unable to save this ride. Please check the selected group, fare, and passenger shares and try again.',
        };
      }

      const { state: nextGroupState, ledgerRide, activity } = result.value;

      return {
        ...state,
        groups: state.groups.map((group) =>
          group.id === action.payload.groupId
            ? { ...group, lastRideLabel: ledgerRide.description }
            : group,
        ),
        activities: [activity, ...state.activities],
        financialStates: {
          ...state.financialStates,
          [action.payload.groupId]: nextGroupState,
        },
        addRideModal: {
          ...state.addRideModal,
          isOpen: false,
        },
        activeSection: 'home',
        selectedGroupId: action.payload.groupId,
        groupSection: 'rides',
        lastError: null,
      };
    }

    case 'CANCEL_RIDE': {
      const currentGroupState =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const result = applyRideCancellation(
        action.rideId,
        currentGroupState,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      const rejectedSetIds = new Set(result.value.autoRejectedSettlementIds);
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.groupId]: result.value.state,
        },
        notifications: state.notifications.map((n) =>
          n.settlementId && rejectedSetIds.has(n.settlementId)
            ? { ...n, status: 'REJECTED', resolvedAtIso: nowIso }
            : n,
        ),
        lastError: null,
      };
    }

    case 'CREATE_PENDING_SETTLEMENT': {
      const members = action.members ?? state.members;
      const currentGroupState =
        state.financialStates[action.input.groupId] ??
        createEmptyFinancialState(action.input.groupId);
      const result = applyCreatePendingSettlement(
        action.input,
        currentGroupState,
        members,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.input.groupId]: result.value.state,
        },
        lastError: null,
      };
    }

    case 'CONFIRM_SETTLEMENT': {
      const members = action.members ?? state.members;
      const currentGroupState =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const result = applyConfirmSettlement(
        action.settlementId,
        currentGroupState,
        members,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.groupId]: result.value.state,
        },
        lastError: null,
      };
    }

    case 'REJECT_SETTLEMENT': {
      const currentGroupState =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const result = applyRejectSettlement(
        action.settlementId,
        currentGroupState,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.groupId]: result.value.state,
        },
        lastError: null,
      };
    }

    case 'CREATE_PENDING_REFUND': {
      const members = action.members ?? state.members;
      const currentGroupState =
        state.financialStates[action.input.groupId] ??
        createEmptyFinancialState(action.input.groupId);
      const result = applyCreatePendingRefund(
        action.input,
        currentGroupState,
        members,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.input.groupId]: result.value.state,
        },
        lastError: null,
      };
    }

    case 'CONFIRM_REFUND': {
      const members = action.members ?? state.members;
      const currentGroupState =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const result = applyConfirmRefund(
        action.refundId,
        currentGroupState,
        nowIso,
        members,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.groupId]: result.value.state,
        },
        lastError: null,
      };
    }

    case 'REJECT_REFUND': {
      const currentGroupState =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const result = applyRejectRefund(
        action.refundId,
        currentGroupState,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.groupId]: result.value.state,
        },
        lastError: null,
      };
    }

    case 'REPORT_PAYMENT': {
      const members = action.members ?? state.members;
      const currentGroupState =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const result = applyReportOfflinePayment(
        {
          groupId: action.groupId,
          payerMemberId: action.payerMemberId,
          recipientMemberId: action.recipientMemberId,
          amountPaise: action.amountPaise,
          paymentMethod: action.paymentMethod,
          note: action.note,
          recipientUpiId: action.recipientUpiId,
          allocations: action.allocations,
        },
        currentGroupState,
        state.groups,
        members,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.groupId]: result.value.state,
        },
        notifications: [result.value.notification, ...state.notifications],
        lastError: null,
      };
    }

    case 'CONFIRM_PAYMENT': {
      const members = action.members ?? state.members;
      const currentGroupState =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const result = applyConfirmPaymentReport(
        action.settlementId,
        action.actorMemberId,
        currentGroupState,
        state.groups,
        members,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      const nextActivities = result.value.activity
        ? [result.value.activity, ...state.activities]
        : state.activities;
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.groupId]: result.value.state,
        },
        activities: nextActivities,
        notifications: state.notifications.map((n) =>
          n.kind !== 'REFUND' && n.settlementId === action.settlementId
            ? { ...n, status: 'CONFIRMED', resolvedAtIso: nowIso }
            : n,
        ),
        lastError: null,
      };
    }

    case 'REJECT_PAYMENT': {
      const currentGroupState =
        state.financialStates[action.groupId] ??
        createEmptyFinancialState(action.groupId);
      const result = applyRejectPaymentReport(
        action.settlementId,
        action.actorMemberId,
        currentGroupState,
        state.groups,
        nowIso,
      );
      if (!result.success) {
        return { ...state, lastError: result.error };
      }
      return {
        ...state,
        financialStates: {
          ...state.financialStates,
          [action.groupId]: result.value.state,
        },
        activities: [result.value.activity, ...state.activities],
        notifications: state.notifications.map((n) =>
          n.kind !== 'REFUND' && n.settlementId === action.settlementId
            ? { ...n, status: 'REJECTED', resolvedAtIso: nowIso }
            : n,
        ),
        lastError: null,
      };
    }
  }
}
