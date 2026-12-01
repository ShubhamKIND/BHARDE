import { useState, type FormEvent } from 'react';
import type { PaymentMethod } from '../types/finance';
import { formatPaiseToInr, parseInrToPaise } from '../utils/money';
import type { OutstandingDebtSummary } from '../utils/projections';
import { Modal } from './Modal';

export interface ReportPaymentFormPayload {
  readonly groupId: string;
  readonly payerMemberId: string;
  readonly recipientMemberId: string;
  readonly amountPaise: number;
  readonly paymentMethod: PaymentMethod;
  readonly note?: string;
}

interface RecordPaymentModalProps {
  groupId: string;
  groupName: string;
  debt: OutstandingDebtSummary;
  onClose: () => void;
  onSubmit: (payload: ReportPaymentFormPayload) => void;
}

function paiseToInputString(paise: number): string {
  const rupees = Math.trunc(paise / 100);
  const rem = paise % 100;
  return rem === 0 ? String(rupees) : `${rupees}.${String(rem).padStart(2, '0')}`;
}

export function RecordPaymentModal({
  groupId,
  groupName,
  debt,
  onClose,
  onSubmit,
}: RecordPaymentModalProps) {
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('CASH');
  const [amountInput, setAmountInput] = useState(() =>
    paiseToInputString(debt.availablePaise),
  );
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsedPaise = parseInrToPaise(amountInput);
    if (parsedPaise === null) {
      setError('Enter a valid payment amount greater than ₹0.');
      return;
    }
    if (parsedPaise > debt.availablePaise) {
      setError(
        `Amount cannot exceed outstanding debt (${formatPaiseToInr(debt.availablePaise)}).`,
      );
      return;
    }

    setError('');
    onSubmit({
      groupId,
      payerMemberId: debt.debtorMemberId,
      recipientMemberId: debt.creditorMemberId,
      amountPaise: parsedPaise,
      paymentMethod,
      note: note.trim() || undefined,
    });
    onClose();
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      title="Record Payment"
      description={`Report an offline payment to ${debt.creditorDisplayName} in ${groupName}.`}
      titleId="record-payment-modal-title"
    >
      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] px-3.5 py-2.5 text-sm">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[var(--text-secondary)]">Paying to</span>
            <span className="font-semibold text-[var(--text-primary)]">
              {debt.creditorDisplayName}
            </span>
          </div>
          <div className="mt-1 flex items-baseline justify-between gap-2">
            <span className="text-[var(--text-secondary)]">
              Available outstanding
            </span>
            <span className="amount font-bold text-[var(--text-primary)]">
              {formatPaiseToInr(debt.availablePaise)}
            </span>
          </div>
        </div>

        <div className="space-y-2">
          <span className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
            Payment method
          </span>
          <div
            role="radiogroup"
            aria-label="Payment method"
            className="grid grid-cols-2 gap-1 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-page)] p-1"
          >
            {(
              [
                { id: 'CASH', label: 'Cash' },
                { id: 'MANUAL_UPI', label: 'Manual UPI' },
              ] as const
            ).map((opt) => {
              const isSelected = paymentMethod === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  onClick={() => setPaymentMethod(opt.id)}
                  className={`min-h-12 rounded-[calc(var(--radius-button)-4px)] px-3 py-2 text-xs font-semibold transition-colors sm:text-sm ${
                    isSelected
                      ? 'bg-[var(--color-ink-black)] text-[var(--color-card-white)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label
            htmlFor="record-payment-amount"
            className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
          >
            Amount (INR)
          </label>
          <div className="relative mt-1.5">
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 font-[var(--font-numeric)] text-base font-bold text-[var(--text-secondary)]"
            >
              ₹
            </span>
            <input
              id="record-payment-amount"
              type="text"
              inputMode="decimal"
              value={amountInput}
              onChange={(event) => {
                setAmountInput(event.target.value);
                if (error) setError('');
              }}
              className="amount min-h-12 w-full py-2.5 pr-3.5 pl-8 text-base font-bold"
              autoFocus
            />
          </div>
        </div>

        <div>
          <label
            htmlFor="record-payment-note"
            className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
          >
            Note (optional)
          </label>
          <input
            id="record-payment-note"
            type="text"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="e.g. Paid in cash at metro gate"
            className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm"
          />
        </div>

        {error && (
          <p
            role="alert"
            className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-to-give)]"
          >
            {error}
          </p>
        )}

        <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
          This creates a pending confirmation request. Balances update only after{' '}
          {debt.creditorDisplayName} confirms receipt.
        </p>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]"
          >
            Cancel
          </button>
          <button
            type="submit"
            className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90"
          >
            Submit Payment Report
          </button>
        </div>
      </form>
    </Modal>
  );
}
