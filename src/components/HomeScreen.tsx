import { useState, useRef, type FormEvent, type ChangeEvent } from 'react';
import {
  formatInr,
  getTimeBasedGreeting,
  type ActivityItem,
  type GroupSummary,
} from '../data/mockData';
import type { PaymentNotification } from '../types/finance';
import { formatPaiseToInr } from '../utils/money';
import type { HomeProjection } from '../utils/projections';
import { ChevronRightIcon, PlusIcon, UsersIcon } from './Icons';
import { Modal } from './Modal';
import { PaymentNotificationsList } from './PaymentNotificationsList';
import {
  createGroup,
  joinGroup,
  generateIdempotencyKey,
  GroupMembersUnavailableError,
  type CreateGroupResult,
  type JoinGroupResult,
} from '../lib/groupService';
import { supabase } from '../lib/supabase';

import type { FinancialLoadingStatus } from '../utils/appReducer';
import type { GroupsStatus } from '../hooks/useGroups';

type ActiveModal =
  | { type: 'create-group' }
  | { type: 'join-group' }
  | null;

export interface HomeScreenProps {
  userName?: string | null;
  groups: GroupSummary[];
  /** When omitted, callers that already hold a confirmed group list are treated as loaded. */
  groupsStatus?: GroupsStatus;
  activities: ActivityItem[];
  homeProjection: HomeProjection;
  notifications?: ReadonlyArray<PaymentNotification>;
  currentUserMemberIdsByGroup?: Readonly<Record<string, string>>;
  financialStatuses?: Readonly<Record<string, FinancialLoadingStatus>>;
  onConfirmPayment?: (
    groupId: string,
    settlementId: string,
    actorMemberId: string,
  ) => void | Promise<void>;
  onRejectPayment?: (
    groupId: string,
    settlementId: string,
    actorMemberId: string,
  ) => void | Promise<void>;
  onConfirmRefund?: (
    groupId: string,
    refundId: string,
    actorMemberId: string,
  ) => void | Promise<void>;
  onRejectRefund?: (
    groupId: string,
    refundId: string,
    actorMemberId: string,
    note?: string,
  ) => void | Promise<void>;
  onSelectGroup: (groupId: string) => void;
  onCreateGroup?: (
    name: string,
    description?: string,
    idempotencyKey?: string,
  ) => Promise<CreateGroupResult>;
  /** Repeats the group/member read for a group that was already created. */
  onRetryGroupLoad?: (created: CreateGroupResult) => Promise<void>;
  onJoinGroup?: (
    inviteCode: string,
    idempotencyKey?: string,
  ) => Promise<JoinGroupResult>;
}

const INITIAL_RECENT_ACTIVITY_LIMIT = 5;

function formatGroupCountLabel(count: number): string {
  return `Across ${count} ${count === 1 ? 'group' : 'groups'}`;
}

export function HomeScreen({
  userName,
  groups,
  groupsStatus = 'success',
  activities,
  homeProjection,
  notifications = [],
  currentUserMemberIdsByGroup = {},
  financialStatuses = {},
  onConfirmPayment,
  onRejectPayment,
  onConfirmRefund,
  onRejectRefund,
  onSelectGroup,
  onCreateGroup,
  onRetryGroupLoad,
  onJoinGroup,
}: HomeScreenProps) {
  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const [showAllActivities, setShowAllActivities] = useState(false);

  // Create Group form state
  const [groupName, setGroupName] = useState('');
  const [groupRoute, setGroupRoute] = useState('');
  const [createError, setCreateError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [createSubmittedName, setCreateSubmittedName] = useState<string | null>(
    null,
  );
  const idempotencyKeyRef = useRef<string>(generateIdempotencyKey());
  const [unresolvedCreate, setUnresolvedCreate] = useState<{
    name: string;
    created: CreateGroupResult;
  } | null>(null);

  // Join Group form state
  const [inviteCode, setInviteCode] = useState('');
  const [joinError, setJoinError] = useState('');
  const [isSubmittingJoin, setIsSubmittingJoin] = useState(false);
  const [joinSubmittedResult, setJoinSubmittedResult] = useState<JoinGroupResult | null>(
    null,
  );
  const joinIdempotencyKeyRef = useRef<string>(generateIdempotencyKey());

  const greeting = getTimeBasedGreeting();
  const oweGroupCount = homeProjection.oweGroupCount;
  const getGroupCount = homeProjection.getGroupCount;
  const groupsUnresolved =
    groupsStatus === 'idle' || groupsStatus === 'loading' || groupsStatus === 'error';
  const financesUnresolved = groups.some(
    (group) => financialStatuses[group.id] !== 'success',
  );
  const balancesConfirmed = !groupsUnresolved && !financesUnresolved;
  const anyFinancialLoading = groups.some((group) => {
    const status = financialStatuses[group.id];
    return status === 'loading' || status === 'idle' || status === undefined;
  });
  const anyFinancialError = groups.some(
    (group) => financialStatuses[group.id] === 'error',
  );
  const hasMoreActivities = activities.length > INITIAL_RECENT_ACTIVITY_LIMIT;
  const isActivityExpanded = showAllActivities && hasMoreActivities;
  const visibleActivities = isActivityExpanded
    ? activities
    : activities.slice(0, INITIAL_RECENT_ACTIVITY_LIMIT);

  const openCreateGroupModal = () => {
    if (!unresolvedCreate) {
      setGroupName('');
      setGroupRoute('');
      setCreateError('');
      setCreateSubmittedName(null);
      setIsSubmitting(false);
      idempotencyKeyRef.current = generateIdempotencyKey();
    }
    setActiveModal({ type: 'create-group' });
  };

  const openJoinGroupModal = () => {
    setInviteCode('');
    setJoinError('');
    setJoinSubmittedResult(null);
    setIsSubmittingJoin(false);
    joinIdempotencyKeyRef.current = generateIdempotencyKey();
    setActiveModal({ type: 'join-group' });
  };

  const closeModal = () => {
    setActiveModal(null);
    setCreateError('');
    setCreateSubmittedName(null);
    setIsSubmitting(false);
    setJoinError('');
    setJoinSubmittedResult(null);
    setIsSubmittingJoin(false);
  };

  const handleGroupNameChange = (e: ChangeEvent<HTMLInputElement>) => {
    setGroupName(e.target.value);
    if (createError) {
      setCreateError('');
      // Generating a fresh key when editing parameters avoids P0409 key reuse error
      idempotencyKeyRef.current = generateIdempotencyKey();
    }
  };

  const handleGroupRouteChange = (e: ChangeEvent<HTMLInputElement>) => {
    setGroupRoute(e.target.value);
    if (createError) {
      setCreateError('');
      idempotencyKeyRef.current = generateIdempotencyKey();
    }
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;

    const trimmed = groupName.trim();
    if (trimmed.length < 2) {
      setCreateError('Enter a group name with at least 2 characters.');
      return;
    }
    if (trimmed.length > 80) {
      setCreateError('Group name must be 80 characters or less.');
      return;
    }

    const trimmedRoute = groupRoute.trim();
    if (trimmedRoute.length > 280) {
      setCreateError('Route/description must be 280 characters or less.');
      return;
    }

    setCreateError('');
    setIsSubmitting(true);

    try {
      const key = idempotencyKeyRef.current;
      if (onCreateGroup) {
        await onCreateGroup(trimmed, trimmedRoute || undefined, key);
      } else {
        await createGroup(supabase, {
          name: trimmed,
          description: trimmedRoute || undefined,
          idempotencyKey: key,
        });
      }
      setUnresolvedCreate(null);
      setCreateSubmittedName(trimmed);
      // Generate a new key for any subsequent group creation attempt
      idempotencyKeyRef.current = generateIdempotencyKey();
    } catch (err: unknown) {
      if (err instanceof GroupMembersUnavailableError) {
        setUnresolvedCreate({ name: trimmed, created: err.created });
        setCreateError(err.message);
        setCreateSubmittedName(null);
        return;
      }
      const message =
        err instanceof Error ? err.message : 'Failed to create group. Please try again.';
      setCreateError(message);
      // Note: idempotencyKeyRef is intentionally preserved so retries reuse the same key
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRetryGroupLoad = async () => {
    if (!unresolvedCreate || isSubmitting) return;
    if (!onRetryGroupLoad) {
      setCreateError('Members could not be loaded. Retry is unavailable.');
      return;
    }
    setIsSubmitting(true);
    setCreateError('');
    try {
      await onRetryGroupLoad(unresolvedCreate.created);
      setCreateSubmittedName(unresolvedCreate.name);
      setUnresolvedCreate(null);
      idempotencyKeyRef.current = generateIdempotencyKey();
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Failed to load group members.';
      setCreateError(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleInviteCodeChange = (e: ChangeEvent<HTMLInputElement>) => {
    setInviteCode(e.target.value);
    if (joinError) {
      setJoinError('');
      // Generating a fresh key when editing input avoids P0409 key reuse error
      joinIdempotencyKeyRef.current = generateIdempotencyKey();
    }
  };

  const handleJoinSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmittingJoin) return;

    const trimmed = inviteCode.trim();
    if (trimmed.length === 0) {
      setJoinError('Enter a valid invite code.');
      return;
    }

    setJoinError('');
    setIsSubmittingJoin(true);

    try {
      const key = joinIdempotencyKeyRef.current;
      let result: JoinGroupResult;
      if (onJoinGroup) {
        result = await onJoinGroup(trimmed, key);
      } else {
        result = await joinGroup(supabase, {
          inviteCode: trimmed,
          idempotencyKey: key,
        });
      }
      setJoinSubmittedResult(result);
      // Generate a new key for any subsequent join attempt
      joinIdempotencyKeyRef.current = generateIdempotencyKey();
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Failed to join group. Please try again.';
      setJoinError(message);
      // Note: joinIdempotencyKeyRef is intentionally preserved so retries reuse the same key
    } finally {
      setIsSubmittingJoin(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* A. Greeting Section */}
      <section aria-labelledby="greeting-heading">
        <h1
          id="greeting-heading"
          className="font-[var(--font-heading)] text-3xl font-extrabold tracking-tight text-[var(--text-primary)] sm:text-4xl"
        >
          {greeting}, {userName?.trim() || 'there'}
        </h1>
      </section>

      {/* B. Balance Overview */}
      <section aria-labelledby="balance-heading">
        <h2 id="balance-heading" className="sr-only">
          Balance overview
        </h2>
        <div className="grid grid-cols-2 gap-3 sm:gap-4">
          <div className="editorial-card min-w-0 p-3.5 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                You owe
              </span>
              <span className="pill-give rounded-full px-2 py-0.5 text-[11px] font-semibold">
                Give
              </span>
            </div>
            <p className="amount amount-give mt-3 text-xl font-extrabold tracking-tight min-[380px]:text-2xl sm:text-3xl">
              {balancesConfirmed ? formatPaiseToInr(homeProjection.totalYouOwePaise) : '—'}
            </p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              {balancesConfirmed
                ? formatGroupCountLabel(oweGroupCount)
                : groupsStatus === 'error' || anyFinancialError
                  ? 'Unavailable until sync succeeds'
                  : 'Loading balances…'}
            </p>
          </div>

          <div className="editorial-card min-w-0 p-3.5 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                You get
              </span>
              <span className="pill-receive rounded-full px-2 py-0.5 text-[11px] font-semibold">
                Receive
              </span>
            </div>
            <p className="amount amount-receive mt-3 text-xl font-extrabold tracking-tight min-[380px]:text-2xl sm:text-3xl">
              {balancesConfirmed ? formatPaiseToInr(homeProjection.totalYouGetPaise) : '—'}
            </p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              {balancesConfirmed
                ? formatGroupCountLabel(getGroupCount)
                : groupsStatus === 'error' || anyFinancialError
                  ? 'Unavailable until sync succeeds'
                  : 'Loading balances…'}
            </p>
          </div>
        </div>
      </section>

      {/* B2. In-app Payment Notifications */}
      {notifications.length > 0 && onConfirmPayment && onRejectPayment && (
        <section aria-labelledby="payment-notifications-heading" className="space-y-3">
          <div className="flex items-baseline justify-between gap-2">
            <h2
              id="payment-notifications-heading"
              className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]"
            >
              Payment requests
            </h2>
            <span className="tabular-nums text-xs font-medium text-[var(--text-secondary)]">
              {notifications.filter((n) => n.status === 'PENDING_CONFIRMATION').length} pending
            </span>
          </div>
          <PaymentNotificationsList
            notifications={notifications}
            currentUserMemberIdsByGroup={currentUserMemberIdsByGroup}
            onConfirmPayment={onConfirmPayment}
            onRejectPayment={onRejectPayment}
            onConfirmRefund={onConfirmRefund}
            onRejectRefund={onRejectRefund}
          />
        </section>
      )}

      {/* C. Your Groups + D. Create / Join Group Actions */}
      <section aria-labelledby="groups-heading" className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-baseline gap-2.5">
            <h2
              id="groups-heading"
              className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]"
            >
              Your groups
            </h2>
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {groups.length} active
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={openCreateGroupModal}
              className="inline-flex min-h-12 items-center justify-center gap-1.5 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
            >
              <PlusIcon className="h-4 w-4" />
              <span>Create Group</span>
            </button>
            <button
              type="button"
              onClick={openJoinGroupModal}
              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-transparent px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
            >
              Join Group
            </button>
          </div>
        </div>

        {groups.length === 0 ? (
          groupsStatus === 'loading' || groupsStatus === 'idle' ? (
            <div className="editorial-card p-6 text-center" role="status">
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Loading your groups…
              </p>
            </div>
          ) : groupsStatus === 'error' ? (
            <div className="editorial-card p-6 text-center">
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Groups could not be loaded
              </p>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                Retry the groups request. An empty list is not shown until the load succeeds.
              </p>
            </div>
          ) : (
          <div className="editorial-card p-6 text-center">
            <p className="text-sm font-semibold text-[var(--text-primary)]">
              No groups yet
            </p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              Create a group above or join an existing group with an invite code.
            </p>
          </div>
          )
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {groups.map((group) => {
              const proj = homeProjection.groupProjections[group.id];
              const finStatus = financialStatuses[group.id];
              const isFinError = finStatus === 'error';
              const isFinLoading = finStatus !== 'success' && !isFinError;
              const direction = proj?.direction ?? 'settled';
              const isReceive = direction === 'receive';
              const isGive = direction === 'give';
              const pillClass = isFinLoading || isFinError
                ? 'border border-[var(--border-default)] bg-[var(--bg-page)] text-[var(--text-secondary)]'
                : isReceive
                  ? 'pill-receive'
                  : isGive
                    ? 'pill-give'
                    : 'border border-[var(--border-default)] bg-[var(--bg-page)] text-[var(--text-secondary)]';
              const pillLabel = isFinLoading
                ? 'Loading…'
                : isFinError
                  ? 'Sync error'
                  : isReceive
                    ? 'You get'
                    : isGive
                      ? 'You owe'
                      : 'Settled';
              const amountClass = isFinLoading || isFinError
                ? 'text-[var(--text-secondary)]'
                : isReceive
                  ? 'amount-receive'
                  : isGive
                    ? 'amount-give'
                    : 'text-[var(--text-secondary)]';
              return (
                <button
                  key={group.id}
                  type="button"
                  onClick={() => onSelectGroup(group.id)}
                  aria-label={`Open ${group.name} group`}
                  className="editorial-card group flex w-full flex-col justify-between gap-4 p-4 text-left transition-colors hover:border-[var(--color-ink-black)]/35 sm:p-5"
                >
                  <div className="flex w-full items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="font-[var(--font-heading)] text-base font-bold text-[var(--text-primary)]">
                        {group.name}
                      </h3>
                      <p className="mt-1 inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                        <UsersIcon className="h-3.5 w-3.5 shrink-0" />
                        <span>{group.memberCount} members</span>
                      </p>
                    </div>

                    <span
                      className={`${pillClass} shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold`}
                    >
                      {pillLabel}
                    </span>
                  </div>

                  <div className="flex w-full items-end justify-between gap-3 border-t border-[var(--border-default)] pt-3">
                    <div className="min-w-0">
                      {group.lastRideLabel && (
                        <p className="truncate text-xs text-[var(--text-secondary)]">
                          {group.lastRideLabel}
                        </p>
                      )}
                      <p className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-[var(--text-primary)]">
                        <span>Open group</span>
                        <ChevronRightIcon className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                      </p>
                    </div>

                    <span
                      className={`amount shrink-0 text-lg font-extrabold ${amountClass}`}
                    >
                      {isFinLoading || isFinError
                        ? '—'
                        : formatPaiseToInr(proj?.absNetPaise ?? 0)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* E. Recent Activity Section */}
      <section aria-labelledby="recent-activity-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-baseline gap-2.5">
            <h2
              id="recent-activity-heading"
              className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]"
            >
              Recent activity
            </h2>
            <span className="tabular-nums text-xs font-medium text-[var(--text-secondary)]">
              {activities.length > 0
                ? isActivityExpanded
                  ? `${activities.length} total`
                  : `Latest ${visibleActivities.length} of ${activities.length}`
                : 'Latest updates'}
            </span>
          </div>

          {hasMoreActivities && (
            <button
              type="button"
              onClick={() => setShowAllActivities((prev) => !prev)}
              aria-expanded={isActivityExpanded}
              aria-controls="recent-activity-list"
              className="inline-flex min-h-11 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
            >
              {isActivityExpanded ? 'Show less' : `View all (${activities.length})`}
            </button>
          )}
        </div>

        {activities.length === 0 ? (
          <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]">
            {groupsUnresolved || anyFinancialLoading
              ? 'Loading activity…'
              : anyFinancialError
                ? 'Activity is unavailable until the failed group sync succeeds.'
                : 'No recent activity yet.'}
          </div>
        ) : (
          <div className="editorial-card overflow-hidden">
            <ul
              id="recent-activity-list"
              data-testid="recent-activity-list"
              className="m-0 max-h-72 list-none divide-y divide-[var(--border-default)] overflow-y-auto overscroll-contain p-0 sm:max-h-80"
            >
              {visibleActivities.map((item) => {
                const isReceive = item.direction === 'receive';
                return (
                  <li
                    key={item.id}
                    className="flex items-start justify-between gap-3 px-3.5 py-2.5 sm:items-center sm:gap-4 sm:px-5 sm:py-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="text-xs font-semibold text-[var(--text-primary)] sm:text-sm">
                          {item.type}
                        </span>
                        <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                          {item.groupName}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs leading-snug text-[var(--text-secondary)]">
                        <span>{item.detail}</span>
                        <span aria-hidden="true"> · </span>
                        <span className="tabular-nums whitespace-nowrap">{item.timestamp}</span>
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
          </div>
        )}
      </section>

      {/* Create Group Modal */}
      <Modal
        isOpen={activeModal?.type === 'create-group'}
        onClose={closeModal}
        title="Create Group"
        description="Set up a shared rickshaw group for your regular commute or friends."
        titleId="create-group-title"
      >
        {unresolvedCreate ? (
          <div className="space-y-4">
            <div
              role="alert"
              className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] p-4"
            >
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Group &ldquo;{unresolvedCreate.name}&rdquo; was created, but its members could not be loaded.
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                {createError || 'Membership was not confirmed. Creating the group again was not retried.'}
              </p>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void handleRetryGroupLoad()}
                disabled={isSubmitting}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {isSubmitting ? 'Loading members…' : 'Retry loading members'}
              </button>
            </div>
          </div>
        ) : createSubmittedName ? (
          <div className="space-y-4">
            <div
              role="status"
              className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] p-4"
            >
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Group &ldquo;{createSubmittedName}&rdquo; created
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                Your group has been created and you are an admin.
              </p>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={closeModal}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleCreateSubmit} noValidate className="space-y-4">
            <div>
              <label
                htmlFor="create-group-name"
                className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
              >
                Group name
              </label>
              <input
                id="create-group-name"
                type="text"
                disabled={isSubmitting}
                value={groupName}
                onChange={handleGroupNameChange}
                placeholder="e.g. Morning Metro Pool"
                className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm disabled:opacity-60"
                autoFocus
              />
              {createError && (
                <p
                  role="alert"
                  className="mt-1.5 text-xs font-medium text-[var(--color-to-give)]"
                >
                  {createError}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="create-group-route"
                className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
              >
                Usual route (optional)
              </label>
              <input
                id="create-group-route"
                type="text"
                disabled={isSubmitting}
                value={groupRoute}
                onChange={handleGroupRouteChange}
                placeholder="e.g. Station to Campus Gate"
                className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm disabled:opacity-60"
              />
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={closeModal}
                disabled={isSubmitting}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {isSubmitting ? 'Creating...' : 'Create Group'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Join Group Modal */}
      <Modal
        isOpen={activeModal?.type === 'join-group'}
        onClose={closeModal}
        title="Join Group"
        description="Enter an invite code shared by a group member."
        titleId="join-group-title"
      >
        {joinSubmittedResult ? (
          <div className="space-y-4">
            <div
              role="status"
              className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] p-4"
            >
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Joined group successfully!
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                You are now a member of this group.
              </p>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={closeModal}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleJoinSubmit} noValidate className="space-y-4">
            <div>
              <label
                htmlFor="join-invite-code"
                className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
              >
                Invite code
              </label>
              <input
                id="join-invite-code"
                type="text"
                disabled={isSubmittingJoin}
                value={inviteCode}
                onChange={handleInviteCodeChange}
                placeholder="e.g. 4f8a3c1e2b0d9f8e7a6b5c4d3e2f1a0b"
                className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm disabled:opacity-60"
                autoFocus
              />
              {joinError && (
                <p
                  role="alert"
                  className="mt-1.5 text-xs font-medium text-[var(--color-to-give)]"
                >
                  {joinError}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={closeModal}
                disabled={isSubmittingJoin}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmittingJoin}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {isSubmittingJoin ? 'Joining...' : 'Join Group'}
              </button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
