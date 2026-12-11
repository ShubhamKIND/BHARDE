import { useState, useEffect, useRef, type FormEvent } from 'react';
import type { PaymentMethod } from '../types/finance';
import type { GroupMember } from '../data/mockData';
import { formatPaiseToInr, parseInrToPaise } from '../utils/money';
import type { OutstandingDebtSummary } from '../utils/projections';
import {
  fetchCoMemberPaymentDetails,
  type ReceiverPaymentDetails,
} from '../lib/paymentDetailsService';
import { buildUpiIntentUri, launchUpiIntentUri, UpiLaunchError } from '../utils/upi';
import { isSafeQrImageUrl, QR_SAFETY_WARNING_TEXT } from '../utils/qrSecurity';
import {
  savePendingUpiIntent,
  clearPendingUpiIntent,
  hasPendingUpiIntent,
  type PendingUpiIntent,
} from '../utils/pendingUpiIntents';
import { Modal } from './Modal';

export interface ReportPaymentFormPayload {
  readonly groupId: string;
  readonly payerMemberId: string;
  readonly recipientMemberId: string;
  readonly amountPaise: number;
  readonly paymentMethod: PaymentMethod;
  readonly note?: string;
  readonly transactionReference?: string;
}

export type PaymentModalMode = 'DIRECT_UPI' | 'MANUAL_RECORD';

export interface RecordPaymentModalProps {
  groupId: string;
  groupName: string;
  debt: OutstandingDebtSummary;
  members?: ReadonlyArray<GroupMember>;
  mode?: PaymentModalMode;
  initialAmountPaise?: number;
  currentUserId?: string | null;
  onIntentLaunched?: (intent: PendingUpiIntent) => void;
  onIntentCleared?: () => void;
  onLaunchUpiUri?: (uri: string) => void | Promise<void>;
  onClose: () => void;
  onSubmit: (payload: ReportPaymentFormPayload) => void;
}

function paiseToInputString(paise: number): string {
  const rupees = Math.trunc(paise / 100);
  const rem = paise % 100;
  return rem === 0 ? String(rupees) : `${rupees}.${String(rem).padStart(2, '0')}`;
}

function buildCombinedPaymentNote(note: string, transactionRef: string): string | undefined {
  const cleanNote = note.trim();
  const cleanRef = transactionRef.trim();
  if (!cleanNote && !cleanRef) return undefined;
  const combined =
    cleanNote && cleanRef
      ? `${cleanNote} (UTR: ${cleanRef})`
      : cleanRef
        ? `UTR: ${cleanRef}`
        : cleanNote;
  return combined.slice(0, 280);
}

export function RecordPaymentModal({
  groupId,
  groupName,
  debt,
  members = [],
  mode = 'DIRECT_UPI',
  initialAmountPaise,
  currentUserId,
  onIntentLaunched,
  onIntentCleared,
  onLaunchUpiUri,
  onClose,
  onSubmit,
}: RecordPaymentModalProps) {
  const [activeMode, setActiveMode] = useState<PaymentModalMode>(mode);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    mode === 'MANUAL_RECORD' ? 'CASH' : 'MANUAL_UPI',
  );
  const [amountInput, setAmountInput] = useState(() =>
    paiseToInputString(initialAmountPaise ?? debt.availablePaise),
  );
  const [note, setNote] = useState('');
  const [transactionRef, setTransactionRef] = useState('');
  const [error, setError] = useState('');
  const [copiedUpi, setCopiedUpi] = useState(false);
  const [isLaunchingUpi, setIsLaunchingUpi] = useState(false);

  // Flow step: 'form' | 'return_prompt'
  const [flowStep, setFlowStep] = useState<'form' | 'return_prompt'>('form');
  const hasSubmittedRef = useRef(false);
  const isLaunchingUpiRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Recipient payment details (UPI ID & QR)
  const [receiverDetails, setReceiverDetails] = useState<ReceiverPaymentDetails | null>(null);
  const [isLoadingDetails, setIsLoadingDetails] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [qrImageLoadFailed, setQrImageLoadFailed] = useState(false);

  // Find creditor's userId from group members
  useEffect(() => {
    let isMounted = true;
    async function loadReceiverInfo() {
      setIsLoadingDetails(true);
      setLoadError(null);
      setQrImageLoadFailed(false);
      try {
        const creditorMember = members.find((m) => m.id === debt.creditorMemberId);
        const creditorUserId = creditorMember?.userId;

        if (creditorUserId) {
          const map = await fetchCoMemberPaymentDetails([creditorUserId]);
          if (isMounted) {
            setReceiverDetails(map[creditorUserId] || null);
          }
        } else {
          if (isMounted) setReceiverDetails(null);
        }
      } catch (err) {
        if (isMounted) {
          setLoadError(
            err instanceof Error
              ? err.message
              : 'Could not load recipient payment details.',
          );
          setReceiverDetails(null);
        }
      } finally {
        if (isMounted) setIsLoadingDetails(false);
      }
    }
    loadReceiverInfo();
    return () => {
      isMounted = false;
    };
  }, [debt.creditorMemberId, members]);

  const recipientUpiId = receiverDetails?.upiId?.trim() || null;
  const rawRecipientQrUrl = receiverDetails?.qrSignedUrl || null;
  const recipientQrUrl = isSafeQrImageUrl(rawRecipientQrUrl) ? rawRecipientQrUrl : null;

  const parsedPaise = parseInrToPaise(amountInput) ?? 0;
  const remainingEstimatePaise = Math.max(0, debt.availablePaise - parsedPaise);

  const handleCopyUpi = async () => {
    if (!recipientUpiId) return;
    try {
      await navigator.clipboard.writeText(recipientUpiId);
      setCopiedUpi(true);
      setTimeout(() => setCopiedUpi(false), 2500);
    } catch {
      // Fallback
    }
  };

  const handleLaunchUpiIntent = async () => {
    if (isLaunchingUpiRef.current || isLaunchingUpi || hasSubmittedRef.current) {
      return;
    }
    if (debt.availablePaise <= 0) {
      setError('No remaining payable balance for this settlement.');
      return;
    }
    if (parsedPaise <= 0) {
      setError('Enter a valid payment amount greater than ₹0.');
      return;
    }
    if (parsedPaise > debt.availablePaise) {
      setError(
        `Amount cannot exceed outstanding debt (${formatPaiseToInr(debt.availablePaise)}).`,
      );
      return;
    }
    if (!recipientUpiId) {
      setError('Recipient has not configured a UPI ID.');
      return;
    }

    const effectiveUserId =
      currentUserId ??
      members.find((m) => m.id === debt.debtorMemberId)?.userId ??
      null;

    if (effectiveUserId && hasPendingUpiIntent(effectiveUserId)) {
      setError(
        'An unresolved UPI payment attempt is already in progress. Please confirm or resolve that attempt before starting a new one.',
      );
      return;
    }

    let upiUri: string;
    try {
      upiUri = buildUpiIntentUri({
        upiId: recipientUpiId,
        payeeName: debt.creditorDisplayName,
        amountPaise: parsedPaise,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Recipient UPI ID is invalid.');
      return;
    }

    let savedIntent: PendingUpiIntent | null = null;
    if (effectiveUserId) {
      const intent: PendingUpiIntent = {
        version: 1,
        userId: effectiveUserId,
        groupId,
        debtorMemberId: debt.debtorMemberId,
        creditorMemberId: debt.creditorMemberId,
        creditorDisplayName: debt.creditorDisplayName,
        amountPaise: parsedPaise,
        launchedAtIso: new Date().toISOString(),
      };
      if (!savePendingUpiIntent(intent)) {
        setError(
          'The payment attempt could not be saved for recovery, so the UPI app was not opened.',
        );
        return;
      }
      savedIntent = intent;
    }

    isLaunchingUpiRef.current = true;
    setError('');
    setIsLaunchingUpi(true);
    setPaymentMethod('MANUAL_UPI');

    try {
      if (onLaunchUpiUri) {
        await onLaunchUpiUri(upiUri);
      } else {
        await launchUpiIntentUri(upiUri);
      }
      if (savedIntent) {
        onIntentLaunched?.(savedIntent);
      }
      if (!isMountedRef.current) return;
      setFlowStep('return_prompt');
    } catch (err: unknown) {
      if (effectiveUserId) {
        clearPendingUpiIntent(effectiveUserId);
        onIntentCleared?.();
      }
      if (!isMountedRef.current) return;
      if (err instanceof UpiLaunchError) {
        setError(err.message);
      } else if (err instanceof Error && err.message.startsWith('Invalid UPI intent URI')) {
        setError(err.message);
      } else {
        setError(
          'Could not open a compatible UPI app. Copy the UPI ID or scan the QR code to pay manually.',
        );
      }
    } finally {
      isLaunchingUpiRef.current = false;
      if (isMountedRef.current) {
        setIsLaunchingUpi(false);
      }
    }
  };

  const handleSubmitForm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (hasSubmittedRef.current) return;
    if (debt.availablePaise <= 0) {
      setError('No remaining payable balance for this settlement.');
      return;
    }
    if (parsedPaise <= 0) {
      setError('Enter a valid payment amount greater than ₹0.');
      return;
    }
    if (parsedPaise > debt.availablePaise) {
      setError(
        `Amount cannot exceed outstanding debt (${formatPaiseToInr(debt.availablePaise)}).`,
      );
      return;
    }

    hasSubmittedRef.current = true;
    setError('');
    onSubmit({
      groupId,
      payerMemberId: debt.debtorMemberId,
      recipientMemberId: debt.creditorMemberId,
      amountPaise: parsedPaise,
      paymentMethod,
      note: buildCombinedPaymentNote(note, transactionRef),
      transactionReference: transactionRef.trim() || undefined,
    });
    onClose();
  };

  const handleReturnConfirmYes = () => {
    if (hasSubmittedRef.current) return;
    if (debt.availablePaise <= 0) {
      setError('This balance is no longer payable.');
      return;
    }
    if (parsedPaise <= 0 || parsedPaise > debt.availablePaise) {
      setError(
        `Outstanding balance changed to ${formatPaiseToInr(debt.availablePaise)}. Review amount before reporting.`,
      );
      return;
    }

    hasSubmittedRef.current = true;
    setError('');
    onSubmit({
      groupId,
      payerMemberId: debt.debtorMemberId,
      recipientMemberId: debt.creditorMemberId,
      amountPaise: parsedPaise,
      paymentMethod: 'MANUAL_UPI',
      note: buildCombinedPaymentNote(note, transactionRef),
      transactionReference: transactionRef.trim() || undefined,
    });
    onClose();
  };

  const handleReturnConfirmNo = () => {
    const effectiveUserId =
      currentUserId ??
      members.find((m) => m.id === debt.debtorMemberId)?.userId ??
      null;
    if (effectiveUserId) {
      clearPendingUpiIntent(effectiveUserId);
      onIntentCleared?.();
    }
    setError('');
    setFlowStep('form');
  };

  const modalTitle =
    flowStep === 'return_prompt'
      ? 'Confirm Payment Completion'
      : activeMode === 'DIRECT_UPI'
      ? 'Pay via UPI'
      : 'Record Payment';

  const modalDescription =
    flowStep === 'return_prompt'
      ? `Did you successfully complete the UPI payment of ${formatPaiseToInr(
          parsedPaise,
        )} to ${debt.creditorDisplayName}?`
      : activeMode === 'DIRECT_UPI'
      ? `Send payment to ${debt.creditorDisplayName} in ${groupName}.`
      : `Report an offline payment to ${debt.creditorDisplayName} in ${groupName}.`;

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={modalTitle}
      description={modalDescription}
      titleId="dedicated-payment-modal-title"
    >
      {flowStep === 'return_prompt' ? (
        <div className="space-y-5">
          <div className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] p-4 text-sm space-y-3">
            <div className="flex justify-between items-baseline">
              <span className="text-[var(--text-secondary)]">Amount</span>
              <span className="font-bold font-[var(--font-numeric)] text-base text-[var(--text-primary)]">
                {formatPaiseToInr(parsedPaise)}
              </span>
            </div>
            <div className="flex justify-between items-baseline">
              <span className="text-[var(--text-secondary)]">Recipient</span>
              <span className="font-semibold text-[var(--text-primary)]">
                {debt.creditorDisplayName}
              </span>
            </div>
            {recipientUpiId && (
              <div className="flex justify-between items-baseline">
                <span className="text-[var(--text-secondary)]">UPI ID</span>
                <span className="font-mono text-xs text-[var(--text-primary)]">
                  {recipientUpiId}
                </span>
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor="transaction-ref-input"
              className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase"
            >
              UPI Transaction Reference / UTR (optional)
            </label>
            <input
              id="transaction-ref-input"
              type="text"
              value={transactionRef}
              onChange={(e) => setTransactionRef(e.target.value)}
              placeholder="e.g. UPI/239482934823"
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

          <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
            Returning from your UPI app is not automatic proof of payment. Please confirm only if you actually completed the transfer. The receiver will independently verify and confirm receipt.
          </p>

          <div className="flex flex-col sm:flex-row gap-2 pt-2">
            <button
              type="button"
              onClick={handleReturnConfirmNo}
              className="flex-1 inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
            >
              No, I didn&apos;t pay
            </button>
            <button
              type="button"
              onClick={handleReturnConfirmYes}
              className="flex-1 inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] hover:opacity-90"
            >
              Yes, I made the payment
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmitForm} noValidate className="space-y-4">
          {/* Recipient Information Card */}
          <div className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] p-3.5 space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Recipient
              </span>
              <span className="font-semibold text-[var(--text-primary)]">
                {debt.creditorDisplayName}
              </span>
            </div>

            {(activeMode === 'DIRECT_UPI' || paymentMethod === 'MANUAL_UPI') && (
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[var(--text-secondary)] text-sm">UPI ID</span>
                {isLoadingDetails ? (
                  <span className="text-xs text-[var(--text-secondary)]">Loading…</span>
                ) : loadError ? (
                  <span className="text-xs text-[var(--color-to-give)]">
                    {loadError}
                  </span>
                ) : recipientUpiId ? (
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-bold text-[var(--text-primary)]">
                      {recipientUpiId}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyUpi}
                      className="rounded px-2 py-0.5 text-[11px] font-semibold bg-[var(--color-ink-black)] text-[var(--color-card-white)] hover:opacity-90"
                    >
                      {copiedUpi ? 'Copied!' : 'Copy'}
                    </button>
                  </div>
                ) : (
                  <span className="text-xs italic text-[var(--text-secondary)]">
                    Not provided (use Cash or Manual UPI)
                  </span>
                )}
              </div>
            )}

            <div className="pt-1 border-t border-[var(--border-default)] flex items-baseline justify-between gap-2">
              <span className="text-[var(--text-secondary)] text-sm">
                Outstanding balance
              </span>
              <span className="amount font-bold text-[var(--text-primary)]">
                {formatPaiseToInr(debt.availablePaise)}
              </span>
            </div>
          </div>

          {/* QR Code Alternative Preview if DIRECT_UPI or MANUAL_UPI and available */}
          {(activeMode === 'DIRECT_UPI' || paymentMethod === 'MANUAL_UPI') && recipientQrUrl && (
            <div className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-page)] p-3.5 text-center space-y-2">
              <span className="block text-xs font-semibold tracking-wider text-[var(--text-secondary)] uppercase">
                Recipient UPI QR Code
              </span>
              {qrImageLoadFailed ? (
                <p role="status" className="text-xs text-[var(--text-secondary)] py-4">
                  QR code preview could not be loaded. Reopen this screen to refresh the image or use the UPI ID above.
                </p>
              ) : (
                <div className="flex justify-center">
                  <img
                    src={recipientQrUrl}
                    alt={`${debt.creditorDisplayName}'s UPI QR`}
                    referrerPolicy="no-referrer"
                    onError={() => setQrImageLoadFailed(true)}
                    className="h-36 w-36 object-contain rounded border border-[var(--border-default)] bg-white p-1"
                  />
                </div>
              )}
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {QR_SAFETY_WARNING_TEXT}
              </p>
            </div>
          )}

          {activeMode === 'DIRECT_UPI' && !recipientUpiId && recipientQrUrl && (
            <div
              role="note"
              className="rounded-[var(--radius-input)] border border-[var(--color-warning-amber)]/30 bg-[var(--color-warning-amber)]/5 p-3.5 text-xs text-[var(--text-primary)] space-y-1"
            >
              <p className="font-semibold">QR-Only Recipient</p>
              <p className="text-[var(--text-secondary)]">
                {debt.creditorDisplayName} has provided a QR code but no UPI ID. Scan the QR code above with any UPI app to pay, then submit your payment report below.
              </p>
            </div>
          )}

          {/* Payment Method Selector if in Manual Record Mode */}
          {activeMode === 'MANUAL_RECORD' && (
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
          )}

          {/* Amount Input */}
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
            <div className="mt-1.5 flex justify-between text-xs text-[var(--text-secondary)]">
              <span>Estimated remaining balance:</span>
              <span className="font-bold text-[var(--text-primary)] font-[var(--font-numeric)]">
                {formatPaiseToInr(remainingEstimatePaise)}
              </span>
            </div>
          </div>

          {/* Note Input */}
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
              placeholder={
                activeMode === 'DIRECT_UPI'
                  ? 'e.g. Paid via UPI app'
                  : 'e.g. Paid in cash at metro gate'
              }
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

          <div className="flex flex-col gap-3 pt-1">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
              >
                Cancel
              </button>
              {activeMode === 'DIRECT_UPI' && recipientUpiId ? (
                <button
                  type="button"
                  disabled={isLaunchingUpi}
                  onClick={() => void handleLaunchUpiIntent()}
                  className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] hover:opacity-90 disabled:opacity-50"
                >
                  {isLaunchingUpi
                    ? 'Opening UPI app…'
                    : parsedPaise > 0
                      ? `Pay ${formatPaiseToInr(parsedPaise)} via UPI`
                      : 'Pay via UPI'}
                </button>
              ) : (
                <button
                  type="submit"
                  className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] hover:opacity-90"
                >
                  Submit Payment Report
                </button>
              )}
            </div>

            {/* Mode switch helper link */}
            <div className="text-center">
              {activeMode === 'DIRECT_UPI' ? (
                <button
                  type="button"
                  onClick={() => {
                    setActiveMode('MANUAL_RECORD');
                    setPaymentMethod('CASH');
                  }}
                  className="text-xs text-[var(--text-secondary)] underline-offset-4 hover:underline"
                >
                  Need to record an offline or cash payment instead?
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setActiveMode('DIRECT_UPI');
                    setPaymentMethod('MANUAL_UPI');
                  }}
                  className="text-xs text-[var(--text-secondary)] underline-offset-4 hover:underline"
                >
                  Pay directly via UPI instead
                </button>
              )}
            </div>
          </div>
        </form>
      )}
    </Modal>
  );
}
