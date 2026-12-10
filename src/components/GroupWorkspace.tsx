import { useRef, useState, type ReactNode } from 'react';
import {
  formatInr,
  type ActivityItem,
  type GroupMember,
  type GroupSection,
  type GroupSummary,
} from '../data/mockData';
import type { LedgerRide, PaymentNotification, SettlementStatus } from '../types/finance';
import { formatPaiseToInr } from '../utils/money';
import type {
  GroupProjection,
  OutstandingDebtSummary,
} from '../utils/projections';
import {
  ArrowLeftIcon,
  CheckCircleIcon,
  ClockIcon,
  PlusIcon,
  UsersIcon,
  XCircleIcon,
} from './Icons';
import { PaymentNotificationsList } from './PaymentNotificationsList';
import {
  RecordPaymentModal,
  type PaymentModalMode,
  type ReportPaymentFormPayload,
} from './RecordPaymentModal';
import {
  ReportRefundModal,
  type ReportRefundFormPayload,
} from './ReportRefundModal';
import { InviteManagementModal } from './InviteManagementModal';
import { GroupChatPanel } from './GroupChatPanel';
import { Modal } from './Modal';
import { generateIdempotencyKey } from '../lib/groupService';
import type { PendingPaymentSubmission } from '../utils/pendingPaymentSubmissions';
import type { PendingUpiIntent } from '../utils/pendingUpiIntents';
import { formatPaiseToInr as formatPendingPaise } from '../utils/money';
import type { RefundObligationSummary } from '../utils/projections';

interface GroupWorkspaceProps {
  group: GroupSummary;
  /** Authenticated user ID (`auth.uid()`) used for private group chat synchronization. */
  currentUserId?: string | null;
  /** Whether the selected group is still confirmed accessible in application state. */
  isGroupAccessible?: boolean;
  /** Active members for this group, pre-fetched from Supabase (Phase 5.5.2). */
  members?: ReadonlyArray<GroupMember>;
  projection: GroupProjection;
  activities: ActivityItem[];
  notifications?: ReadonlyArray<PaymentNotification>;
  activeSection: GroupSection;
  onSelectSection: (section: GroupSection) => void;
  onBack: () => void;
  onAddRide: (groupId: string) => void;
  onReportPayment?: (payload: ReportPaymentFormPayload) => void;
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
  onReportRefund?: (payload: ReportRefundFormPayload) => void | Promise<void>;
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
  onLeaveGroup?: (groupId: string, idempotencyKey?: string) => Promise<unknown>;
  onRemoveMember?: (groupId: string, targetMemberId: string, idempotencyKey?: string) => Promise<unknown>;
  onChangeMemberRole?: (groupId: string, targetMemberId: string, newRole: 'ADMIN' | 'MEMBER', idempotencyKey?: string) => Promise<unknown>;
  onCancelRide?: (groupId: string, rideId: string, idempotencyKey?: string) => Promise<unknown>;
  financialStatus?: 'idle' | 'loading' | 'success' | 'error';
  financialError?: string | null;
  onRetryFinancials?: (groupId: string) => void;
  pendingPaymentSubmission?: PendingPaymentSubmission | null;
  onRetryPendingPayment?: () => void;
  pendingUpiIntent?: PendingUpiIntent | null;
  onResolvePendingUpiIntentYes?: (intent: PendingUpiIntent) => void;
  onResolvePendingUpiIntentNo?: () => void;
  onIntentLaunched?: (intent: PendingUpiIntent) => void;
  onIntentCleared?: () => void;
}

const GROUP_SECTIONS: { id: GroupSection; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'rides', label: 'Rides' },
  { id: 'settlements', label: 'Settlements' },
  { id: 'chat', label: 'Chat' },
];

const SETTLEMENT_STATUS_META: Record<
  SettlementStatus,
  { label: string; icon: ReactNode; badgeClass: string }
> = {
  CONFIRMED: {
    label: 'Confirmed',
    icon: <CheckCircleIcon className="h-3.5 w-3.5 shrink-0" />,
    badgeClass:
      'border-[var(--color-success-green)]/25 bg-[var(--color-success-green)]/10 text-[var(--color-success-green)]',
  },
  PENDING: {
    label: 'Pending',
    icon: <ClockIcon className="h-3.5 w-3.5 shrink-0" />,
    badgeClass:
      'border-[var(--color-warning-amber)]/25 bg-[var(--color-warning-amber)]/10 text-[var(--color-warning-amber)]',
  },
  REJECTED: {
    label: 'Rejected',
    icon: <XCircleIcon className="h-3.5 w-3.5 shrink-0" />,
    badgeClass:
      'border-[var(--color-to-give)]/25 bg-[var(--bg-to-give)] text-[var(--color-to-give)]',
  },
};

export function GroupWorkspace({
  group,
  currentUserId = null,
  isGroupAccessible = true,
  members,
  projection,
  activities: allActivities,
  notifications = [],
  activeSection,
  onSelectSection,
  onBack,
  onAddRide,
  onReportPayment,
  onConfirmPayment,
  onRejectPayment,
  onReportRefund,
  onConfirmRefund,
  onRejectRefund,
  onLeaveGroup,
  onRemoveMember,
  onChangeMemberRole,
  onCancelRide,
  financialStatus = 'success',
  financialError = null,
  onRetryFinancials,
  pendingPaymentSubmission = null,
  onRetryPendingPayment,
  pendingUpiIntent = null,
  onResolvePendingUpiIntentYes,
  onResolvePendingUpiIntentNo,
  onIntentLaunched,
  onIntentCleared,
}: GroupWorkspaceProps) {
  const [recordingDebt, setRecordingDebt] =
    useState<OutstandingDebtSummary | null>(null);
  const [recordingMode, setRecordingMode] =
    useState<PaymentModalMode>('DIRECT_UPI');
  const [recordingInitialAmountPaise, setRecordingInitialAmountPaise] =
    useState<number | undefined>(undefined);
  const [reportingRefundObligation, setReportingRefundObligation] =
    useState<RefundObligationSummary | null>(null);
  const [inFlightRefundOps, setInFlightRefundOps] = useState<
    Record<string, 'confirming' | 'rejecting'>
  >({});
  const inFlightRefundRef = useRef<Record<string, boolean>>({});
  const [isInviteModalOpen, setIsInviteModalOpen] = useState(false);

  // Membership modal states
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState<{
    memberId: string;
    displayName: string;
    netPaise: number;
  } | null>(null);
  const [confirmingRoleChange, setConfirmingRoleChange] = useState<{
    memberId: string;
    displayName: string;
    currentRole: 'ADMIN' | 'MEMBER';
    newRole: 'ADMIN' | 'MEMBER';
  } | null>(null);

  const [membershipActionError, setMembershipActionError] = useState<string | null>(null);
  const [isSubmittingMembershipAction, setIsSubmittingMembershipAction] = useState(false);

  // Stable idempotency keys
  const [membershipIdempotencyKey, setMembershipIdempotencyKey] = useState<string>(generateIdempotencyKey());

  // Cancellation modal state (Phase 5.6.4)
  const [confirmingCancelRide, setConfirmingCancelRide] = useState<LedgerRide | null>(null);
  const [cancelRideError, setCancelRideError] = useState<string | null>(null);
  const [isCancellingRide, setIsCancellingRide] = useState(false);
  // Map of rideId -> active idempotencyKey to preserve keys across dialog dismissal and reopening
  const [cancelIdempotencyKeys, setCancelIdempotencyKeys] = useState<Record<string, string>>({});
  const isCancellingRideRef = useRef(false);

  const groupMembers = (members ?? []).filter((m) => m.groupId === group.id);
  const currentUserMember = groupMembers.find((m) => m.isCurrentUser);
  const currentUserMemberId = currentUserMember?.id;
  const resolvedCurrentUserId = currentUserId ?? currentUserMember?.userId ?? null;
  const hasActiveMembership =
    groupMembers.length === 0 || Boolean(currentUserMember);
  const isChatEnabled =
    activeSection === 'chat' &&
    isGroupAccessible &&
    hasActiveMembership &&
    Boolean(group.id) &&
    Boolean(resolvedCurrentUserId);
  const isCurrentUserAdmin = currentUserMember?.role === 'ADMIN';
  const groupNotifications = notifications.filter((n) => n.groupId === group.id);
  const {
    memberBalances,
    direction,
    absNetPaise,
    totalMembersOwePaise,
    totalMembersReceivePaise,
    smartSettlements,
    rideHistory,
    settlements,
    outstandingDebts,
    refunds = [],
    refundObligations = [],
  } = projection;

  const handleRefundAction = async (
    refundId: string,
    kind: 'confirming' | 'rejecting',
    fn: () => void | Promise<void>,
  ) => {
    if (inFlightRefundRef.current[refundId] || inFlightRefundOps[refundId]) return;
    inFlightRefundRef.current[refundId] = true;
    setInFlightRefundOps((prev) => ({ ...prev, [refundId]: kind }));
    try {
      await Promise.resolve(fn());
    } catch {
      // Callers (e.g. App.tsx) surface errors via global alert banner.
    } finally {
      delete inFlightRefundRef.current[refundId];
      setInFlightRefundOps((prev) => {
        const next = { ...prev };
        delete next[refundId];
        return next;
      });
    }
  };

  const activities = allActivities.filter((a) => a.groupId === group.id);

  const isFinancialPending = financialStatus === 'loading' || financialStatus === 'idle';
  const isFinancialError = financialStatus === 'error';

  const headerPillClass = isFinancialPending || isFinancialError
    ? 'border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
    : direction === 'receive'
      ? 'pill-receive'
      : direction === 'give'
        ? 'pill-give'
        : 'border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)]';
  const headerPillLabel = isFinancialPending
    ? 'Loading…'
    : isFinancialError
      ? 'Sync error'
      : direction === 'receive'
        ? 'You get'
        : direction === 'give'
          ? 'You owe'
          : 'Settled';

  return (
    <div className="space-y-6">
      {/* Workspace Header */}
      <header className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-12 items-center gap-2 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-2 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
          >
            <ArrowLeftIcon className="h-4 w-4" />
            <span>Back to groups</span>
          </button>

          <div className="flex items-center gap-2">
            {currentUserMember && (
              <button
                type="button"
                onClick={() => {
                  setMembershipActionError(null);
                  setMembershipIdempotencyKey(generateIdempotencyKey());
                  setConfirmingLeave(true);
                }}
                className="inline-flex min-h-12 items-center gap-2 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-semibold text-[var(--color-to-give)] transition-colors hover:bg-[var(--bg-subtle)] sm:text-sm"
              >
                Leave Group
              </button>
            )}
            <button
              type="button"
              onClick={() => onAddRide(group.id)}
              className="inline-flex min-h-12 items-center gap-2 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-4 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
            >
              <PlusIcon className="h-4 w-4" />
              <span>Add Ride</span>
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="font-[var(--font-heading)] text-3xl font-extrabold tracking-tight text-[var(--text-primary)] sm:text-4xl">
              {group.name}
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <UsersIcon className="h-4 w-4 text-[var(--text-secondary)]" />
                <span>{group.memberCount} members</span>
              </span>
              {group.description && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{group.description}</span>
                </>
              )}
            </div>
          </div>

          <span
            className={`${headerPillClass} inline-flex w-fit shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold`}
          >
            <span>{headerPillLabel}</span>
            <span className="amount font-bold">
              {isFinancialPending || isFinancialError
                ? '—'
                : formatPaiseToInr(absNetPaise)}
            </span>
          </span>
        </div>

        {/* Group Section Tabs */}
        <div
          role="tablist"
          aria-label={`${group.name} workspace sections`}
          className="grid grid-cols-4 gap-1 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-1"
        >
          {GROUP_SECTIONS.map((section) => {
            const isSelected = activeSection === section.id;
            return (
              <button
                key={section.id}
                type="button"
                role="tab"
                id={`group-tab-${section.id}`}
                aria-selected={isSelected}
                aria-controls={`group-panel-${section.id}`}
                onClick={() => onSelectSection(section.id)}
                className={`flex min-h-12 items-center justify-center rounded-[calc(var(--radius-button)-4px)] px-2 py-2 text-xs font-semibold transition-colors sm:px-3 sm:text-sm ${
                  isSelected
                    ? 'bg-[var(--color-ink-black)] text-[var(--color-card-white)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-page)] hover:text-[var(--text-primary)]'
                }`}
              >
                {section.label}
              </button>
            );
          })}
        </div>
      </header>

      {/* Financial loading or error banners */}
      {financialStatus === 'loading' && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--text-secondary)]"
        >
          Loading financial records for {group.name}…
        </div>
      )}

      {financialStatus === 'error' && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-[var(--radius-button)] border border-[var(--color-error,#dc2626)] bg-[var(--bg-surface)] px-4 py-3 text-sm"
        >
          <p className="text-[var(--color-error,#dc2626)]">
            {financialError ?? 'Failed to load financial data for this group.'}
          </p>
          {onRetryFinancials && (
            <button
              type="button"
              onClick={() => onRetryFinancials(group.id)}
              className="shrink-0 font-semibold text-[var(--color-ink-black)] underline hover:opacity-80"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {/* Pending UPI Intent Recovery Banner */}
      {pendingUpiIntent &&
        pendingUpiIntent.groupId === group.id &&
        !pendingPaymentSubmission && (
          <div
            role="region"
            aria-label="Pending UPI payment recovery"
            className="rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-4 space-y-3 shadow-xs"
          >
            <div className="space-y-1">
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Recent UPI Payment Attempt
              </p>
              <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
                You recently opened a UPI app to pay{' '}
                <span className="font-semibold text-[var(--text-primary)] font-[var(--font-numeric)]">
                  {formatPendingPaise(pendingUpiIntent.amountPaise)}
                </span>{' '}
                to{' '}
                <span className="font-semibold text-[var(--text-primary)]">
                  {pendingUpiIntent.creditorDisplayName}
                </span>{' '}
                in <span className="font-semibold text-[var(--text-primary)]">{group.name}</span>. Did you complete this payment?
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => onResolvePendingUpiIntentYes?.(pendingUpiIntent)}
                className="inline-flex min-h-10 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-4 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
              >
                Yes, I made the payment
              </button>
              <button
                type="button"
                onClick={() => onResolvePendingUpiIntentNo?.()}
                className="inline-flex min-h-10 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-3.5 py-2 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
              >
                No, I didn&apos;t pay
              </button>
            </div>
          </div>
        )}

      {/* Section Panels */}
      {activeSection === 'overview' && (
        <div
          role="tabpanel"
          id="group-panel-overview"
          aria-labelledby="group-tab-overview"
          className="space-y-6"
        >
          {/* Group Balance Summary */}
          <section aria-labelledby="group-balance-heading">
            <h2 id="group-balance-heading" className="sr-only">
              Group balance summary
            </h2>
            <div className="grid grid-cols-2 gap-3 sm:gap-4">
              <div className="editorial-card min-w-0 p-3.5 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                    Members owe
                  </span>
                  <span className="pill-give rounded-full px-2 py-0.5 text-[11px] font-semibold">
                    Owed
                  </span>
                </div>
                <p className="amount amount-give mt-3 text-xl font-extrabold tracking-tight min-[380px]:text-2xl sm:text-3xl">
                  {isFinancialPending || isFinancialError
                    ? '—'
                    : formatPaiseToInr(totalMembersOwePaise)}
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  Across {group.name}
                </p>
              </div>

              <div className="editorial-card min-w-0 p-3.5 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                    To receive
                  </span>
                  <span className="pill-receive rounded-full px-2 py-0.5 text-[11px] font-semibold">
                    Receive
                  </span>
                </div>
                <p className="amount amount-receive mt-3 text-xl font-extrabold tracking-tight min-[380px]:text-2xl sm:text-3xl">
                  {isFinancialPending || isFinancialError
                    ? '—'
                    : formatPaiseToInr(totalMembersReceivePaise)}
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  {group.memberCount} members total
                </p>
              </div>
            </div>
          </section>

          {/* Member Summary */}
          <section aria-labelledby="group-members-heading" className="space-y-3">
            <div className="flex items-baseline justify-between">
              <h2
                id="group-members-heading"
                className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]"
              >
                Members
              </h2>
              <div className="flex items-center gap-3">
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  {memberBalances.length} in group
                </span>
                {isCurrentUserAdmin && (
                  <button
                    type="button"
                    onClick={() => setIsInviteModalOpen(true)}
                    className="min-h-12 px-2 text-xs font-semibold text-[var(--text-primary)] underline-offset-4 hover:underline"
                  >
                    Manage Invites
                  </button>
                )}
              </div>
            </div>

            <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
              {memberBalances.map((member) => {
                const isCurrentUser = member.memberId === currentUserMemberId;
                const memberData = groupMembers.find((m) => m.id === member.memberId);
                const role = memberData?.role ?? 'MEMBER';
                const isAdmin = role === 'ADMIN';

                const statusLabel = isFinancialPending
                  ? 'Loading…'
                  : isFinancialError
                    ? 'Unavailable'
                    : member.netPaise > 0
                      ? 'Gets back'
                      : member.netPaise < 0
                        ? 'Owes'
                        : 'Settled';
                const amountClass =
                  member.netPaise > 0
                    ? 'amount-receive'
                    : member.netPaise < 0
                      ? 'amount-give'
                      : 'text-[var(--text-secondary)]';

                return (
                  <li
                    key={member.memberId}
                    className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-semibold text-[var(--text-primary)]">
                          {member.displayName}
                          {isCurrentUser && (
                            <span className="ml-1.5 text-xs font-normal text-[var(--text-secondary)]">
                              (You)
                            </span>
                          )}
                        </p>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
                            isAdmin
                              ? 'border border-[var(--color-brand)]/30 bg-[var(--color-brand)]/10 text-[var(--color-brand)]'
                              : 'border border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {isAdmin ? 'Admin' : 'Member'}
                        </span>
                      </div>
                      <p className="text-xs text-[var(--text-secondary)]">
                        {statusLabel}
                      </p>
                    </div>

                    <div className="flex items-center justify-between gap-3 sm:justify-end">
                      <span className={`amount shrink-0 text-sm font-bold ${amountClass}`}>
                        {isFinancialPending || isFinancialError
                          ? '—'
                          : member.netPaise === 0
                            ? '₹0'
                            : formatPaiseToInr(Math.abs(member.netPaise))}
                      </span>

                      {/* Admin member-management actions for other active members */}
                      {isCurrentUserAdmin && !isCurrentUser && (
                        <div className="flex items-center gap-1.5">
                          {isAdmin ? (
                            <button
                              type="button"
                              onClick={() => {
                                setMembershipActionError(null);
                                setMembershipIdempotencyKey(generateIdempotencyKey());
                                setConfirmingRoleChange({
                                  memberId: member.memberId,
                                  displayName: member.displayName,
                                  currentRole: 'ADMIN',
                                  newRole: 'MEMBER',
                                });
                              }}
                              className="rounded-[var(--radius-field)] border border-[var(--border-default)] px-2 py-1 text-xs font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                            >
                              Demote
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setMembershipActionError(null);
                                setMembershipIdempotencyKey(generateIdempotencyKey());
                                setConfirmingRoleChange({
                                  memberId: member.memberId,
                                  displayName: member.displayName,
                                  currentRole: 'MEMBER',
                                  newRole: 'ADMIN',
                                });
                              }}
                              className="rounded-[var(--radius-field)] border border-[var(--border-default)] px-2 py-1 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                            >
                              Promote
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              setMembershipActionError(null);
                              setMembershipIdempotencyKey(generateIdempotencyKey());
                              setConfirmingRemove({
                                memberId: member.memberId,
                                displayName: member.displayName,
                                netPaise: member.netPaise,
                              });
                            }}
                            className="rounded-[var(--radius-field)] border border-[var(--color-to-give)]/40 px-2 py-1 text-xs font-semibold text-[var(--color-to-give)] hover:bg-[var(--bg-to-give)]"
                          >
                            Remove
                          </button>
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>

          {/* Recent Rides Preview */}
          <section aria-labelledby="group-recent-rides-heading" className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2
                id="group-recent-rides-heading"
                className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]"
              >
                Recent rides
              </h2>
              {rideHistory.length > 0 && (
                <button
                  type="button"
                  onClick={() => onSelectSection('rides')}
                  className="min-h-12 px-2 text-xs font-semibold text-[var(--text-primary)] underline-offset-4 hover:underline"
                >
                  View all ({rideHistory.length})
                </button>
              )}
            </div>

            {isFinancialPending ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]" role="status">
                Loading rides…
              </div>
            ) : isFinancialError ? (
              <div className="editorial-card p-5 text-sm text-[var(--color-error,#dc2626)]" role="alert">
                Rides could not be loaded.
              </div>
            ) : rideHistory.length === 0 ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]">
                No rides recorded in this group yet.
              </div>
            ) : (
              <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
                {rideHistory.slice(0, 2).map(({ ride }) => (
                  <li
                    key={ride.id}
                    className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-5"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[var(--text-primary)]">
                        {ride.description}
                      </p>
                      <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                        Paid by {ride.paidByNameSnapshot} · {ride.dateTimeLabel}
                      </p>
                    </div>
                    <span className="amount shrink-0 text-sm font-bold text-[var(--text-primary)]">
                      {formatPaiseToInr(ride.totalPaise)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Recent Group Activity */}
          <section aria-labelledby="group-activity-heading" className="space-y-3">
            <h2
              id="group-activity-heading"
              className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]"
            >
              Recent group activity
            </h2>

            {isFinancialPending ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]" role="status">
                Loading activity…
              </div>
            ) : isFinancialError ? (
              <div className="editorial-card p-5 text-sm text-[var(--color-error,#dc2626)]" role="alert">
                Activity could not be loaded for {group.name}.
              </div>
            ) : activities.length === 0 ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]">
                No recent activity for {group.name}.
              </div>
            ) : (
              <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
                {activities.map((item) => {
                  const isReceive = item.direction === 'receive';
                  return (
                    <li
                      key={item.id}
                      className="flex items-start justify-between gap-3 px-4 py-3.5 sm:items-center sm:px-5"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[var(--text-primary)]">
                          {item.type}
                        </p>
                        <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                          {item.detail} · {item.timestamp}
                        </p>
                      </div>
                      <span
                        className={`amount shrink-0 text-sm font-bold ${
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
        </div>
      )}

      {activeSection === 'rides' && (
        <section
          role="tabpanel"
          id="group-panel-rides"
          aria-labelledby="group-tab-rides"
          className="space-y-3"
        >
          <div className="flex items-baseline justify-between">
            <h2 className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]">
              Ride history
            </h2>
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {rideHistory.length} {rideHistory.length === 1 ? 'ride' : 'rides'}
            </span>
          </div>

          {isFinancialPending ? (
            <div className="editorial-card p-6 text-center">
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                Loading rides…
              </p>
            </div>
          ) : isFinancialError ? (
            <div className="editorial-card p-6 text-center">
              <p className="text-sm font-semibold text-[var(--color-error,#dc2626)]">
                Failed to load rides
              </p>
            </div>
          ) : rideHistory.length === 0 ? (
            <div className="editorial-card p-6 text-center">
              <p className="text-sm font-semibold text-[var(--text-primary)]">
                No rides yet
              </p>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                Shared rickshaw fares for {group.name} will appear here.
              </p>
            </div>
          ) : (
            <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
              {rideHistory.map(({ ride, debts }) => {
                const totalRemainingDebt = debts.reduce(
                  (sum, d) => sum + d.remainingDebtPaise,
                  0,
                );
                const totalRefundDue = debts.reduce(
                  (sum, d) => sum + d.refundDuePaise,
                  0,
                );
                const totalRefunded = debts.reduce(
                  (sum, d) => sum + d.refundedPaise,
                  0,
                );
                const rideObligations =
                  ride.status === 'CANCELLED'
                    ? refundObligations.filter((o) => o.rideId === ride.id)
                    : [];
                const rideRefunds =
                  ride.status === 'CANCELLED'
                    ? refunds.filter((r) => {
                        if (
                          r.allocations.some((a) => a.rideId === ride.id) ||
                          r.reservedAllocations.some((a) => a.rideId === ride.id)
                        ) {
                          return true;
                        }
                        if (r.originalSettlementId) {
                          const linkedSettlement = settlements.find(
                            (s) => s.id === r.originalSettlementId,
                          );
                          return Boolean(
                            linkedSettlement?.allocations.some(
                              (a) => a.rideId === ride.id,
                            ),
                          );
                        }
                        return false;
                      })
                    : [];

                return (
                  <li
                    key={ride.id}
                    className="space-y-3 px-4 py-4 sm:px-5"
                  >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-sm font-semibold text-[var(--text-primary)]">
                            {ride.description}
                          </p>
                          {ride.status === 'CANCELLED' && (
                            <span className="pill-give rounded-full px-2 py-0.5 text-[11px] font-semibold">
                              Cancelled
                            </span>
                          )}
                          {ride.status === 'CANCELLED' &&
                            totalRefundDue === 0 &&
                            totalRefunded > 0 && (
                              <span className="pill-receive rounded-full px-2 py-0.5 text-[11px] font-semibold">
                                Refunded
                              </span>
                            )}
                        </div>
                        <p className="mt-1 text-xs text-[var(--text-secondary)]">
                          <span>{ride.dateTimeLabel}</span>
                          <span aria-hidden="true"> · </span>
                          <span>Paid by {ride.paidByNameSnapshot}</span>
                          <span aria-hidden="true"> · </span>
                          <span>{ride.shares.length} participants</span>
                        </p>
                        <p className="mt-1 text-xs text-[var(--text-secondary)]">
                          {ride.status === 'CANCELLED'
                            ? totalRefundDue > 0
                              ? `Refund due: ${formatPaiseToInr(totalRefundDue)}`
                              : totalRefunded > 0
                                ? `Cancelled · Refunded ${formatPaiseToInr(totalRefunded)}`
                                : 'Cancelled · No refund due'
                            : totalRemainingDebt > 0
                              ? `Outstanding: ${formatPaiseToInr(totalRemainingDebt)}`
                              : 'Fully settled'}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center justify-between gap-3 sm:justify-end">
                        <span className="amount text-base font-extrabold text-[var(--text-primary)]">
                          {formatPaiseToInr(ride.totalPaise)}
                        </span>
                        {ride.status === 'ACTIVE' &&
                          (isCurrentUserAdmin ||
                            (currentUserMemberId &&
                              (ride.paidByMemberId === currentUserMemberId ||
                                ride.createdByMemberId === currentUserMemberId))) &&
                          onCancelRide && (
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmingCancelRide(ride);
                                setCancelRideError(null);
                                // Preserve existing idempotency key if one was already generated for this ride,
                                // otherwise generate a new key for this cancellation attempt.
                                setCancelIdempotencyKeys((prev) => {
                                  if (prev[ride.id]) return prev;
                                  return { ...prev, [ride.id]: generateIdempotencyKey() };
                                });
                              }}
                              className="inline-flex min-h-8 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-2.5 py-1 text-xs font-semibold text-[var(--color-to-give)] transition-colors hover:bg-[var(--bg-to-give)]"
                            >
                              Cancel Ride
                            </button>
                          )}
                      </div>
                    </div>

                    {(rideObligations.length > 0 || rideRefunds.length > 0) && (
                      <div className="space-y-2 rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3">
                        {rideObligations.map((obligation) => {
                          const canReport =
                            onReportRefund !== undefined &&
                            currentUserMemberId === obligation.refundingMemberId &&
                            obligation.availableRefundablePaise > 0;
                          return (
                            <div
                              key={`${obligation.originalSettlementId}:${obligation.rideId}`}
                              className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
                            >
                              <div className="min-w-0">
                                <p className="text-xs font-semibold text-[var(--text-primary)]">
                                  {obligation.refundingDisplayName} owes refund of{' '}
                                  {formatPaiseToInr(obligation.refundDuePaise)} to{' '}
                                  {obligation.receivingDisplayName}
                                </p>
                                <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                                  Confirmed paid:{' '}
                                  {formatPaiseToInr(obligation.confirmedPaidPaise)}
                                  {obligation.confirmedRefundedPaise > 0
                                    ? ` · Refunded: ${formatPaiseToInr(obligation.confirmedRefundedPaise)}`
                                    : ''}
                                  {obligation.pendingReservedPaise > 0
                                    ? ` · Pending confirmation: ${formatPaiseToInr(obligation.pendingReservedPaise)}`
                                    : ''}
                                </p>
                              </div>
                              {canReport && (
                                <button
                                  type="button"
                                  onClick={() => setReportingRefundObligation(obligation)}
                                  className="inline-flex min-h-10 shrink-0 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-3.5 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
                                >
                                  Report Refund Sent
                                </button>
                              )}
                            </div>
                          );
                        })}

                        {rideRefunds.map((refund) => {
                          const statusMeta = SETTLEMENT_STATUS_META[refund.status];
                          const isRefunder =
                            currentUserMemberId === refund.refundingMemberId;
                          const isReceiver =
                            currentUserMemberId === refund.receivingMemberId;
                          const opState = inFlightRefundOps[refund.id];
                          const isActionInFlight = Boolean(opState);
                          const canReceiverAct =
                            refund.status === 'PENDING' &&
                            isReceiver &&
                            !isRefunder &&
                            Boolean(currentUserMemberId) &&
                            Boolean(onConfirmRefund) &&
                            Boolean(onRejectRefund);

                          return (
                            <div
                              key={refund.id}
                              className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-2 first:border-t-0 first:pt-0 sm:flex-row sm:items-center sm:justify-between"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                                    Refund: {refund.refundingNameSnapshot} →{' '}
                                    {refund.receivingNameSnapshot}{' '}
                                    ({formatPaiseToInr(refund.amountPaise)})
                                  </span>
                                  <span
                                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusMeta.badgeClass}`}
                                  >
                                    {statusMeta.icon}
                                    <span>{statusMeta.label}</span>
                                  </span>
                                </div>
                                {refund.note && (
                                  <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                                    &ldquo;{refund.note}&rdquo;
                                  </p>
                                )}
                                {refund.status === 'PENDING' && isRefunder && (
                                  <p className="mt-0.5 text-[11px] font-medium text-[var(--color-warning-amber)]">
                                    Pending confirmation from {refund.receivingNameSnapshot}
                                  </p>
                                )}
                                {refund.status === 'REJECTED' && isRefunder && (
                                  <p className="mt-0.5 text-[11px] font-medium text-[var(--color-to-give)]">
                                    Marked as not received by {refund.receivingNameSnapshot}
                                  </p>
                                )}
                              </div>

                              {canReceiverAct && currentUserMemberId && (
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    disabled={isActionInFlight}
                                    onClick={() =>
                                      void handleRefundAction(
                                        refund.id,
                                        'rejecting',
                                        () =>
                                          onRejectRefund!(
                                            group.id,
                                            refund.id,
                                            currentUserMemberId,
                                          ),
                                      )
                                    }
                                    className="inline-flex min-h-10 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-3 py-1.5 text-xs font-semibold text-[var(--color-to-give)] hover:bg-[var(--bg-to-give)] disabled:opacity-50"
                                  >
                                    {opState === 'rejecting' ? 'Rejecting…' : 'Reject Refund'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isActionInFlight}
                                    onClick={() =>
                                      void handleRefundAction(
                                        refund.id,
                                        'confirming',
                                        () =>
                                          onConfirmRefund!(
                                            group.id,
                                            refund.id,
                                            currentUserMemberId,
                                          ),
                                      )
                                    }
                                    className="inline-flex min-h-10 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-3.5 py-1.5 text-xs font-semibold text-[var(--color-card-white)] hover:opacity-90 disabled:opacity-50"
                                  >
                                    {opState === 'confirming'
                                      ? 'Confirming…'
                                      : 'Confirm Refund Received'}
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {activeSection === 'settlements' && (
        <section
          role="tabpanel"
          id="group-panel-settlements"
          aria-labelledby="group-tab-settlements"
          className="space-y-6"
        >
          {/* In-app Payment Confirmation Requests */}
          {groupNotifications.length > 0 &&
            onConfirmPayment &&
            onRejectPayment &&
            currentUserMemberId && (
              <div className="space-y-3">
                <div className="flex items-baseline justify-between">
                  <h2 className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]">
                    Payment requests
                  </h2>
                  <span className="text-xs font-medium text-[var(--text-secondary)]">
                    {
                      groupNotifications.filter(
                        (n) => n.status === 'PENDING_CONFIRMATION',
                      ).length
                    }{' '}
                    pending
                  </span>
                </div>
                <PaymentNotificationsList
                  notifications={groupNotifications}
                  currentUserMemberIdsByGroup={{
                    [group.id]: currentUserMemberId,
                  }}
                  onConfirmPayment={onConfirmPayment}
                  onRejectPayment={onRejectPayment}
                  onConfirmRefund={onConfirmRefund}
                  onRejectRefund={onRejectRefund}
                />
              </div>
            )}

          {/* Pending Payment Recovery Banner */}
          {pendingPaymentSubmission &&
            pendingPaymentSubmission.groupId === group.id && (
              <div
                role="alert"
                className="rounded-[var(--radius-card)] border border-[var(--color-warning-amber)]/30 bg-[var(--color-warning-amber)]/5 p-4 space-y-2"
              >
                <p className="text-sm font-semibold text-[var(--text-primary)]">
                  Unresolved payment report
                </p>
                <p className="text-xs text-[var(--text-secondary)]">
                  A payment of{' '}
                  <span className="font-semibold">
                    {formatPendingPaise(pendingPaymentSubmission.payload.amountPaise)}
                  </span>{' '}
                  ({pendingPaymentSubmission.payload.paymentMethod === 'CASH' ? 'Cash' : 'Manual UPI'})
                  was submitted but the outcome is uncertain.
                  {pendingPaymentSubmission.error
                    ? ` Last error: ${pendingPaymentSubmission.error}`
                    : ''}
                </p>
                <div className="flex items-center gap-2">
                  {onRetryPendingPayment && (
                    <button
                      type="button"
                      onClick={onRetryPendingPayment}
                      className="inline-flex min-h-10 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-3.5 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
                    >
                      Retry Payment Report
                    </button>
                  )}
                </div>
              </div>
            )}

          {/* Outstanding Debts + Record Payment */}
          <div className="space-y-3">
            <div className="flex items-baseline justify-between">
              <h2 className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]">
                Outstanding debts
              </h2>
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                {outstandingDebts.length}{' '}
                {outstandingDebts.length === 1 ? 'pair' : 'pairs'}
              </span>
            </div>

            {isFinancialPending ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]" role="status">
                Loading settlements…
              </div>
            ) : isFinancialError ? (
              <div className="editorial-card p-5 text-sm text-[var(--color-error,#dc2626)]" role="alert">
                Unable to load outstanding debts.
              </div>
            ) : outstandingDebts.length === 0 ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]">
                No outstanding ride debts in {group.name}.
              </div>
            ) : (
              <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
                {outstandingDebts.map((debt) => {
                  const canReportPayment =
                    onReportPayment !== undefined &&
                    debt.debtorMemberId === currentUserMemberId &&
                    debt.availablePaise > 0;
                  return (
                    <li
                      key={`${debt.debtorMemberId}-${debt.creditorMemberId}`}
                      className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[var(--text-primary)]">
                          {debt.debtorDisplayName} owes {debt.creditorDisplayName}
                        </p>
                        <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                          Available: {formatPaiseToInr(debt.availablePaise)}
                          {debt.pendingReservedPaise > 0
                            ? ` · Pending confirmation: ${formatPaiseToInr(debt.pendingReservedPaise)}`
                            : ''}
                        </p>
                      </div>

                      <div className="flex items-center justify-between gap-3 sm:justify-end">
                        <span className="amount text-sm font-bold text-[var(--text-primary)]">
                          {formatPaiseToInr(debt.availablePaise)}
                        </span>
                        {canReportPayment && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setRecordingMode('DIRECT_UPI');
                                setRecordingInitialAmountPaise(undefined);
                                setRecordingDebt(debt);
                              }}
                              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-3.5 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
                            >
                              Pay via UPI
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setRecordingMode('MANUAL_RECORD');
                                setRecordingInitialAmountPaise(undefined);
                                setRecordingDebt(debt);
                              }}
                              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-3 py-2 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                            >
                              Record Payment
                            </button>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Refunds Due (Cancelled Rides) */}
          {(refundObligations.length > 0 || refunds.length > 0) && (
            <div className="space-y-3">
              <div className="flex items-baseline justify-between">
                <h2 className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]">
                  Refunds due
                </h2>
                <span className="text-xs font-medium text-[var(--text-secondary)]">
                  {refundObligations.length}{' '}
                  {refundObligations.length === 1 ? 'obligation' : 'obligations'}
                </span>
              </div>

              {refundObligations.length > 0 && (
                <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
                  {refundObligations.map((obligation) => {
                    const canReport =
                      onReportRefund !== undefined &&
                      currentUserMemberId === obligation.refundingMemberId &&
                      obligation.availableRefundablePaise > 0;
                    return (
                      <li
                        key={`${obligation.originalSettlementId}:${obligation.rideId}`}
                        className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[var(--text-primary)]">
                            {obligation.refundingDisplayName} owes refund to{' '}
                            {obligation.receivingDisplayName}
                          </p>
                          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                            {obligation.rideDescription} · Refund due:{' '}
                            {formatPaiseToInr(obligation.refundDuePaise)}
                            {obligation.pendingReservedPaise > 0
                              ? ` · Pending confirmation: ${formatPaiseToInr(obligation.pendingReservedPaise)}`
                              : ''}
                          </p>
                        </div>

                        <div className="flex items-center justify-between gap-3 sm:justify-end">
                          <span className="amount text-sm font-bold text-[var(--text-primary)]">
                            {formatPaiseToInr(obligation.refundDuePaise)}
                          </span>
                          {canReport && (
                            <button
                              type="button"
                              onClick={() => setReportingRefundObligation(obligation)}
                              className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-3.5 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
                            >
                              Report Refund Sent
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {refunds.length > 0 && (
                <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
                  {refunds.map((refund) => {
                    const statusMeta = SETTLEMENT_STATUS_META[refund.status];
                    const isRefunder =
                      currentUserMemberId === refund.refundingMemberId;
                    const isReceiver =
                      currentUserMemberId === refund.receivingMemberId;
                    const opState = inFlightRefundOps[refund.id];
                    const isActionInFlight = Boolean(opState);
                    const canReceiverAct =
                      refund.status === 'PENDING' &&
                      isReceiver &&
                      !isRefunder &&
                      Boolean(currentUserMemberId) &&
                      Boolean(onConfirmRefund) &&
                      Boolean(onRejectRefund);

                    return (
                      <li
                        key={refund.id}
                        className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[var(--text-primary)]">
                            Refund: {refund.refundingNameSnapshot} →{' '}
                            {refund.receivingNameSnapshot}
                          </p>
                          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                            {refund.note ? `"${refund.note}"` : 'Cancelled ride refund'}
                          </p>
                          {refund.status === 'PENDING' && isRefunder && (
                            <p className="mt-0.5 text-xs font-medium text-[var(--color-warning-amber)]">
                              Pending confirmation from {refund.receivingNameSnapshot}
                            </p>
                          )}
                          {refund.status === 'REJECTED' && isRefunder && (
                            <p className="mt-0.5 text-xs font-medium text-[var(--color-to-give)]">
                              Marked as not received by {refund.receivingNameSnapshot}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2.5 sm:justify-end">
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${statusMeta.badgeClass}`}
                          >
                            {statusMeta.icon}
                            <span>{statusMeta.label}</span>
                          </span>
                          <span className="amount shrink-0 text-base font-extrabold text-[var(--text-primary)]">
                            {formatPaiseToInr(refund.amountPaise)}
                          </span>
                          {canReceiverAct && currentUserMemberId && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={isActionInFlight}
                                onClick={() =>
                                  void handleRefundAction(
                                    refund.id,
                                    'rejecting',
                                    () =>
                                      onRejectRefund!(
                                        group.id,
                                        refund.id,
                                        currentUserMemberId,
                                      ),
                                  )
                                }
                                className="inline-flex min-h-10 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-3 py-1.5 text-xs font-semibold text-[var(--color-to-give)] hover:bg-[var(--bg-to-give)] disabled:opacity-50"
                              >
                                {opState === 'rejecting' ? 'Rejecting…' : 'Reject Refund'}
                              </button>
                              <button
                                type="button"
                                disabled={isActionInFlight}
                                onClick={() =>
                                  void handleRefundAction(
                                    refund.id,
                                    'confirming',
                                    () =>
                                      onConfirmRefund!(
                                        group.id,
                                        refund.id,
                                        currentUserMemberId,
                                      ),
                                  )
                                }
                                className="inline-flex min-h-10 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-3.5 py-1.5 text-xs font-semibold text-[var(--color-card-white)] hover:opacity-90 disabled:opacity-50"
                              >
                                {opState === 'confirming'
                                  ? 'Confirming…'
                                  : 'Confirm Refund Received'}
                              </button>
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {/* Smart Settlement Suggestions (separate from Ride History) */}
          <div className="space-y-3">
            <div className="flex items-baseline justify-between">
              <h2 className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]">
                Smart settlement
              </h2>
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                Suggested transfers
              </span>
            </div>

            {isFinancialPending ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]">
                Loading settlements…
              </div>
            ) : isFinancialError ? (
              <div className="editorial-card p-5 text-sm text-[var(--color-error,#dc2626)]">
                Unable to load settlements.
              </div>
            ) : smartSettlements.length === 0 ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]">
                All balances in {group.name} are settled.
              </div>
            ) : (
              <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
                {smartSettlements.map((suggestion) => {
                  const directDebt = outstandingDebts.find(
                    (d) =>
                      d.debtorMemberId === suggestion.fromMemberId &&
                      d.creditorMemberId === suggestion.toMemberId,
                  );
                  const matchingRefundObligation = refundObligations.find(
                    (o) =>
                      o.refundingMemberId === suggestion.fromMemberId &&
                      o.receivingMemberId === suggestion.toMemberId,
                  );
                  const isCurrentUserPayer =
                    onReportPayment !== undefined &&
                    suggestion.fromMemberId === currentUserMemberId &&
                    suggestion.amountPaise > 0;
                  const canPayDirectly =
                    isCurrentUserPayer &&
                    directDebt !== undefined &&
                    directDebt.availablePaise > 0;
                  const isPendingConfirmation =
                    isCurrentUserPayer &&
                    directDebt !== undefined &&
                    directDebt.availablePaise <= 0 &&
                    directDebt.pendingReservedPaise > 0;

                  return (
                    <li
                      key={`${suggestion.fromMemberId}-${suggestion.toMemberId}`}
                      className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[var(--text-primary)]">
                          {suggestion.fromDisplayName} → {suggestion.toDisplayName}
                        </p>
                        {isPendingConfirmation && (
                          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                            Pending confirmation from {suggestion.toDisplayName}
                          </p>
                        )}
                        {!directDebt && matchingRefundObligation && (
                          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                            Refund from cancelled ride — report or confirm in Refunds due above
                          </p>
                        )}
                        {isCurrentUserPayer && !directDebt && !matchingRefundObligation && (
                          <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                            Net group transfer — settle direct ride debts above
                          </p>
                        )}
                      </div>
                      <div className="flex items-center justify-between gap-3 sm:justify-end">
                        <span className="amount shrink-0 text-sm font-bold text-[var(--text-primary)]">
                          {formatPaiseToInr(suggestion.amountPaise)}
                        </span>
                        {canPayDirectly && directDebt && (
                          <button
                            type="button"
                            onClick={() => {
                              setRecordingMode('DIRECT_UPI');
                              setRecordingInitialAmountPaise(
                                Math.min(suggestion.amountPaise, directDebt.availablePaise),
                              );
                              setRecordingDebt(directDebt);
                            }}
                            className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-3.5 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
                          >
                            Pay via UPI
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Recorded Settlements */}
          <div className="space-y-3">
            <div className="flex items-baseline justify-between">
              <h2 className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]">
                Settlements
              </h2>
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                {settlements.length}{' '}
                {settlements.length === 1 ? 'record' : 'records'}
              </span>
            </div>

            {isFinancialPending ? (
              <div className="editorial-card p-5 text-sm text-[var(--text-secondary)]" role="status">
                Loading settlements…
              </div>
            ) : isFinancialError ? (
              <div className="editorial-card p-5 text-sm text-[var(--color-error,#dc2626)]" role="alert">
                Unable to load settlement history.
              </div>
            ) : settlements.length === 0 ? (
              <div className="editorial-card p-6 text-center">
                <p className="text-sm font-semibold text-[var(--text-primary)]">
                  No settlements recorded
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  Settlement updates for {group.name} will appear here.
                </p>
              </div>
            ) : (
              <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
                {settlements.map((settlement) => {
                  const statusMeta = SETTLEMENT_STATUS_META[settlement.status];
                  return (
                    <li
                      key={settlement.id}
                      className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[var(--text-primary)]">
                          {settlement.payerNameSnapshot} →{' '}
                          {settlement.recipientNameSnapshot}
                        </p>
                        <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                          {settlement.allocations.length > 0
                            ? `${settlement.allocations.length} ride allocation${settlement.allocations.length === 1 ? '' : 's'}`
                            : `${settlement.reservedAllocations.length} reserved allocation${settlement.reservedAllocations.length === 1 ? '' : 's'}`}
                        </p>
                      </div>

                      <div className="flex items-center justify-between gap-3 sm:justify-end">
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${statusMeta.badgeClass}`}
                        >
                          {statusMeta.icon}
                          <span>{statusMeta.label}</span>
                        </span>

                        <span className="amount shrink-0 text-base font-extrabold text-[var(--text-primary)]">
                          {formatPaiseToInr(settlement.amountPaise)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      )}

      {activeSection === 'chat' && (
        <section
          role="tabpanel"
          id="group-panel-chat"
          aria-labelledby="group-tab-chat"
          className="space-y-3"
        >
          <div className="flex items-baseline justify-between gap-2">
            <h2 className="font-[var(--font-heading)] text-lg font-bold text-[var(--text-primary)]">
              Group chat
            </h2>
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              {group.name} only
            </span>
          </div>

          <GroupChatPanel
            key={`${group.id}:${resolvedCurrentUserId ?? ''}`}
            groupId={group.id}
            groupName={group.name}
            currentUserId={resolvedCurrentUserId}
            currentUserMemberId={currentUserMemberId ?? null}
            members={groupMembers}
            enabled={isChatEnabled}
          />
        </section>
      )}

      {recordingDebt && onReportPayment && (
        <RecordPaymentModal
          groupId={group.id}
          groupName={group.name}
          debt={
            outstandingDebts.find(
              (d) =>
                d.debtorMemberId === recordingDebt.debtorMemberId &&
                d.creditorMemberId === recordingDebt.creditorMemberId,
            ) ?? { ...recordingDebt, availablePaise: 0 }
          }
          members={groupMembers}
          mode={recordingMode}
          initialAmountPaise={recordingInitialAmountPaise}
          currentUserId={resolvedCurrentUserId}
          onIntentLaunched={onIntentLaunched}
          onIntentCleared={onIntentCleared}
          onClose={() => {
            setRecordingDebt(null);
            setRecordingInitialAmountPaise(undefined);
          }}
          onSubmit={onReportPayment}
        />
      )}

      {reportingRefundObligation && onReportRefund && (
        <ReportRefundModal
          groupId={group.id}
          obligation={
            refundObligations.find(
              (o) =>
                o.originalSettlementId === reportingRefundObligation.originalSettlementId &&
                o.rideId === reportingRefundObligation.rideId,
            ) ?? reportingRefundObligation
          }
          onClose={() => setReportingRefundObligation(null)}
          onSubmit={onReportRefund}
        />
      )}

      {isCurrentUserAdmin && (
        <InviteManagementModal
          isOpen={isInviteModalOpen}
          onClose={() => setIsInviteModalOpen(false)}
          groupId={group.id}
        />
      )}

      {/* Leave Group Confirmation Modal */}
      {confirmingLeave && (
        <Modal
          isOpen={confirmingLeave}
          onClose={() => {
            if (!isSubmittingMembershipAction) {
              setConfirmingLeave(false);
              setMembershipActionError(null);
            }
          }}
          title="Leave Group"
          description="Are you sure you want to leave this group?"
          titleId="leave-group-title"
        >
          <div className="mt-4 space-y-4">
            {/* Financial balance warning */}
            {absNetPaise > 0 ? (
              <div
                role="alert"
                className={`rounded-[var(--radius-card)] border p-4 ${
                  direction === 'give'
                    ? 'border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] text-[var(--color-to-give)]'
                    : 'border-[var(--color-success-green)]/30 bg-[var(--color-success-green)]/10 text-[var(--color-success-green)]'
                }`}
              >
                <p className="text-sm font-bold">
                  {direction === 'give'
                    ? `Outstanding Debt: You owe ${formatPaiseToInr(absNetPaise)}`
                    : `Unsettled Credit: You are owed ${formatPaiseToInr(absNetPaise)}`}
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  Leaving this group does not erase historical debts or financial records. You will no longer receive group updates or rides.
                </p>
              </div>
            ) : (
              <p className="text-sm text-[var(--text-secondary)]">
                Your group balance is settled (₹0). You will no longer be an active member of this group.
              </p>
            )}

            {membershipActionError && (
              <p role="alert" className="text-xs text-[var(--color-to-give)]">
                {membershipActionError}
              </p>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={isSubmittingMembershipAction}
                onClick={() => {
                  setConfirmingLeave(false);
                  setMembershipActionError(null);
                }}
                className="rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2 text-sm font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSubmittingMembershipAction}
                onClick={async () => {
                  if (!onLeaveGroup) return;
                  setIsSubmittingMembershipAction(true);
                  setMembershipActionError(null);
                  try {
                    await onLeaveGroup(group.id, membershipIdempotencyKey);
                    setConfirmingLeave(false);
                  } catch (err) {
                    setMembershipActionError(
                      err instanceof Error ? err.message : 'Failed to leave group.',
                    );
                  } finally {
                    setIsSubmittingMembershipAction(false);
                  }
                }}
                className="rounded-[var(--radius-button)] bg-[var(--color-to-give)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {isSubmittingMembershipAction ? 'Leaving...' : 'Confirm Leave'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Remove Member Confirmation Modal */}
      {confirmingRemove && (
        <Modal
          isOpen={!!confirmingRemove}
          onClose={() => {
            if (!isSubmittingMembershipAction) {
              setConfirmingRemove(null);
              setMembershipActionError(null);
            }
          }}
          title="Remove Member"
          description={`Remove ${confirmingRemove.displayName} from this group?`}
          titleId="remove-member-title"
        >
          <div className="mt-4 space-y-4">
            {/* Financial balance warning */}
            {confirmingRemove.netPaise !== 0 ? (
              <div
                role="alert"
                className={`rounded-[var(--radius-card)] border p-4 ${
                  confirmingRemove.netPaise < 0
                    ? 'border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] text-[var(--color-to-give)]'
                    : 'border-[var(--color-success-green)]/30 bg-[var(--color-success-green)]/10 text-[var(--color-success-green)]'
                }`}
              >
                <p className="text-sm font-bold">
                  {confirmingRemove.netPaise < 0
                    ? `Outstanding Debt: This member owes ${formatPaiseToInr(Math.abs(confirmingRemove.netPaise))}`
                    : `Unsettled Credit: This member is owed ${formatPaiseToInr(Math.abs(confirmingRemove.netPaise))}`}
                </p>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  Removing this member does not erase historical debts or financial records. Any pending settlement requests involving them will be automatically rejected.
                </p>
              </div>
            ) : (
              <p className="text-sm text-[var(--text-secondary)]">
                This member has a settled balance (₹0). They will be removed from active membership immediately.
              </p>
            )}

            {membershipActionError && (
              <p role="alert" className="text-xs text-[var(--color-to-give)]">
                {membershipActionError}
              </p>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={isSubmittingMembershipAction}
                onClick={() => {
                  setConfirmingRemove(null);
                  setMembershipActionError(null);
                }}
                className="rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2 text-sm font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSubmittingMembershipAction}
                onClick={async () => {
                  if (!onRemoveMember) return;
                  setIsSubmittingMembershipAction(true);
                  setMembershipActionError(null);
                  try {
                    await onRemoveMember(
                      group.id,
                      confirmingRemove.memberId,
                      membershipIdempotencyKey,
                    );
                    setConfirmingRemove(null);
                  } catch (err) {
                    setMembershipActionError(
                      err instanceof Error ? err.message : 'Failed to remove member.',
                    );
                  } finally {
                    setIsSubmittingMembershipAction(false);
                  }
                }}
                className="rounded-[var(--radius-button)] bg-[var(--color-to-give)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {isSubmittingMembershipAction ? 'Removing...' : 'Confirm Remove'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Role Change Confirmation Modal */}
      {confirmingRoleChange && (
        <Modal
          isOpen={!!confirmingRoleChange}
          onClose={() => {
            if (!isSubmittingMembershipAction) {
              setConfirmingRoleChange(null);
              setMembershipActionError(null);
            }
          }}
          title={confirmingRoleChange.newRole === 'ADMIN' ? 'Promote to Admin' : 'Demote to Member'}
          description={`Change ${confirmingRoleChange.displayName}'s role to ${confirmingRoleChange.newRole === 'ADMIN' ? 'Admin' : 'Member'}?`}
          titleId="change-role-title"
        >
          <div className="mt-4 space-y-4">
            <p className="text-sm text-[var(--text-secondary)]">
              {confirmingRoleChange.newRole === 'ADMIN'
                ? 'Admins can manage invitations, update group settings, promote/demote roles, and remove members.'
                : 'Demoting an admin to regular member revokes administrative privileges. Ensure at least one administrator remains in the group.'}
            </p>

            {membershipActionError && (
              <p role="alert" className="text-xs text-[var(--color-to-give)]">
                {membershipActionError}
              </p>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={isSubmittingMembershipAction}
                onClick={() => {
                  setConfirmingRoleChange(null);
                  setMembershipActionError(null);
                }}
                className="rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2 text-sm font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSubmittingMembershipAction}
                onClick={async () => {
                  if (!onChangeMemberRole) return;
                  setIsSubmittingMembershipAction(true);
                  setMembershipActionError(null);
                  try {
                    await onChangeMemberRole(
                      group.id,
                      confirmingRoleChange.memberId,
                      confirmingRoleChange.newRole,
                      membershipIdempotencyKey,
                    );
                    setConfirmingRoleChange(null);
                  } catch (err) {
                    setMembershipActionError(
                      err instanceof Error ? err.message : 'Failed to change member role.',
                    );
                  } finally {
                    setIsSubmittingMembershipAction(false);
                  }
                }}
                className="rounded-[var(--radius-button)] bg-[var(--color-brand)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {isSubmittingMembershipAction ? 'Saving...' : 'Confirm'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Confirmation Modal: Cancel Ride (Phase 5.6.4) */}
      {confirmingCancelRide && (
        <Modal
          isOpen={!!confirmingCancelRide}
          onClose={() => {
            if (!isCancellingRide) {
              setConfirmingCancelRide(null);
              setCancelRideError(null);
            }
          }}
          title="Cancel Ride"
          description={`Cancel "${confirmingCancelRide.description}" (${formatPaiseToInr(confirmingCancelRide.totalPaise)})?`}
          titleId="cancel-ride-title"
        >
          <div className="mt-4 space-y-4">
            <p className="text-sm text-[var(--text-secondary)]">
              Cancelling this ride will reverse its financial charges across all participants in the group ledger. Any pending settlement payments allocated to this ride will be automatically rejected. This action cannot be undone.
            </p>

            <div className="space-y-1 rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-xs text-[var(--text-secondary)]">
              <div className="flex justify-between">
                <span>Total fare:</span>
                <span className="font-semibold text-[var(--text-primary)]">
                  {formatPaiseToInr(confirmingCancelRide.totalPaise)}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Paid by:</span>
                <span className="font-medium text-[var(--text-primary)]">
                  {confirmingCancelRide.paidByNameSnapshot}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Participants:</span>
                <span className="font-medium text-[var(--text-primary)]">
                  {confirmingCancelRide.shares.length}
                </span>
              </div>
            </div>

            {cancelRideError && (
              <p role="alert" className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-to-give)]">
                {cancelRideError}
              </p>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={isCancellingRide}
                onClick={() => {
                  setConfirmingCancelRide(null);
                  setCancelRideError(null);
                }}
                className="rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2 text-sm font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                Keep Ride
              </button>
              <button
                type="button"
                disabled={isCancellingRide}
                onClick={async () => {
                  if (!onCancelRide || isCancellingRideRef.current || isCancellingRide) return;
                  const rideId = confirmingCancelRide.id;
                  const keyToUse = cancelIdempotencyKeys[rideId] ?? generateIdempotencyKey();
                  isCancellingRideRef.current = true;
                  setIsCancellingRide(true);
                  setCancelRideError(null);
                  try {
                    await onCancelRide(
                      group.id,
                      rideId,
                      keyToUse,
                    );
                    setConfirmingCancelRide(null);
                    // Clear pending key for successfully cancelled ride
                    setCancelIdempotencyKeys((prev) => {
                      const next = { ...prev };
                      delete next[rideId];
                      return next;
                    });
                  } catch (err) {
                    setCancelRideError(
                      err instanceof Error ? err.message : 'Failed to cancel ride.',
                    );
                    // Ensure the key used is remembered for retries even if state was empty
                    setCancelIdempotencyKeys((prev) => ({
                      ...prev,
                      [rideId]: keyToUse,
                    }));
                  } finally {
                    isCancellingRideRef.current = false;
                    setIsCancellingRide(false);
                  }
                }}
                className="rounded-[var(--radius-button)] bg-[var(--color-to-give)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {isCancellingRide ? 'Cancelling...' : 'Confirm Cancellation'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
