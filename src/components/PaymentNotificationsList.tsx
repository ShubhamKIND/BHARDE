import { useRef, useState } from 'react';
import type { PaymentMethod, PaymentNotification } from '../types/finance';
import { formatPaiseToInr } from '../utils/money';
import { CheckCircleIcon, ClockIcon, XCircleIcon } from './Icons';

interface PaymentNotificationsListProps {
  notifications: ReadonlyArray<PaymentNotification>;
  /** Map of groupId -> current user's memberId in that group. */
  currentUserMemberIdsByGroup: Readonly<Record<string, string>>;
  onConfirmPayment: (
    groupId: string,
    settlementId: string,
    actorMemberId: string,
  ) => void | Promise<void>;
  onRejectPayment: (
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
}

function ActionSpinner() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5 animate-spin"
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  );
}

function formatMethodLabel(method: PaymentMethod): string {
  return method === 'MANUAL_UPI' ? 'Manual UPI' : 'Cash';
}

function formatReportTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

export function PaymentNotificationsList({
  notifications,
  currentUserMemberIdsByGroup,
  onConfirmPayment,
  onRejectPayment,
  onConfirmRefund,
  onRejectRefund,
}: PaymentNotificationsListProps) {
  const [inFlightOps, setInFlightOps] = useState<
    Record<string, 'confirming' | 'rejecting'>
  >({});
  const inFlightRef = useRef<Record<string, boolean>>({});

  if (notifications.length === 0) {
    return null;
  }

  const handleAction = async (
    lockKey: string,
    kind: 'confirming' | 'rejecting',
    fn: () => void | Promise<void>,
  ) => {
    if (inFlightRef.current[lockKey] || inFlightOps[lockKey]) return;
    inFlightRef.current[lockKey] = true;
    setInFlightOps((prev) => ({ ...prev, [lockKey]: kind }));
    try {
      await Promise.resolve(fn());
    } catch {
      // Callers (e.g. App.tsx) handle and surface errors; prevent unhandled rejection here.
    } finally {
      delete inFlightRef.current[lockKey];
      setInFlightOps((prev) => {
        const next = { ...prev };
        delete next[lockKey];
        return next;
      });
    }
  };

  const pendingNotifications = notifications.filter(
    (n) => n.status === 'PENDING_CONFIRMATION',
  );
  const confirmedCount = notifications.filter(
    (n) => n.status === 'CONFIRMED',
  ).length;
  const rejectedCount = notifications.filter(
    (n) => n.status === 'REJECTED',
  ).length;
  const historyNotifications = notifications.filter(
    (n) => n.status !== 'PENDING_CONFIRMATION',
  );

  const renderStatusBadge = (n: PaymentNotification) => {
    if (n.status === 'CONFIRMED') {
      return {
        label: 'Confirmed',
        icon: <CheckCircleIcon className="h-3 w-3 shrink-0" />,
        cls: 'border-[var(--color-success-green)]/25 bg-[var(--color-success-green)]/10 text-[var(--color-success-green)]',
      };
    }
    if (n.status === 'REJECTED') {
      return {
        label: 'Rejected',
        icon: <XCircleIcon className="h-3 w-3 shrink-0" />,
        cls: 'border-[var(--color-to-give)]/25 bg-[var(--bg-to-give)] text-[var(--color-to-give)]',
      };
    }
    return {
      label: 'Pending',
      icon: <ClockIcon className="h-3.5 w-3.5 shrink-0" />,
      cls: 'border-[var(--color-warning-amber)]/25 bg-[var(--color-warning-amber)]/10 text-[var(--color-warning-amber)]',
    };
  };

  return (
    <div className="space-y-4">
      {/* 1. Pending payment requests */}
      <section aria-label="Pending payment requests" className="space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
            Pending requests
          </h3>
          <span className="tabular-nums text-xs font-medium text-[var(--text-secondary)]">
            {pendingNotifications.length} awaiting
          </span>
        </div>

        {pendingNotifications.length === 0 ? (
          <div className="editorial-card px-4 py-3 text-xs text-[var(--text-secondary)] sm:px-5">
            No pending payment requests.
          </div>
        ) : (
          <ul className="editorial-card m-0 max-h-80 list-none divide-y divide-[var(--border-default)] overflow-y-auto overscroll-contain p-0 sm:max-h-96">
            {pendingNotifications.map((n) => {
              const isRefund =
                n.kind === 'REFUND' || (!n.settlementId && Boolean(n.refundId));
              const targetId = isRefund
                ? (n.refundId ?? '')
                : (n.settlementId ?? '');
              const lockKey = isRefund
                ? `refund:${targetId}`
                : `settlement:${targetId}`;

              const currentMemberId = currentUserMemberIdsByGroup[n.groupId];
              const isReceiver = currentMemberId === n.recipientMemberId;
              const isPayer = currentMemberId === n.payerMemberId;

              const statusBadge = renderStatusBadge(n);
              const opState = inFlightOps[lockKey];
              const isActionInFlight = Boolean(opState);
              const isConfirming = opState === 'confirming';
              const isRejecting = opState === 'rejecting';

              const canActOnItem =
                isReceiver &&
                !isPayer &&
                Boolean(currentMemberId) &&
                Boolean(targetId) &&
                (!isRefund ||
                  (Boolean(onConfirmRefund) && Boolean(onRejectRefund)));

              return (
                <li key={n.id} className="space-y-2.5 px-3.5 py-3 sm:px-5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-sm font-semibold text-[var(--text-primary)]">
                          {n.payerNameSnapshot} → {n.recipientNameSnapshot}
                        </span>
                        <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                          {isRefund
                            ? 'Refund'
                            : formatMethodLabel(n.paymentMethod ?? 'CASH')}
                        </span>
                        <span className="rounded-full bg-[var(--bg-page)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                          {n.groupName}
                        </span>
                      </div>
                      <p className="text-xs text-[var(--text-secondary)]">
                        {isRefund ? 'Refund reported' : 'Reported'}{' '}
                        {formatReportTime(n.createdAtIso)}
                        {n.note ? ` · "${n.note}"` : ''}
                      </p>
                      {isPayer && !isReceiver && (
                        <p className="text-xs font-medium text-[var(--color-warning-amber)]">
                          Pending confirmation from {n.recipientNameSnapshot}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${statusBadge.cls}`}
                      >
                        {statusBadge.icon}
                        <span>{statusBadge.label}</span>
                      </span>
                      <span className="amount text-base font-extrabold text-[var(--text-primary)]">
                        {formatPaiseToInr(n.amountPaise)}
                      </span>
                    </div>
                  </div>

                  {canActOnItem && currentMemberId && (
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          if (isRefund && onRejectRefund) {
                            void handleAction(lockKey, 'rejecting', () =>
                              onRejectRefund(
                                n.groupId,
                                targetId,
                                currentMemberId,
                              ),
                            );
                          } else {
                            void handleAction(lockKey, 'rejecting', () =>
                              onRejectPayment(
                                n.groupId,
                                targetId,
                                currentMemberId,
                              ),
                            );
                          }
                        }}
                        disabled={isActionInFlight}
                        className="inline-flex min-h-12 items-center justify-center gap-1.5 rounded-[var(--radius-button)] border border-[var(--border-default)] px-3.5 py-2 text-xs font-semibold text-[var(--color-to-give)] transition-colors hover:bg-[var(--bg-to-give)] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {isRejecting ? (
                          <>
                            <ActionSpinner />
                            <span>Rejecting…</span>
                          </>
                        ) : isRefund ? (
                          'Reject Refund'
                        ) : (
                          'Reject / Not Received'
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (isRefund && onConfirmRefund) {
                            void handleAction(lockKey, 'confirming', () =>
                              onConfirmRefund(
                                n.groupId,
                                targetId,
                                currentMemberId,
                              ),
                            );
                          } else {
                            void handleAction(lockKey, 'confirming', () =>
                              onConfirmPayment(
                                n.groupId,
                                targetId,
                                currentMemberId,
                              ),
                            );
                          }
                        }}
                        disabled={isActionInFlight}
                        className="inline-flex min-h-12 items-center justify-center gap-1.5 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-4 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {isConfirming ? (
                          <>
                            <ActionSpinner />
                            <span>Confirming…</span>
                          </>
                        ) : isRefund ? (
                          'Confirm Refund Received'
                        ) : (
                          'Confirm Received'
                        )}
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 2. Confirmed payment history */}
      <section aria-label="Confirmed payment history" className="space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
            Confirmed payment history
          </h3>
          <span className="tabular-nums text-xs font-medium text-[var(--text-secondary)]">
            {confirmedCount} confirmed
            {rejectedCount > 0 ? ` · ${rejectedCount} rejected` : ''}
          </span>
        </div>

        {historyNotifications.length === 0 ? (
          <div className="editorial-card px-4 py-3 text-xs text-[var(--text-secondary)] sm:px-5">
            No confirmed payment history yet.
          </div>
        ) : (
          <div className="editorial-card overflow-hidden">
            {confirmedCount === 0 && (
              <p className="border-b border-[var(--border-default)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)] sm:px-5">
                No confirmed payment history yet.
              </p>
            )}
            <ul
              data-testid="confirmed-payment-history-list"
              className="m-0 max-h-56 list-none divide-y divide-[var(--border-default)] overflow-y-auto overscroll-contain p-0 sm:max-h-64"
            >
              {historyNotifications.map((n) => {
                const isRefund =
                  n.kind === 'REFUND' ||
                  (!n.settlementId && Boolean(n.refundId));
                const currentMemberId = currentUserMemberIdsByGroup[n.groupId];
                const isPayer = currentMemberId === n.payerMemberId;
                const statusBadge = renderStatusBadge(n);
                const methodLabel = isRefund
                  ? 'Refund'
                  : formatMethodLabel(n.paymentMethod ?? 'CASH');
                const dateLabel = formatReportTime(
                  n.resolvedAtIso ?? n.createdAtIso,
                );

                return (
                  <li
                    key={n.id}
                    className="space-y-1 px-3.5 py-2.5 sm:px-5 sm:py-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-xs font-semibold text-[var(--text-primary)] sm:text-sm">
                        {n.payerNameSnapshot} → {n.recipientNameSnapshot}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusBadge.cls}`}
                        >
                          {statusBadge.icon}
                          <span>{statusBadge.label}</span>
                        </span>
                        <span className="amount text-sm font-bold text-[var(--text-primary)]">
                          {formatPaiseToInr(n.amountPaise)}
                        </span>
                      </div>
                    </div>

                    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-[var(--text-secondary)]">
                      <span>{methodLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span>{n.groupName}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums whitespace-nowrap">
                        {dateLabel}
                      </span>
                      {n.note && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">&ldquo;{n.note}&rdquo;</span>
                        </>
                      )}
                    </p>

                    {isRefund && n.status === 'CONFIRMED' && isPayer && (
                      <p className="text-[11px] font-medium text-[var(--color-success-green)]">
                        Refund confirmed by {n.recipientNameSnapshot}
                      </p>
                    )}
                    {n.status === 'REJECTED' && isPayer && (
                      <p className="text-[11px] font-medium text-[var(--color-to-give)]">
                        {isRefund
                          ? `Refund marked as not received by ${n.recipientNameSnapshot}`
                          : `Marked as not received by ${n.recipientNameSnapshot}`}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}
