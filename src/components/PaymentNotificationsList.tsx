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
  ) => void;
  onRejectPayment: (
    groupId: string,
    settlementId: string,
    actorMemberId: string,
  ) => void;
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
}: PaymentNotificationsListProps) {
  if (notifications.length === 0) {
    return null;
  }

  return (
    <ul className="editorial-card m-0 list-none divide-y divide-[var(--border-default)] p-0">
      {notifications.map((n) => {
        const currentMemberId = currentUserMemberIdsByGroup[n.groupId];
        const isReceiver = currentMemberId === n.recipientMemberId;
        const isPayer = currentMemberId === n.payerMemberId;
        const isPending = n.status === 'PENDING_CONFIRMATION';

        const statusBadge =
          n.status === 'CONFIRMED'
            ? {
                label: 'Confirmed',
                icon: <CheckCircleIcon className="h-3.5 w-3.5 shrink-0" />,
                cls: 'border-[var(--color-success-green)]/25 bg-[var(--color-success-green)]/10 text-[var(--color-success-green)]',
              }
            : n.status === 'REJECTED'
              ? {
                  label: 'Rejected',
                  icon: <XCircleIcon className="h-3.5 w-3.5 shrink-0" />,
                  cls: 'border-[var(--color-to-give)]/25 bg-[var(--bg-to-give)] text-[var(--color-to-give)]',
                }
              : {
                  label: 'Pending',
                  icon: <ClockIcon className="h-3.5 w-3.5 shrink-0" />,
                  cls: 'border-[var(--color-warning-amber)]/25 bg-[var(--color-warning-amber)]/10 text-[var(--color-warning-amber)]',
                };

        return (
          <li key={n.id} className="space-y-3 px-4 py-4 sm:px-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-[var(--text-primary)]">
                    {n.payerNameSnapshot} → {n.recipientNameSnapshot}
                  </span>
                  <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    {formatMethodLabel(n.paymentMethod)}
                  </span>
                  <span className="rounded-full bg-[var(--bg-page)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    {n.groupName}
                  </span>
                </div>
                <p className="text-xs text-[var(--text-secondary)]">
                  Reported {formatReportTime(n.createdAtIso)}
                  {n.note ? ` · "${n.note}"` : ''}
                </p>
                {isPending && isPayer && (
                  <p className="text-xs font-medium text-[var(--color-warning-amber)]">
                    Pending confirmation from {n.recipientNameSnapshot}
                  </p>
                )}
                {n.status === 'REJECTED' && isPayer && (
                  <p className="text-xs font-medium text-[var(--color-to-give)]">
                    Marked as not received by {n.recipientNameSnapshot}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-2.5">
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

            {isPending && isReceiver && currentMemberId && (
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() =>
                    onRejectPayment(n.groupId, n.settlementId, currentMemberId)
                  }
                  className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-3.5 py-2 text-xs font-semibold text-[var(--color-to-give)] transition-colors hover:bg-[var(--bg-to-give)]"
                >
                  Reject / Not Received
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onConfirmPayment(n.groupId, n.settlementId, currentMemberId)
                  }
                  className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-4 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
                >
                  Confirm Received
                </button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
