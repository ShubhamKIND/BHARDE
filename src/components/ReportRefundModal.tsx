import { useRef, useState, type FormEvent } from 'react';
import { generateIdempotencyKey } from '../lib/groupService';
import { formatPaiseToInr, parseInrToPaise } from '../utils/money';
import type { RefundObligationSummary } from '../utils/projections';
import { Modal } from './Modal';

export interface ReportRefundFormPayload {
  readonly groupId: string;
  readonly originalSettlementId: string;
  readonly rideId: string;
  readonly debtorMemberId: string;
  readonly creditorMemberId: string;
  readonly amountPaise: number;
  readonly note?: string;
  readonly idempotencyKey: string;
}

export interface ReportRefundModalProps {
  groupId: string;
  obligation: RefundObligationSummary;
  onClose: () => void;
  onSubmit: (payload: ReportRefundFormPayload) => void | Promise<void>;
}

function paiseToInputString(paise: number): string {
  const rupees = Math.trunc(paise / 100);
  const rem = paise % 100;
  return rem === 0 ? String(rupees) : `${rupees}.${String(rem).padStart(2, '0')}`;
}

export function ReportRefundModal({
  groupId,
  obligation,
  onClose,
  onSubmit,
}: ReportRefundModalProps) {
  const [amountInput, setAmountInput] = useState(() =>
    paiseToInputString(obligation.availableRefundablePaise),
  );
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Preserve stable idempotency key across retry attempts within this modal session.
  const idempotencyKeyRef = useRef<string>(generateIdempotencyKey());
  const isSubmittingRef = useRef(false);

  const parsedPaise = parseInrToPaise(amountInput);
  const remainingAfterPaise =
    parsedPaise !== null && parsedPaise <= obligation.availableRefundablePaise
      ? obligation.availableRefundablePaise - parsedPaise
      : null;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmittingRef.current || isSubmitting) return;

    const amountPaise = parseInrToPaise(amountInput);
    if (amountPaise === null || amountPaise <= 0) {
      setError('Enter a valid positive refund amount in INR (e.g. 600 or 125.50).');
      return;
    }

    if (amountPaise > obligation.availableRefundablePaise) {
      setError(
        `Refund amount cannot exceed available refundable balance (${formatPaiseToInr(obligation.availableRefundablePaise)}).`,
      );
      return;
    }

    const cleanNote = note.trim();
    if (cleanNote.length > 280) {
      setError('Note must be 280 characters or less.');
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setError('');

    try {
      await Promise.resolve(
        onSubmit({
          groupId,
          originalSettlementId: obligation.originalSettlementId,
          rideId: obligation.rideId,
          debtorMemberId: obligation.receivingMemberId,
          creditorMemberId: obligation.refundingMemberId,
          amountPaise,
          note: cleanNote || undefined,
          idempotencyKey: idempotencyKeyRef.current,
        }),
      );
      onClose();
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : 'Failed to report refund. Please try again.',
      );
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={() => {
        if (!isSubmitting) onClose();
      }}
      title="Report refund"
      description={`${obligation.refundingDisplayName} → ${obligation.receivingDisplayName}`}
      titleId="report-refund-title"
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div className="space-y-1.5 rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3.5 text-xs text-[var(--text-secondary)]">
          <div className="flex justify-between gap-2">
            <span>Cancelled ride:</span>
            <span className="font-semibold text-[var(--text-primary)]">
              {obligation.rideDescription}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Confirmed payment:</span>
            <span className="font-medium text-[var(--text-primary)]">
              {formatPaiseToInr(obligation.confirmedPaidPaise)}
            </span>
          </div>
          {obligation.confirmedRefundedPaise > 0 && (
            <div className="flex justify-between gap-2">
              <span>Already refunded:</span>
              <span className="font-medium text-[var(--text-primary)]">
                {formatPaiseToInr(obligation.confirmedRefundedPaise)}
              </span>
            </div>
          )}
          <div className="flex justify-between gap-2 border-t border-[var(--border-default)] pt-1.5">
            <span>Available to refund:</span>
            <span className="font-bold text-[var(--text-primary)]">
              {formatPaiseToInr(obligation.availableRefundablePaise)}
            </span>
          </div>
        </div>

        <div>
          <label
            htmlFor="refund-amount-input"
            className="block text-xs font-semibold text-[var(--text-secondary)]"
          >
            Refund amount (INR)
          </label>
          <input
            id="refund-amount-input"
            type="text"
            inputMode="decimal"
            value={amountInput}
            onChange={(e) => {
              setAmountInput(e.target.value);
              if (error) setError('');
            }}
            disabled={isSubmitting}
            className="mt-1.5 w-full rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] px-3.5 py-2.5 text-sm font-semibold text-[var(--text-primary)] focus:border-[var(--color-ink-black)] focus:outline-none disabled:opacity-50"
          />
          {remainingAfterPaise !== null && (
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              Remaining refund due after confirmation:{' '}
              <span className="font-semibold text-[var(--text-primary)]">
                {formatPaiseToInr(remainingAfterPaise)}
              </span>
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor="refund-note-input"
            className="block text-xs font-semibold text-[var(--text-secondary)]"
          >
            Note / UPI reference (optional)
          </label>
          <input
            id="refund-note-input"
            type="text"
            maxLength={280}
            placeholder="e.g. Refunded via UPI / Cash"
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              if (error) setError('');
            }}
            disabled={isSubmitting}
            className="mt-1.5 w-full rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] px-3.5 py-2.5 text-sm text-[var(--text-primary)] focus:border-[var(--color-ink-black)] focus:outline-none disabled:opacity-50"
          />
        </div>

        <p className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] px-3 py-2 text-xs text-[var(--text-secondary)]">
          Group balances will update only after {obligation.receivingDisplayName}{' '}
          confirms receipt of this refund.
        </p>

        {error && (
          <p
            role="alert"
            className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-to-give)]"
          >
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2 text-xs font-semibold text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSubmitting}
            className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-4 py-2 text-xs font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSubmitting ? 'Submitting…' : 'Submit Refund Report'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
