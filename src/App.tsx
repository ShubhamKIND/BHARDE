import { useReducer, useEffect, useState, useCallback, useRef, type ReactNode } from 'react';
import './App.css';
import { AddRideModal, type NewRidePayload } from './components/AddRideModal';
import type { ReportPaymentFormPayload } from './components/RecordPaymentModal';
import type { ReportRefundFormPayload } from './components/ReportRefundModal';
import { GroupWorkspace } from './components/GroupWorkspace';
import { HomeScreen } from './components/HomeScreen';
import {
  ActivityIcon,
  HomeIcon,
  PlusIcon,
  ProfileIcon,
} from './components/Icons';
import { SectionPlaceholder } from './components/SectionPlaceholder';
import { GoogleAuthScreen } from './components/auth/GoogleAuthScreen';
import { ProfileOnboarding } from './components/auth/ProfileOnboarding';
import { ProfileScreen } from './components/profile/ProfileScreen';
import { useAuth } from './context/AuthContext';
import { useOAuthReturn } from './hooks/useOAuthReturn';
import { useGroups } from './hooks/useGroups';
import {
  createGroup,
  GroupMembersUnavailableError,
  GroupReadError,
  joinGroup,
  type CreateGroupResult,
  type GroupsWithMembers,
  leaveGroup,
  removeGroupMember,
  changeMemberRole,
  fetchGroupFinancials,
  createRide,
  cancelRide,
  reportPayment,
  confirmPayment,
  rejectPayment,
  reportRefund,
  confirmRefund,
  rejectRefund,
  generateIdempotencyKey,
} from './lib/groupService';
import { supabase } from './lib/supabase';
import {
  NAV_ITEMS,
  formatInr,
  type ActivityItem,
  type GroupSection,
  type NavSection,
} from './data/mockData';
import {
  appFinancialReducer,
  createEmptyAppState,
  type FinancialLoadingStatus,
} from './utils/appReducer';
import { createEmptyFinancialState } from './utils/coordinator';
import {
  deriveGroupProjection,
  deriveHomeProjection,
} from './utils/projections';
import { formatPaiseToInr } from './utils/money';
import type { GroupsStatus } from './hooks/useGroups';
import {
  computeAvailableRideDebts,
} from './utils/ledger';
import {
  proposeOldestFirstAllocations,
} from './utils/rideHistory';
import {
  loadPendingRideSubmission,
  savePendingRideSubmission,
  clearPendingRideSubmission,
  type PendingRideSubmission,
} from './utils/pendingSubmissions';
import {
  hasPendingPaymentSubmission,
  loadPendingPaymentSubmission,
  savePendingPaymentSubmission,
  clearPendingPaymentSubmission,
  type PendingPaymentSubmission,
} from './utils/pendingPaymentSubmissions';
import {
  PaymentTabLockError,
  withPaymentSubmissionLock,
} from './utils/paymentTabLock';
import { App as CapApp } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import {
  loadPendingUpiIntent,
  clearPendingUpiIntent,
  type PendingUpiIntent,
} from './utils/pendingUpiIntents';

/** Returns true when the profile needs onboarding (no usable display name set). */
function needsOnboarding(displayName: string | null | undefined): boolean {
  if (!displayName) return true;
  const trimmed = displayName.trim();
  return trimmed.length === 0 || trimmed === 'Member';
}

const SECTION_ICONS: Record<NavSection, ReactNode> = {
  home: <HomeIcon className="h-5 w-5" />,
  activity: <ActivityIcon className="h-5 w-5" />,
  profile: <ProfileIcon className="h-5 w-5" />,
};

function App() {
  const {
    session,
    user,
    profile,
    profileStatus,
    isLoading,
    error: authError,
    signOut,
    refreshProfile,
  } = useAuth();

  const { notice: oauthNotice, dismissNotice: dismissOAuthNotice } = useOAuthReturn({
    isAuthLoading: isLoading,
    currentUserId: user?.id ?? null,
  });

  // Phase 4: single consolidated reducer for financial state, modal state, and navigation.
  // Phase 5.5.2: production initial state starts empty (no mock data leakage).
  const [appState, dispatch] = useReducer(
    appFinancialReducer,
    undefined,
    createEmptyAppState,
  );

  const currentUserId = user?.id ?? null;
  const [prevUserId, setPrevUserId] = useState<string | null>(currentUserId);

  // Synchronously adjust reducer state during render when auth identity changes or signs out.
  // React aborts the current render before any child components receive stale state and
  // immediately restarts rendering with clean empty state.
  if (prevUserId !== currentUserId) {
    setPrevUserId(currentUserId);
    dispatch({ type: 'CLEAR_USER_DATA' });
  }

  // Phase 5.6.3: Restore persisted durable pending submission across reloads/restarts
  useEffect(() => {
    if (!currentUserId) return;
    const persisted = loadPendingRideSubmission(currentUserId);
    if (persisted) {
      dispatch({
        type: 'SET_PENDING_RIDE_SUBMISSION',
        submission: persisted,
      });
    }
  }, [currentUserId]);

  // Phase 5.6.5 Remediation: Restore persisted durable pending payment submission across reloads/restarts
  useEffect(() => {
    if (!currentUserId) return;
    const persisted = loadPendingPaymentSubmission(currentUserId);
    if (persisted) {
      dispatch({
        type: 'SET_PENDING_PAYMENT_SUBMISSION',
        submission: persisted,
      });
    }
  }, [currentUserId]);

  // Phase 3: Track authenticated user for pending UPI intent and synchronize at render time
  const [prevIntentUserId, setPrevIntentUserId] = useState<string | null>(currentUserId);
  const [pendingUpiIntent, setPendingUpiIntent] = useState<PendingUpiIntent | null>(() =>
    currentUserId ? loadPendingUpiIntent(currentUserId) : null,
  );

  // Synchronously adjust pending UPI intent state during render when auth identity resolves,
  // changes, or signs out. This eliminates any delayed appearance on cold boot or process restart.
  if (prevIntentUserId !== currentUserId) {
    setPrevIntentUserId(currentUserId);
    setPendingUpiIntent(currentUserId ? loadPendingUpiIntent(currentUserId) : null);
  }

  const handleIntentLaunched = (intent: PendingUpiIntent) => {
    setPendingUpiIntent(intent);
  };

  const handleIntentCleared = () => {
    setPendingUpiIntent(null);
  };

  const handleResolvePendingUpiIntentYes = async (intent: PendingUpiIntent) => {
    if (!currentUserId) return;
    clearPendingUpiIntent(currentUserId);
    setPendingUpiIntent(null);
    await handleReportPayment({
      groupId: intent.groupId,
      payerMemberId: intent.debtorMemberId,
      recipientMemberId: intent.creditorMemberId,
      amountPaise: intent.amountPaise,
      paymentMethod: 'MANUAL_UPI',
      note: 'Paid via UPI app',
    });
  };

  const handleResolvePendingUpiIntentNo = () => {
    if (!currentUserId) return;
    clearPendingUpiIntent(currentUserId);
    setPendingUpiIntent(null);
  };

  // Phase 5.5.2: Real group + member reads from Supabase.
  // useGroups only fetches when user?.id is present (after sign-in).
  const {
    status: groupsStatus,
    groups: realGroups,
    members: realMembers,
    error: groupsError,
    retry: retryGroups,
    refresh: refreshGroups,
  } = useGroups(currentUserId);

  const createdMembershipIsConfirmed = (
    fresh: GroupsWithMembers,
    created: CreateGroupResult,
  ) =>
    fresh.members.some(
      (member) =>
        member.groupId === created.groupId &&
        member.id === created.memberId &&
        member.isCurrentUser === true &&
        member.role === 'ADMIN',
    );

  // Reload groups and members only. Does not call rpc_create_group.
  const handleRetryCreatedGroupLoad = async (created: CreateGroupResult) => {
    let fresh: GroupsWithMembers;
    try {
      fresh = await refreshGroups();
    } catch (err: unknown) {
      throw new GroupMembersUnavailableError(created, err);
    }
    if (!createdMembershipIsConfirmed(fresh, created)) {
      throw new GroupMembersUnavailableError(
        created,
        new GroupReadError(
          'group_members',
          'unknown',
          'Failed to load group members: the creator membership was not returned.',
        ),
      );
    }
    dispatch({ type: 'SET_GROUPS', groups: fresh.groups });
    dispatch({ type: 'SET_MEMBERS', members: fresh.members });
  };

  // Phase 5.5.3: Create a new group via RPC, then confirm the creator membership by reading it back.
  const handleCreateGroup = async (
    name: string,
    description?: string,
    idempotencyKey?: string,
  ) => {
    const result = await createGroup(supabase, { name, description, idempotencyKey });
    await handleRetryCreatedGroupLoad(result);
    return result;
  };

  // Phase 5.5.4: Join a group via invite code then refresh real data into the reducer.
  const handleJoinGroup = async (
    inviteCode: string,
    idempotencyKey?: string,
  ) => {
    const result = await joinGroup(supabase, { inviteCode, idempotencyKey });
    try {
      const fresh = await refreshGroups();
      dispatch({ type: 'SET_GROUPS', groups: fresh.groups });
      dispatch({ type: 'SET_MEMBERS', members: fresh.members });
    } catch {
      // Joining succeeded on the server, but refreshing the groups list failed.
      // useGroups has already transitioned to 'error' status with an error message
      // and a Retry button. Do not rethrow, so the UI correctly reports the group
      // as successfully joined.
    }
    return result;
  };

  // Phase 5.5.6: Leave group, clear selected group, return to Home, and refresh.
  const handleLeaveGroup = async (
    groupId: string,
    idempotencyKey?: string,
  ) => {
    const result = await leaveGroup(supabase, { groupId, idempotencyKey });
    // Immediately clear selected group so user returns to Home view
    dispatch({ type: 'SELECT_GROUP', groupId: null });
    try {
      const fresh = await refreshGroups();
      dispatch({ type: 'SET_GROUPS', groups: fresh.groups });
      dispatch({ type: 'SET_MEMBERS', members: fresh.members });
    } catch {
      // Server operation succeeded; background refresh will offer Retry via useGroups
    }
    return result;
  };

  // Phase 5.5.6: Remove another member and refresh members.
  const handleRemoveMember = async (
    groupId: string,
    targetMemberId: string,
    idempotencyKey?: string,
  ) => {
    const result = await removeGroupMember(supabase, {
      groupId,
      targetMemberId,
      idempotencyKey,
    });
    try {
      const fresh = await refreshGroups();
      dispatch({ type: 'SET_GROUPS', groups: fresh.groups });
      dispatch({ type: 'SET_MEMBERS', members: fresh.members });
    } catch {
      // Server operation succeeded; background refresh will offer Retry via useGroups
    }
    return result;
  };

  // Phase 5.5.6: Promote/demote member role and refresh members.
  const handleChangeMemberRole = async (
    groupId: string,
    targetMemberId: string,
    newRole: 'ADMIN' | 'MEMBER',
    idempotencyKey?: string,
  ) => {
    const result = await changeMemberRole(supabase, {
      groupId,
      targetMemberId,
      newRole,
      idempotencyKey,
    });
    try {
      const fresh = await refreshGroups();
      dispatch({ type: 'SET_GROUPS', groups: fresh.groups });
      dispatch({ type: 'SET_MEMBERS', members: fresh.members });
    } catch {
      // Server operation succeeded; background refresh will offer Retry via useGroups
    }
    return result;
  };

  // Phase 5.6.4: Real ride cancellation via RPC followed by financial hydration.
  const handleCancelRide = async (
    groupId: string,
    rideId: string,
    idempotencyKey?: string,
  ) => {
    if (!currentUserId) {
      dispatch({ type: 'SET_ERROR', error: 'Sign in to cancel a ride.' });
      return;
    }
    try {
      const result = await cancelRide(supabase, { rideId, idempotencyKey });
      // On confirmed success, refresh group financials from backend
      await fetchFinancialsForGroup(groupId, currentUserId);
      return result;
    } catch (err: unknown) {
      // If the ride was already cancelled (e.g. concurrent cancellation or recovered idempotency outcome),
      // treat it as already completed: re-fetch group financials to sync state and return cleanly.
      if (
        err instanceof Error &&
        (err.message.includes('already been cancelled') ||
          err.message.includes('RIDE_ALREADY_CANCELLED'))
      ) {
        await fetchFinancialsForGroup(groupId, currentUserId);
        return {
          rideId,
          groupId,
          status: 'CANCELLED' as const,
          rejectedPendingSettlements: 0,
        };
      }
      throw err;
    }
  };

  // Sync real groups and members into the reducer as soon as they arrive or when empty.
  useEffect(() => {
    if (groupsStatus === 'success') {
      dispatch({ type: 'SET_GROUPS', groups: realGroups });
      dispatch({ type: 'SET_MEMBERS', members: realMembers });
    } else if (groupsStatus === 'empty') {
      dispatch({ type: 'SET_GROUPS', groups: [] });
      dispatch({ type: 'SET_MEMBERS', members: [] });
    }
  }, [groupsStatus, realGroups, realMembers]);

  // Phase 5.6.2: Financial State Hydration
  // Monotonic sequence counter per group to ensure only the latest initiated request applies
  const requestSeqRef = useRef<Record<string, number>>({});

  const fetchFinancialsForGroup = useCallback(
    async (groupId: string, userId: string) => {
      const nextSeq = (requestSeqRef.current[groupId] ?? 0) + 1;
      requestSeqRef.current[groupId] = nextSeq;

      dispatch({ type: 'START_FETCH_GROUP_FINANCIALS', groupId });

      try {
        const financials = await fetchGroupFinancials(supabase, groupId);
        // Discard response if user changed or if a newer fetch was initiated for this group
        if (userId !== user?.id || requestSeqRef.current[groupId] !== nextSeq) {
          return;
        }
        dispatch({
          type: 'SET_GROUP_FINANCIALS',
          groupId,
          financials,
        });
      } catch (err: unknown) {
        if (userId !== user?.id || requestSeqRef.current[groupId] !== nextSeq) {
          return;
        }
        const message =
          err instanceof Error
            ? err.message
            : 'Failed to load group financial records.';
        dispatch({
          type: 'SET_GROUP_FINANCIALS_ERROR',
          groupId,
          error: message,
        });
      }
    },
    [user],
  );

  const handleRetryFinancials = useCallback(
    (groupId: string) => {
      if (currentUserId) {
        void fetchFinancialsForGroup(groupId, currentUserId);
      }
    },
    [currentUserId, fetchFinancialsForGroup],
  );

  // When real groups are loaded or change, fetch financials for all accessible groups (excluding selected).
  useEffect(() => {
    if (!currentUserId || groupsStatus !== 'success' || realGroups.length === 0) {
      return;
    }

    const userId = currentUserId;
    for (const group of realGroups) {
      if (group.id !== appState.selectedGroupId) {
        void fetchFinancialsForGroup(group.id, userId);
      }
    }
  }, [
    currentUserId,
    groupsStatus,
    realGroups,
    appState.selectedGroupId,
    fetchFinancialsForGroup,
  ]);

  // Refresh financials when a group is selected
  useEffect(() => {
    if (!currentUserId || !appState.selectedGroupId) return;

    void fetchFinancialsForGroup(appState.selectedGroupId, currentUserId);
  }, [currentUserId, appState.selectedGroupId, fetchFinancialsForGroup]);

  // Phase 2: Safe foreground lifecycle handling (App.addListener + visibilitychange)
  const lastForegroundRefreshAtRef = useRef<number>(0);

  useEffect(() => {
    let cancelled = false;
    let appListenerHandle: PluginListenerHandle | null = null;

    const handleForeground = () => {
      if (cancelled) return;

      if (currentUserId) {
        setPendingUpiIntent(loadPendingUpiIntent(currentUserId));
      }

      const now = Date.now();
      if (now - lastForegroundRefreshAtRef.current < 2000) {
        return;
      }
      lastForegroundRefreshAtRef.current = now;

      if (currentUserId && appState.selectedGroupId) {
        void fetchFinancialsForGroup(appState.selectedGroupId, currentUserId);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleForeground();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    try {
      if (typeof CapApp?.addListener === 'function') {
        void CapApp.addListener('appStateChange', (state) => {
          if (state.isActive) {
            handleForeground();
          }
        })
          .then((handle) => {
            if (cancelled) {
              void handle.remove();
            } else {
              appListenerHandle = handle;
            }
          })
          .catch(() => {
            // Ignore listener registration error
          });
      }
    } catch {
      // Ignore if App plugin is not available
    }

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (appListenerHandle) {
        void appListenerHandle.remove();
        appListenerHandle = null;
      }
    };
  }, [currentUserId, appState.selectedGroupId, fetchFinancialsForGroup]);

  const { activeSection, selectedGroupId, groupSection, addRideModal } =
    appState;

  const currentNavItem =
    NAV_ITEMS.find((item) => item.id === activeSection) ?? NAV_ITEMS[0];

  const selectedGroup = selectedGroupId
    ? appState.groups.find((group) => group.id === selectedGroupId) ?? null
    : null;

  const isGroupChatActive =
    activeSection === 'home' &&
    Boolean(selectedGroup) &&
    groupSection === 'chat';

  const homeProjection = deriveHomeProjection(
    appState.groups,
    appState.financialStates,
    appState.members,
  );

  const selectedGroupProjection = selectedGroup
    ? deriveGroupProjection(
        selectedGroup.id,
        appState.financialStates[selectedGroup.id] ??
          createEmptyFinancialState(selectedGroup.id),
        appState.members,
      )
    : null;

  const handleSelectNav = (section: NavSection) => {
    dispatch({ type: 'SELECT_NAV', section });
  };

  const handleSelectGroup = (groupId: string) => {
    dispatch({ type: 'SELECT_GROUP', groupId });
  };

  const handleSelectGroupSection = (section: GroupSection) => {
    dispatch({ type: 'SELECT_GROUP_SECTION', section });
  };

  const rideIdempotencyKeyRef = useRef<string>(generateIdempotencyKey());
  const isSubmittingRideRef = useRef(false);
  const [isSubmittingRide, setIsSubmittingRide] = useState(false);

  const handleOpenAddRide = (requestedGroupId: string | null = null) => {
    const contextGroupId =
      requestedGroupId ?? (activeSection === 'home' ? selectedGroupId : null);
    const pending = appState.pendingRideSubmission;
    if (pending && pending.userId === currentUserId) {
      // Recover the pending submission's idempotency key and group
      rideIdempotencyKeyRef.current = pending.idempotencyKey;
      dispatch({
        type: 'OPEN_ADD_RIDE',
        initialGroupId: contextGroupId,
      });
      return;
    }

    // Generate fresh idempotency key when starting a genuinely new ride
    rideIdempotencyKeyRef.current = generateIdempotencyKey();
    dispatch({ type: 'OPEN_ADD_RIDE', initialGroupId: contextGroupId });
  };

  const handleCloseAddRide = () => {
    dispatch({ type: 'CLOSE_ADD_RIDE' });
  };

  const handleConfirmRide = async (payload: NewRidePayload) => {
    if (isSubmittingRideRef.current || isSubmittingRide) return;
    isSubmittingRideRef.current = true;
    setIsSubmittingRide(true);
    dispatch({ type: 'CLEAR_ERROR' });

    const key = rideIdempotencyKeyRef.current;

    try {
      if (!currentUserId) {
        dispatch({ type: 'SET_ERROR', error: 'Sign in to add a ride.' });
        return;
      }
      try {
          const description = payload.description.trim() || 'Shared rickshaw ride';
          await createRide(supabase, {
            groupId: payload.groupId,
            paidByMemberId: payload.paidByMemberId,
            description,
            rideAt: payload.dateTimeIso
              ? new Date(payload.dateTimeIso).toISOString()
              : new Date().toISOString(),
            totalPaise: payload.totalPaise,
            splitType: payload.splitType,
            shares: payload.shares.map((s) => ({
              memberId: s.memberId,
              amountPaise: s.amountPaise,
            })),
            idempotencyKey: key,
          });

          // 1. Confirmed success: clear pending submission from memory and storage
          clearPendingRideSubmission(currentUserId);
          dispatch({ type: 'CLEAR_PENDING_RIDE_SUBMISSION' });

          // 2. Reset key for the next genuinely new ride
          rideIdempotencyKeyRef.current = generateIdempotencyKey();

          // 3. Close modal only after confirmation
          dispatch({ type: 'CLOSE_ADD_RIDE' });

          // 4. Refresh group financials using existing hydration mechanism
          void fetchFinancialsForGroup(payload.groupId, currentUserId);
        } catch (err: unknown) {
          const message =
            err instanceof Error
              ? err.message
              : 'Failed to create ride. Please try again.';
          const submission: PendingRideSubmission = {
            version: 1,
            idempotencyKey: key,
            groupId: payload.groupId,
            payload,
            error: message,
            userId: currentUserId,
            createdAtIso: new Date().toISOString(),
          };
          savePendingRideSubmission(submission);
          dispatch({
            type: 'SET_PENDING_RIDE_SUBMISSION',
            submission,
          });
          dispatch({ type: 'SET_ERROR', error: message });
          // NOTE: rideIdempotencyKeyRef is intentionally preserved for retries!
        }
    } finally {
      isSubmittingRideRef.current = false;
      setIsSubmittingRide(false);
    }
  };

  const currentUserMemberIdsByGroup: Record<string, string> = {};
  for (const m of appState.members) {
    if (m.isCurrentUser) {
      currentUserMemberIdsByGroup[m.groupId] = m.id;
    }
  }

  // Phase 5.6.5: Stable operation idempotency keys across ambiguous failures and synchronous locks
  const paymentOpKeysRef = useRef<Record<string, string>>({});
  const refundOpKeysRef = useRef<Record<string, string>>({});
  const inFlightPaymentOpsRef = useRef<Record<string, boolean>>({});

  useEffect(() => {
    paymentOpKeysRef.current = {};
    refundOpKeysRef.current = {};
  }, [currentUserId]);

  const handleReportPayment = async (payload: ReportPaymentFormPayload) => {
    if (!currentUserId) {
      dispatch({ type: 'SET_ERROR', error: 'Sign in to report a payment.' });
      return;
    }

    const opLockKey = `report:${payload.groupId}:${payload.recipientMemberId}`;
    if (inFlightPaymentOpsRef.current[opLockKey]) {
      return;
    }
    inFlightPaymentOpsRef.current[opLockKey] = true;
    dispatch({ type: 'CLEAR_ERROR' });

    try {
      await withPaymentSubmissionLock(currentUserId, async () => {
        const existingPending = loadPendingPaymentSubmission(currentUserId);
        if (existingPending) {
          dispatch({
            type: 'SET_PENDING_PAYMENT_SUBMISSION',
            submission: existingPending,
          });
          dispatch({
            type: 'SET_ERROR',
            error:
              'An unresolved payment report is already stored. Retry that report. A new submission was not sent.',
          });
          return;
        }
        if (hasPendingPaymentSubmission(currentUserId)) {
          dispatch({
            type: 'SET_ERROR',
            error:
              'A stored payment report could not be validated. No new payment was sent.',
          });
          return;
        }

        const finState =
          appState.financialStates[payload.groupId] ??
          createEmptyFinancialState(payload.groupId);
        const availableDebts = computeAvailableRideDebts(
          payload.groupId,
          finState.rides,
          finState.settlements,
          finState.entries,
        );
        const allocations = proposeOldestFirstAllocations(
          payload.payerMemberId,
          payload.recipientMemberId,
          payload.amountPaise,
          availableDebts,
          finState.rides,
        );

        if (!allocations || allocations.length === 0) {
          dispatch({
            type: 'SET_ERROR',
            error: 'Payment amount exceeds available outstanding debt.',
          });
          return;
        }

        const opKey = generateIdempotencyKey();
        const pendingSubmission: PendingPaymentSubmission = {
          version: 1,
          idempotencyKey: opKey,
          groupId: payload.groupId,
          payload: {
            groupId: payload.groupId,
            payerMemberId: payload.payerMemberId,
            recipientMemberId: payload.recipientMemberId,
            amountPaise: payload.amountPaise,
            paymentMethod: payload.paymentMethod,
            allocations,
            note: payload.note,
          },
          error: '',
          userId: currentUserId,
          createdAtIso: new Date().toISOString(),
        };

        if (!savePendingPaymentSubmission(pendingSubmission)) {
          dispatch({
            type: 'SET_ERROR',
            error:
              'The payment could not be saved for recovery, so it was not submitted.',
          });
          return;
        }

        // Ownership safely taken by durable payment submission pipeline
        if (currentUserId) {
          clearPendingUpiIntent(currentUserId);
          setPendingUpiIntent(null);
        }

        dispatch({
          type: 'SET_PENDING_PAYMENT_SUBMISSION',
          submission: pendingSubmission,
        });

        try {
          await reportPayment(supabase, {
            groupId: pendingSubmission.payload.groupId,
            recipientMemberId: pendingSubmission.payload.recipientMemberId,
            amountPaise: pendingSubmission.payload.amountPaise,
            paymentMethod: pendingSubmission.payload.paymentMethod,
            allocations: pendingSubmission.payload.allocations,
            note: pendingSubmission.payload.note,
            idempotencyKey: pendingSubmission.idempotencyKey,
          });
          if (!clearPendingPaymentSubmission(currentUserId)) {
            const cleanupErrorSubmission: PendingPaymentSubmission = {
              ...pendingSubmission,
              error:
                'The payment report succeeded, but the recovery record could not be cleared.',
            };
            dispatch({
              type: 'SET_PENDING_PAYMENT_SUBMISSION',
              submission: cleanupErrorSubmission,
            });
            dispatch({
              type: 'SET_ERROR',
              error:
                'The payment report succeeded, but the recovery record could not be cleared. Retry cleanup before sending another report.',
            });
            return;
          }
          dispatch({ type: 'CLEAR_PENDING_PAYMENT_SUBMISSION' });
          await fetchFinancialsForGroup(payload.groupId, currentUserId);
        } catch (err: unknown) {
          const message =
            err instanceof Error
              ? err.message
              : 'Failed to report payment. Please try again.';
          const errorSubmission: PendingPaymentSubmission = {
            ...pendingSubmission,
            error: message,
          };
          if (savePendingPaymentSubmission(errorSubmission)) {
            dispatch({
              type: 'SET_PENDING_PAYMENT_SUBMISSION',
              submission: errorSubmission,
            });
            dispatch({ type: 'SET_ERROR', error: message });
          } else {
            dispatch({
              type: 'SET_PENDING_PAYMENT_SUBMISSION',
              submission: pendingSubmission,
            });
            dispatch({
              type: 'SET_ERROR',
              error:
                'The payment outcome is uncertain, but the recovery record could not be updated. Keep this page open and retry.',
            });
          }
        }
      });
    } catch (err: unknown) {
      if (err instanceof PaymentTabLockError) {
        dispatch({ type: 'SET_ERROR', error: err.message });
      } else {
        const message =
          err instanceof Error
            ? err.message
            : 'Failed to report payment. Please try again.';
        dispatch({ type: 'SET_ERROR', error: message });
      }
    } finally {
      delete inFlightPaymentOpsRef.current[opLockKey];
    }
  };

  const handleRetryPendingPayment = () => {
    if (!currentUserId) return;
    const opLockKey = `retry:${currentUserId}`;
    if (inFlightPaymentOpsRef.current[opLockKey]) return;
    inFlightPaymentOpsRef.current[opLockKey] = true;
    dispatch({ type: 'CLEAR_ERROR' });

    void (async () => {
      try {
        await withPaymentSubmissionLock(currentUserId, async () => {
          const pending = loadPendingPaymentSubmission(currentUserId);
          if (!pending || pending.userId !== currentUserId) {
            dispatch({
              type: 'SET_ERROR',
              error: 'The stored payment report could not be reloaded, so it was not submitted again.',
            });
            return;
          }

          try {
            await reportPayment(supabase, {
              groupId: pending.payload.groupId,
              recipientMemberId: pending.payload.recipientMemberId,
              amountPaise: pending.payload.amountPaise,
              paymentMethod: pending.payload.paymentMethod,
              allocations: pending.payload.allocations,
              note: pending.payload.note,
              idempotencyKey: pending.idempotencyKey,
            });
            if (!clearPendingPaymentSubmission(currentUserId)) {
              const cleanupErrorSubmission: PendingPaymentSubmission = {
                ...pending,
                error:
                  'The payment report succeeded, but the recovery record could not be cleared.',
              };
              dispatch({
                type: 'SET_PENDING_PAYMENT_SUBMISSION',
                submission: cleanupErrorSubmission,
              });
              dispatch({
                type: 'SET_ERROR',
                error:
                  'The payment report succeeded, but the recovery record could not be cleared. Retry cleanup before sending another report.',
              });
              return;
            }
            dispatch({ type: 'CLEAR_PENDING_PAYMENT_SUBMISSION' });
            await fetchFinancialsForGroup(pending.groupId, currentUserId);
          } catch (err: unknown) {
            const message =
              err instanceof Error
                ? err.message
                : 'Failed to report payment. Please try again.';
            const errorSubmission: PendingPaymentSubmission = {
              ...pending,
              error: message,
            };
            if (savePendingPaymentSubmission(errorSubmission)) {
              dispatch({
                type: 'SET_PENDING_PAYMENT_SUBMISSION',
                submission: errorSubmission,
              });
              dispatch({ type: 'SET_ERROR', error: message });
            } else {
              dispatch({
                type: 'SET_PENDING_PAYMENT_SUBMISSION',
                submission: pending,
              });
              dispatch({
                type: 'SET_ERROR',
                error:
                  'The payment outcome is uncertain, but the recovery record could not be updated. Keep this page open and retry.',
              });
            }
          }
        });
      } catch (err: unknown) {
        const message =
          err instanceof PaymentTabLockError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to report payment. Please try again.';
        dispatch({ type: 'SET_ERROR', error: message });
      } finally {
        delete inFlightPaymentOpsRef.current[opLockKey];
      }
    })();
  };

  const handleConfirmPayment = async (
    groupId: string,
    settlementId: string,
    actorMemberId: string,
  ) => {
    void actorMemberId;
    if (!currentUserId) {
      dispatch({ type: 'SET_ERROR', error: 'Sign in to confirm a payment.' });
      return;
    }

    const inFlightKey = `settlement:${settlementId}`;
    const opLockKey = `confirm:${settlementId}`;
    if (inFlightPaymentOpsRef.current[inFlightKey]) {
      return;
    }
    inFlightPaymentOpsRef.current[inFlightKey] = true;
    dispatch({ type: 'CLEAR_ERROR' });

    let opKey = paymentOpKeysRef.current[opLockKey];
    if (!opKey) {
      opKey = generateIdempotencyKey();
      paymentOpKeysRef.current[opLockKey] = opKey;
    }

    try {
      await confirmPayment(supabase, {
        settlementId,
        idempotencyKey: opKey,
      });

      delete paymentOpKeysRef.current[opLockKey];
      await fetchFinancialsForGroup(groupId, currentUserId);
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : 'Failed to confirm payment. Please try again.';
      dispatch({ type: 'SET_ERROR', error: message });
    } finally {
      delete inFlightPaymentOpsRef.current[inFlightKey];
    }
  };

  const handleRejectPayment = async (
    groupId: string,
    settlementId: string,
    actorMemberId: string,
  ) => {
    void actorMemberId;
    if (!currentUserId) {
      dispatch({ type: 'SET_ERROR', error: 'Sign in to reject a payment.' });
      return;
    }

    const inFlightKey = `settlement:${settlementId}`;
    const opLockKey = `reject:${settlementId}`;
    if (inFlightPaymentOpsRef.current[inFlightKey]) {
      return;
    }
    inFlightPaymentOpsRef.current[inFlightKey] = true;
    dispatch({ type: 'CLEAR_ERROR' });

    let opKey = paymentOpKeysRef.current[opLockKey];
    if (!opKey) {
      opKey = generateIdempotencyKey();
      paymentOpKeysRef.current[opLockKey] = opKey;
    }

    try {
      await rejectPayment(supabase, {
        settlementId,
        idempotencyKey: opKey,
      });

      delete paymentOpKeysRef.current[opLockKey];
      await fetchFinancialsForGroup(groupId, currentUserId);
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : 'Failed to reject payment. Please try again.';
      dispatch({ type: 'SET_ERROR', error: message });
    } finally {
      delete inFlightPaymentOpsRef.current[inFlightKey];
    }
  };

  const handleReportRefund = async (payload: ReportRefundFormPayload) => {
    if (!currentUserId) {
      throw new Error('Sign in to report a refund.');
    }

    const opLockKey = `report_refund:${payload.originalSettlementId}:${payload.rideId}`;
    if (inFlightPaymentOpsRef.current[opLockKey]) {
      return;
    }
    inFlightPaymentOpsRef.current[opLockKey] = true;
    dispatch({ type: 'CLEAR_ERROR' });

    try {
      await reportRefund(supabase, {
        originalSettlementId: payload.originalSettlementId,
        amountPaise: payload.amountPaise,
        allocations: [
          {
            rideId: payload.rideId,
            debtorMemberId: payload.debtorMemberId,
            creditorMemberId: payload.creditorMemberId,
            amountPaise: payload.amountPaise,
          },
        ],
        note: payload.note,
        idempotencyKey: payload.idempotencyKey,
      });

      await fetchFinancialsForGroup(payload.groupId, currentUserId);
    } finally {
      delete inFlightPaymentOpsRef.current[opLockKey];
    }
  };

  const handleConfirmRefund = async (
    groupId: string,
    refundId: string,
    actorMemberId: string,
  ) => {
    void actorMemberId;
    if (!currentUserId) {
      dispatch({ type: 'SET_ERROR', error: 'Sign in to confirm a refund.' });
      return;
    }

    const inFlightKey = `refund:${refundId}`;
    const opLockKey = `confirm_refund:${refundId}`;
    if (inFlightPaymentOpsRef.current[inFlightKey]) {
      return;
    }
    inFlightPaymentOpsRef.current[inFlightKey] = true;
    dispatch({ type: 'CLEAR_ERROR' });

    let opKey = refundOpKeysRef.current[opLockKey];
    if (!opKey) {
      opKey = generateIdempotencyKey();
      refundOpKeysRef.current[opLockKey] = opKey;
    }

    try {
      await confirmRefund(supabase, {
        refundId,
        idempotencyKey: opKey,
      });

      delete refundOpKeysRef.current[opLockKey];
      await fetchFinancialsForGroup(groupId, currentUserId);
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : 'Failed to confirm refund. Please try again.';
      dispatch({ type: 'SET_ERROR', error: message });
    } finally {
      delete inFlightPaymentOpsRef.current[inFlightKey];
    }
  };

  const handleRejectRefund = async (
    groupId: string,
    refundId: string,
    actorMemberId: string,
    note?: string,
  ) => {
    void actorMemberId;
    if (!currentUserId) {
      dispatch({ type: 'SET_ERROR', error: 'Sign in to reject a refund.' });
      return;
    }

    const inFlightKey = `refund:${refundId}`;
    const opLockKey = `reject_refund:${refundId}`;
    if (inFlightPaymentOpsRef.current[inFlightKey]) {
      return;
    }
    inFlightPaymentOpsRef.current[inFlightKey] = true;
    dispatch({ type: 'CLEAR_ERROR' });

    let opKey = refundOpKeysRef.current[opLockKey];
    if (!opKey) {
      opKey = generateIdempotencyKey();
      refundOpKeysRef.current[opLockKey] = opKey;
    }

    try {
      await rejectRefund(supabase, {
        refundId,
        note,
        idempotencyKey: opKey,
      });

      delete refundOpKeysRef.current[opLockKey];
      await fetchFinancialsForGroup(groupId, currentUserId);
    } catch (err: unknown) {
      const message =
        err instanceof Error
          ? err.message
          : 'Failed to reject refund. Please try again.';
      dispatch({ type: 'SET_ERROR', error: message });
    } finally {
      delete inFlightPaymentOpsRef.current[inFlightKey];
    }
  };

  // --- Auth Gate ---

  // Show a minimal loading screen while session is being restored
  if (isLoading) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[var(--bg-page)]">
        <span className="font-[var(--font-heading)] text-2xl font-extrabold tracking-tight text-[var(--text-primary)]">
          BHARDE.
        </span>
      </div>
    );
  }

  // Not signed in: show auth screen (with any OAuth return notice banner)
  if (!session || !user) {
    return (
      <>
        {oauthNotice && (
          <div className="bg-[var(--bg-page)] px-4 pt-4">
            <div
              role={oauthNotice.type === 'error' ? 'alert' : 'status'}
              className="mx-auto flex w-full max-w-sm items-start justify-between gap-3 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-sm"
            >
              <p
                className={
                  oauthNotice.type === 'error'
                    ? 'text-[var(--color-to-give)]'
                    : 'text-[var(--color-success-green)]'
                }
              >
                {oauthNotice.message}
              </p>
              <button
                type="button"
                onClick={dismissOAuthNotice}
                aria-label="Dismiss notice"
                className="shrink-0 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        <GoogleAuthScreen />
      </>
    );
  }

  // Profile fetch failed: show recoverable error state without conflating with onboarding
  if (profileStatus === 'error') {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center bg-[var(--bg-page)] px-4 py-12">
        <div className="w-full max-w-sm">
          <div className="mb-10 text-center">
            <span className="font-[var(--font-heading)] text-4xl font-extrabold tracking-tight text-[var(--text-primary)]">
              BHARDE.
            </span>
          </div>

          <div className="editorial-card space-y-5 p-6 sm:p-8" role="alert">
            <div>
              <h1 className="font-[var(--font-heading)] text-xl font-bold text-[var(--text-primary)]">
                Could not load your profile
              </h1>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                {authError ?? 'Something went wrong while loading your profile. Please try again.'}
              </p>
            </div>

            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => void refreshProfile()}
                className="inline-flex min-h-12 w-full items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-3 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => void signOut()}
                className="inline-flex min-h-12 w-full items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-transparent px-5 py-3 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Signed in and profile fetch confirmed onboarding is required
  if (profileStatus === 'missing' || needsOnboarding(profile?.display_name)) {
    return (
      <ProfileOnboarding
        key={user.id}
        userId={user.id}
        onSaved={refreshProfile}
      />
    );
  }

  return (
    <div className="app-shell flex flex-col md:flex-row">
      {/* Desktop Sidebar */}
      <aside
        aria-label="Primary sidebar"
        className="hidden md:sticky md:top-0 md:flex md:h-dvh md:w-64 md:shrink-0 md:flex-col md:justify-between md:border-r md:border-[var(--border-default)] md:bg-[var(--bg-surface)] md:px-5 md:py-8"
      >
        <div className="space-y-8">
          <div className="px-3">
            <span className="font-[var(--font-heading)] text-2xl font-extrabold tracking-tight text-[var(--text-primary)]">
              BHARDE.
            </span>
          </div>

          <nav aria-label="Main navigation" className="space-y-1">
            {NAV_ITEMS.map((item) => {
              const isActive = item.id === activeSection;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectNav(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`flex min-h-12 w-full items-center gap-3 rounded-[var(--radius-button)] px-3.5 py-2.5 text-left text-sm font-medium transition-colors ${
                    isActive
                      ? 'bg-[var(--bg-subtle)] font-semibold text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-page)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {SECTION_ICONS[item.id]}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <button
          type="button"
          onClick={() => handleOpenAddRide()}
          className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-4 py-3 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
        >
          <PlusIcon className="h-4 w-4" />
          <span>Add Ride</span>
        </button>
      </aside>

      {/* Mobile Header */}
      <header className="sticky top-0 z-20 flex items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-page)]/95 px-4 py-3.5 backdrop-blur-sm md:hidden">
        <span className="font-[var(--font-heading)] text-xl font-extrabold tracking-tight text-[var(--text-primary)]">
          BHARDE.
        </span>
        <span className="text-xs font-medium text-[var(--text-secondary)]">
          {currentNavItem.label}
        </span>
      </header>

      {/* Main Content Area */}
      <main className="flex-1">
        <div
          className={`mx-auto w-full max-w-3xl px-4 py-6 md:px-10 md:py-10 md:pb-12 ${
            isGroupChatActive
              ? 'pb-[calc(6rem+env(safe-area-inset-bottom))]'
              : 'pb-36'
          }`}
        >
          {oauthNotice && (
            <div
              role={oauthNotice.type === 'error' ? 'alert' : 'status'}
              className="editorial-card mb-6 flex items-start justify-between gap-3 p-4 text-sm"
            >
              <p
                className={
                  oauthNotice.type === 'error'
                    ? 'text-[var(--color-error,#dc2626)]'
                    : 'text-[var(--color-success,#16a34a)]'
                }
              >
                {oauthNotice.message}
              </p>
              <button
                type="button"
                onClick={dismissOAuthNotice}
                aria-label="Dismiss notice"
                className="shrink-0 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                Dismiss
              </button>
            </div>
          )}
          {appState.lastError && !addRideModal.isOpen && (
            <div
              role="alert"
              className="editorial-card mb-6 flex items-start justify-between gap-3 border border-[var(--color-error,#dc2626)] p-4 text-sm"
            >
              <p className="text-[var(--color-error,#dc2626)]">
                {appState.lastError}
              </p>
              <button
                type="button"
                onClick={() => dispatch({ type: 'CLEAR_ERROR' })}
                aria-label="Dismiss error"
                className="shrink-0 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                Dismiss
              </button>
            </div>
          )}
          {activeSection === 'home' ? (
            selectedGroup && selectedGroupProjection ? (
              <GroupWorkspace
                group={selectedGroup}
                currentUserId={currentUserId}
                isGroupAccessible={Boolean(selectedGroup)}
                members={[...appState.members]}
                projection={selectedGroupProjection}
                activities={[...appState.activities]}
                notifications={[...appState.notifications]}
                activeSection={groupSection}
                financialStatus={appState.financialStatuses[selectedGroup.id] ?? 'idle'}
                financialError={appState.financialErrors[selectedGroup.id] ?? null}
                onRetryFinancials={handleRetryFinancials}
                onSelectSection={handleSelectGroupSection}
                onBack={() => dispatch({ type: 'SELECT_GROUP', groupId: null })}
                onAddRide={(groupId) => handleOpenAddRide(groupId)}
                onReportPayment={handleReportPayment}
                onConfirmPayment={handleConfirmPayment}
                onRejectPayment={handleRejectPayment}
                onReportRefund={handleReportRefund}
                onConfirmRefund={handleConfirmRefund}
                onRejectRefund={handleRejectRefund}
                onLeaveGroup={handleLeaveGroup}
                onRemoveMember={handleRemoveMember}
                onChangeMemberRole={handleChangeMemberRole}
                onCancelRide={handleCancelRide}
                pendingPaymentSubmission={
                  appState.pendingPaymentSubmission?.userId === currentUserId
                    ? appState.pendingPaymentSubmission
                    : null
                }
                onRetryPendingPayment={handleRetryPendingPayment}
                pendingUpiIntent={
                  pendingUpiIntent?.userId === currentUserId
                    ? pendingUpiIntent
                    : null
                }
                onResolvePendingUpiIntentYes={handleResolvePendingUpiIntentYes}
                onResolvePendingUpiIntentNo={handleResolvePendingUpiIntentNo}
                onIntentLaunched={handleIntentLaunched}
                onIntentCleared={handleIntentCleared}
              />
            ) : (
              <>
                {/* Phase 5.5.2: Group-fetch status banners */}
                {groupsStatus === 'loading' && (
                  <div
                    aria-live="polite"
                    className="mb-4 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--text-secondary)]"
                  >
                    Loading your groups…
                  </div>
                )}
                {groupsStatus === 'error' && groupsError && (
                  <div
                    role="alert"
                    className="mb-4 flex items-start justify-between gap-3 rounded-[var(--radius-button)] border border-[var(--color-error,#dc2626)] bg-[var(--bg-surface)] px-4 py-3 text-sm"
                  >
                    <p className="text-[var(--color-error,#dc2626)]">{groupsError}</p>
                    <button
                      type="button"
                      onClick={retryGroups}
                      className="shrink-0 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Retry
                    </button>
                  </div>
                )}
                {groupsStatus === 'empty' && (
                  <div
                    className="mb-4 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--text-secondary)]"
                  >
                    You are not in any groups yet. Ask a group admin to share an invite link.
                  </div>
                )}
                <HomeScreen
                  userName={profile?.display_name}
                  groups={[...appState.groups]}
                  groupsStatus={groupsStatus}
                  activities={[...appState.activities]}
                  homeProjection={homeProjection}
                  notifications={[...appState.notifications]}
                  financialStatuses={appState.financialStatuses}
                  currentUserMemberIdsByGroup={currentUserMemberIdsByGroup}
                  onConfirmPayment={handleConfirmPayment}
                  onRejectPayment={handleRejectPayment}
                  onConfirmRefund={handleConfirmRefund}
                  onRejectRefund={handleRejectRefund}
                  onSelectGroup={handleSelectGroup}
                  onCreateGroup={handleCreateGroup}
                  onRetryGroupLoad={handleRetryCreatedGroupLoad}
                  onJoinGroup={handleJoinGroup}
                />
              </>
            )
          ) : activeSection === 'activity' ? (
            <ActivitySection
              activities={[...appState.activities]}
              groupIds={appState.groups.map((group) => group.id)}
              groupsStatus={groupsStatus}
              groupsError={groupsError}
              financialStatuses={appState.financialStatuses}
              financialErrors={appState.financialErrors}
              onRetryGroups={retryGroups}
              onRetryFinancials={handleRetryFinancials}
            />
          ) : activeSection === 'profile' ? (
            <ProfileScreen
              userId={user?.id ?? null}
              profile={profile}
              onSignOut={() => void signOut()}
              onProfileUpdated={() => refreshProfile()}
            />
          ) : (
            <SectionPlaceholder section={currentNavItem} />
          )}
        </div>
      </main>

      {/* Mobile Floating Add Ride Action (hidden in Chat tab so it does not overlap composer; header Add Ride stays available) */}
      {!isGroupChatActive && (
        <div className="fab-safe fixed right-4 z-30 md:hidden">
          <button
            type="button"
            onClick={() => handleOpenAddRide()}
            aria-label="Add Ride"
            className="inline-flex min-h-12 items-center gap-2 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-3 text-sm font-semibold text-[var(--color-card-white)] shadow-md transition-opacity hover:opacity-90"
          >
            <PlusIcon className="h-4 w-4" />
            <span>Add Ride</span>
          </button>
        </div>
      )}

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label="Mobile navigation"
        className="bottom-nav-safe fixed inset-x-0 bottom-0 z-20 border-t border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-2 pt-1.5 backdrop-blur-sm md:hidden"
      >
        <div className="mx-auto grid max-w-md grid-cols-3 gap-1">
          {NAV_ITEMS.map((item) => {
            const isActive = item.id === activeSection;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectNav(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex min-h-12 min-w-12 flex-col items-center justify-center gap-1 rounded-[var(--radius-button)] px-2 py-1.5 text-[11px] font-medium transition-colors ${
                  isActive
                    ? 'bg-[var(--bg-subtle)] font-semibold text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {SECTION_ICONS[item.id]}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {addRideModal.isOpen && (
        <AddRideModal
          key={addRideModal.instanceKey}
          initialGroupId={addRideModal.initialGroupId}
          groups={[...appState.groups]}
          members={[...appState.members]}
          submitError={appState.lastError}
          pendingSubmission={
            appState.pendingRideSubmission?.userId === currentUserId
              ? appState.pendingRideSubmission
              : null
          }
          onClearError={() => dispatch({ type: 'CLEAR_ERROR' })}
          onClose={handleCloseAddRide}
          onConfirmRide={handleConfirmRide}
        />
      )}
    </div>
  );
}

function ActivitySection({
  activities,
  groupIds,
  groupsStatus,
  groupsError,
  financialStatuses,
  financialErrors,
  onRetryGroups,
  onRetryFinancials,
}: {
  activities: ActivityItem[];
  groupIds: readonly string[];
  groupsStatus: GroupsStatus;
  groupsError: string | null;
  financialStatuses: Readonly<Record<string, FinancialLoadingStatus>>;
  financialErrors: Readonly<Record<string, string | null>>;
  onRetryGroups: () => void;
  onRetryFinancials: (groupId: string) => void;
}) {
  const financialEntries = Object.entries(financialStatuses);
  const anyFinancialLoading = groupIds.some((groupId) => {
    const status = financialStatuses[groupId];
    return status !== 'success' && status !== 'error';
  });
  const failedGroupIds = financialEntries
    .filter(([, status]) => status === 'error')
    .map(([groupId]) => groupId);
  const groupsUnresolved = groupsStatus === 'loading' || groupsStatus === 'idle' || groupsStatus === 'error';

  return (
    <section aria-labelledby="activity-heading" className="space-y-6">
      <div>
        <p className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
          BHARDE.
        </p>
        <h1
          id="activity-heading"
          className="mt-1 font-[var(--font-heading)] text-3xl font-extrabold tracking-tight text-[var(--text-primary)]"
        >
          Activity
        </h1>
        <p className="mt-2 max-w-lg text-sm leading-relaxed text-[var(--text-secondary)]">
          Rides, payments, and settlements recorded in your groups.
        </p>
      </div>

      {groupsStatus === 'loading' && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--text-secondary)]"
        >
          Loading your groups…
        </div>
      )}

      {groupsStatus === 'error' && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-[var(--radius-button)] border border-[var(--color-error,#dc2626)] bg-[var(--bg-surface)] px-4 py-3 text-sm"
        >
          <p className="text-[var(--color-error,#dc2626)]">
            {groupsError ?? 'Could not load your groups.'}
          </p>
          <button
            type="button"
            onClick={onRetryGroups}
            className="shrink-0 text-xs font-semibold text-[var(--text-primary)] underline"
          >
            Retry
          </button>
        </div>
      )}

      {failedGroupIds.map((groupId) => (
        <div
          key={groupId}
          role="alert"
          className="flex items-start justify-between gap-3 rounded-[var(--radius-button)] border border-[var(--color-error,#dc2626)] bg-[var(--bg-surface)] px-4 py-3 text-sm"
        >
          <p className="text-[var(--color-error,#dc2626)]">
            {financialErrors[groupId] ?? 'Could not load activity for one of your groups.'}
          </p>
          <button
            type="button"
            onClick={() => onRetryFinancials(groupId)}
            className="shrink-0 text-xs font-semibold text-[var(--text-primary)] underline"
          >
            Retry
          </button>
        </div>
      ))}

      {activities.length === 0 ? (
        <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]">
          {groupsUnresolved || anyFinancialLoading
            ? 'Loading activity…'
            : failedGroupIds.length > 0
              ? 'Activity is unavailable until the failed group sync succeeds.'
              : 'No activity yet.'}
        </div>
      ) : (
        <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
          {activities.map((item) => {
            const isReceive = item.direction === 'receive';
            return (
              <li
                key={item.id}
                className="flex items-start justify-between gap-3 px-4 py-3.5 sm:items-center sm:gap-4 sm:px-5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm font-semibold text-[var(--text-primary)]">
                      {item.type}
                    </span>
                    <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                      {item.groupName}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                    <span>{item.detail}</span>
                    <span aria-hidden="true"> · </span>
                    <span className="whitespace-nowrap">{item.timestamp}</span>
                  </p>
                </div>
                <span
                  className={`amount shrink-0 pt-0.5 text-sm font-bold sm:pt-0 sm:text-base ${
                    isReceive ? 'amount-receive' : 'amount-give'
                  }`}
                >
                  {isReceive ? '+' : '-'}
                  {item.amountPaise !== undefined
                    ? formatPaiseToInr(item.amountPaise)
                    : formatInr(item.amountInr)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default App;
