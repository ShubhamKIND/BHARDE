/**
 * BHARDE V1 — Profile Payment Details Section
 *
 * Allows each authenticated member to optionally manage their own:
 * - UPI ID (save, update, remove, copy)
 * - UPI QR Code image (PNG/JPG/JPEG upload to private storage, preview, replace, remove)
 *
 * Cleanly handles all 4 states:
 *   1. UPI ID + QR code
 *   2. UPI ID only
 *   3. QR code only
 *   4. Neither configured
 */

import { type ChangeEvent, type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchMyPaymentDetails,
  getPaymentQrSignedUrl,
  removeMyUpiQr,
  saveMyUpiId,
  uploadMyUpiQr,
  type UserPaymentDetails,
} from '../../lib/paymentDetailsService';
import { validateUpiId } from '../../utils/upi';
import { isSafeQrImageUrl, QR_SAFETY_WARNING_TEXT } from '../../utils/qrSecurity';

export interface PaymentDetailsSectionProps {
  readonly userId: string | null;
}

export function PaymentDetailsSection({ userId }: PaymentDetailsSectionProps) {
  const [details, setDetails] = useState<UserPaymentDetails | null>(null);
  const [upiInput, setUpiInput] = useState('');
  const [qrSignedUrl, setQrSignedUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [upiError, setUpiError] = useState<string | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);
  const [qrLoadFailed, setQrLoadFailed] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusType, setStatusType] = useState<'success' | 'error'>('success');
  const [copiedUpi, setCopiedUpi] = useState(false);

  const [isSavingUpi, setIsSavingUpi] = useState(false);
  const [isUploadingQr, setIsUploadingQr] = useState(false);
  const [isRemovingQr, setIsRemovingQr] = useState(false);

  const isMountedRef = useRef(true);
  const savingUpiRef = useRef(false);
  const uploadingQrRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadPaymentDetails = useCallback(async (cancelledRef?: { current: boolean }) => {
    if (!userId) {
      if (cancelledRef?.current) return;
      setDetails(null);
      setUpiInput('');
      setQrSignedUrl(null);
      setIsLoading(false);
      return;
    }

    if (cancelledRef?.current) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const loaded = await fetchMyPaymentDetails(userId);
      const signed = loaded?.upiQrPath
        ? await getPaymentQrSignedUrl(loaded.upiQrPath)
        : null;
      if (!isMountedRef.current || cancelledRef?.current) return;
      setDetails(loaded);
      setUpiInput(loaded?.upiId ?? '');
      setQrLoadFailed(false);
      setQrSignedUrl(signed && isSafeQrImageUrl(signed) ? signed : null);
    } catch (err: unknown) {
      if (!isMountedRef.current || cancelledRef?.current) return;
      setLoadError(
        err instanceof Error
          ? err.message
          : 'Could not load your payment details.',
      );
    } finally {
      if (isMountedRef.current && !cancelledRef?.current) {
        setIsLoading(false);
      }
    }
  }, [userId]);

  useEffect(() => {
    const cancelledRef = { current: false };
    void Promise.resolve().then(() => {
      if (!cancelledRef.current) {
        void loadPaymentDetails(cancelledRef);
      }
    });
    return () => {
      cancelledRef.current = true;
    };
  }, [loadPaymentDetails]);

  const handleSaveUpi = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!userId || savingUpiRef.current) return;

    const trimmed = upiInput.trim();
    if (!trimmed) {
      setUpiError('Please enter a UPI ID, or use Remove to clear your saved UPI ID.');
      return;
    }

    const check = validateUpiId(trimmed);
    if (!check.valid) {
      setUpiError(check.error);
      return;
    }

    savingUpiRef.current = true;
    setIsSavingUpi(true);
    setUpiError(null);
    setStatusMessage(null);

    try {
      const saved = await saveMyUpiId(userId, check.normalized);
      if (!isMountedRef.current) return;
      setDetails(saved);
      setUpiInput(saved?.upiId ?? '');
      setStatusType('success');
      setStatusMessage(details?.upiId ? 'UPI ID updated.' : 'UPI ID saved.');
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      setUpiError(
        err instanceof Error ? err.message : 'Could not save your UPI ID.',
      );
    } finally {
      savingUpiRef.current = false;
      if (isMountedRef.current) {
        setIsSavingUpi(false);
      }
    }
  };

  const handleRemoveUpi = async () => {
    if (!userId || savingUpiRef.current || !details?.upiId) return;
    savingUpiRef.current = true;
    setIsSavingUpi(true);
    setUpiError(null);
    setStatusMessage(null);

    try {
      const next = await saveMyUpiId(userId, null);
      if (!isMountedRef.current) return;
      setDetails(next);
      setUpiInput('');
      setCopiedUpi(false);
      setStatusType('success');
      setStatusMessage('UPI ID removed.');
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      setStatusType('error');
      setStatusMessage(
        err instanceof Error ? err.message : 'Could not remove your UPI ID.',
      );
    } finally {
      savingUpiRef.current = false;
      if (isMountedRef.current) {
        setIsSavingUpi(false);
      }
    }
  };

  const handleCopyUpi = async () => {
    if (!details?.upiId) return;
    try {
      await navigator.clipboard.writeText(details.upiId);
      setCopiedUpi(true);
      setTimeout(() => {
        if (isMountedRef.current) setCopiedUpi(false);
      }, 2000);
    } catch {
      setStatusType('error');
      setStatusMessage('Could not copy UPI ID to clipboard.');
    }
  };

  const handleQrFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !userId || uploadingQrRef.current) return;

    uploadingQrRef.current = true;
    setIsUploadingQr(true);
    setQrError(null);
    setStatusMessage(null);

    try {
      const { details: nextDetails, signedUrl } = await uploadMyUpiQr(
        userId,
        file,
        details?.upiQrPath ?? null,
      );
      if (!isMountedRef.current) return;
      setDetails(nextDetails);
      setQrLoadFailed(false);
      setQrSignedUrl(signedUrl && isSafeQrImageUrl(signedUrl) ? signedUrl : null);
      setStatusType('success');
      setStatusMessage(
        details?.upiQrPath ? 'UPI QR code replaced.' : 'UPI QR code uploaded.',
      );
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      setQrError(
        err instanceof Error ? err.message : 'Could not upload QR code.',
      );
    } finally {
      uploadingQrRef.current = false;
      if (isMountedRef.current) {
        setIsUploadingQr(false);
      }
    }
  };

  const handleRemoveQr = async () => {
    if (!userId || uploadingQrRef.current || !details?.upiQrPath) return;
    uploadingQrRef.current = true;
    setIsRemovingQr(true);
    setQrError(null);
    setStatusMessage(null);

    try {
      const next = await removeMyUpiQr(userId, details.upiQrPath);
      if (!isMountedRef.current) return;
      setDetails(next);
      setQrSignedUrl(null);
      setStatusType('success');
      setStatusMessage('UPI QR code removed.');
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      setQrError(
        err instanceof Error ? err.message : 'Could not remove QR code.',
      );
    } finally {
      uploadingQrRef.current = false;
      if (isMountedRef.current) {
        setIsRemovingQr(false);
      }
    }
  };

  const hasSavedUpiId = Boolean(details?.upiId);
  const hasSavedQr = Boolean(details?.upiQrPath);

  const readinessLabel = hasSavedUpiId && hasSavedQr
    ? 'UPI ID and QR code ready for group payments'
    : hasSavedUpiId
      ? 'UPI ID ready · QR code optional'
      : hasSavedQr
        ? 'UPI QR code ready · UPI ID optional'
        : 'No UPI ID or QR code added yet';

  return (
    <div className="editorial-card space-y-5 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            UPI Payment Details
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
            {readinessLabel}
          </p>
        </div>
        <span className="rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Optional
        </span>
      </div>

      {isLoading && (
        <p className="text-sm text-[var(--text-secondary)]">
          Loading payment details…
        </p>
      )}

      {loadError && !isLoading && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-[var(--color-to-give)]">
            {loadError}
          </p>
          <button
            type="button"
            onClick={() => void loadPaymentDetails()}
            className="text-xs font-semibold text-[var(--text-primary)] underline underline-offset-2"
          >
            Retry
          </button>
        </div>
      )}

      {!isLoading && !loadError && (
        <div className="space-y-6">
          {/* UPI ID Form */}
          <form onSubmit={handleSaveUpi} noValidate className="space-y-3">
            <div>
              <label
                htmlFor="profile-upi-id"
                className="block text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]"
              >
                UPI ID
              </label>
              <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
                <input
                  id="profile-upi-id"
                  type="text"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={upiInput}
                  onChange={(ev) => {
                    setUpiInput(ev.target.value);
                    if (upiError) setUpiError(null);
                    if (statusMessage) setStatusMessage(null);
                  }}
                  placeholder="e.g. name@okaxis"
                  maxLength={100}
                  disabled={!userId || isSavingUpi}
                  className="min-h-12 flex-1 px-3.5 py-2.5 text-sm"
                  aria-describedby={upiError ? 'profile-upi-error' : 'profile-upi-hint'}
                />
                <button
                  type="submit"
                  disabled={!userId || isSavingUpi}
                  className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-2.5 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  {isSavingUpi
                    ? 'Saving…'
                    : hasSavedUpiId
                      ? 'Update UPI ID'
                      : 'Save UPI ID'}
                </button>
              </div>
              <p id="profile-upi-hint" className="mt-1.5 text-xs text-[var(--text-secondary)]">
                Group members can tap this UPI ID to pay their ride share directly from their UPI app.
              </p>
              {upiError && (
                <p
                  id="profile-upi-error"
                  role="alert"
                  className="mt-1.5 text-xs font-medium text-[var(--color-to-give)]"
                >
                  {upiError}
                </p>
              )}
            </div>

            {hasSavedUpiId && details?.upiId && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
                <span className="truncate text-sm font-medium text-[var(--text-primary)]">
                  {details.upiId}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyUpi()}
                    className="min-h-10 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-card)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-page)]"
                  >
                    {copiedUpi ? 'Copied' : 'Copy UPI ID'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRemoveUpi()}
                    disabled={isSavingUpi}
                    className="min-h-10 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-transparent px-3 py-1.5 text-xs font-semibold text-[var(--color-to-give)] hover:bg-[var(--bg-to-give)] disabled:opacity-50"
                  >
                    Remove UPI ID
                  </button>
                </div>
              </div>
            )}
          </form>

          {/* UPI QR Code Section */}
          <div className="space-y-3 border-t border-[var(--border-default)] pt-5">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                UPI QR Code
              </p>
              <p className="mt-1 text-xs text-[var(--text-secondary)]">
                Upload a PNG or JPG screenshot of your UPI QR code (max 2 MB).
              </p>
            </div>

            {hasSavedQr && (
              <div className="space-y-2 rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-4">
                {qrSignedUrl && isSafeQrImageUrl(qrSignedUrl) && !qrLoadFailed ? (
                  <img
                    src={qrSignedUrl}
                    alt="Your saved UPI QR code"
                    referrerPolicy="no-referrer"
                    onError={() => setQrLoadFailed(true)}
                    className="mx-auto max-h-56 w-auto rounded-[var(--radius-input)] border border-[var(--border-default)] bg-white object-contain p-2"
                  />
                ) : (
                  <p className="text-center text-xs text-[var(--text-secondary)]">
                    QR code saved securely. Preview unavailable right now.
                  </p>
                )}
                <p className="text-center text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {QR_SAFETY_WARNING_TEXT}
                </p>
              </div>
            )}

            <input
              ref={fileInputRef}
              id="profile-upi-qr-input"
              type="file"
              accept=".png,.jpg,.jpeg,image/png,image/jpeg"
              onChange={(ev) => void handleQrFileChange(ev)}
              className="sr-only"
              aria-label="Upload UPI QR code image"
            />

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={!userId || isUploadingQr || isRemovingQr}
                className="inline-flex min-h-12 flex-1 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-[var(--bg-card)] px-4 py-2.5 text-sm font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:opacity-60"
              >
                {isUploadingQr
                  ? 'Uploading QR…'
                  : hasSavedQr
                    ? 'Replace QR Code'
                    : 'Upload QR Code'}
              </button>

              {hasSavedQr && (
                <button
                  type="button"
                  onClick={() => void handleRemoveQr()}
                  disabled={!userId || isUploadingQr || isRemovingQr}
                  className="inline-flex min-h-12 items-center justify-center rounded-[var(--radius-button)] border border-[var(--border-default)] bg-transparent px-4 py-2.5 text-sm font-semibold text-[var(--color-to-give)] transition-colors hover:bg-[var(--bg-to-give)] disabled:opacity-60"
                >
                  {isRemovingQr ? 'Removing…' : 'Remove QR'}
                </button>
              )}
            </div>

            {qrError && (
              <p role="alert" className="text-xs font-medium text-[var(--color-to-give)]">
                {qrError}
              </p>
            )}
          </div>

          {statusMessage && (
            <p
              role="status"
              aria-live="polite"
              className={`rounded-[var(--radius-input)] px-3.5 py-2.5 text-xs font-medium ${
                statusType === 'success'
                  ? 'border border-[var(--color-to-get)]/25 bg-[var(--bg-to-get)] text-[var(--color-to-get)]'
                  : 'border border-[var(--color-to-give)]/25 bg-[var(--bg-to-give)] text-[var(--color-to-give)]'
              }`}
            >
              {statusMessage}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
