/**
 * BHARDE Phase 5.4 — Linked Accounts Panel
 *
 * Displays the authenticated user's linked identity providers and allows
 * them to link their Google account to their existing phone account.
 *
 * Identity Policy Enforced Here:
 * - Phone OTP is the primary identity and is always shown.
 * - Google is an optional secondary identity.
 * - Linking uses only supabase.auth.linkIdentity (never signInWithOAuth).
 * - Linking requires an existing authenticated session; blocked without one.
 * - The phone session is never replaced or invalidated during linking.
 * - Identity-already-linked conflicts produce a clear message; no merge occurs.
 *
 * Security:
 * - Never logs access tokens, refresh tokens, or OAuth redirect URLs.
 * - Never calls signInWithOAuth as a fallback.
 * - Duplicate link attempts are blocked while in progress.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { UserIdentity } from '@supabase/supabase-js';
import { supabase } from '../../lib/supabase';
import {
  buildOAuthRedirectUrl,
  clearPendingGoogleLink,
  markPendingGoogleLink,
} from '../../hooks/useOAuthReturn';

// ---- Types ------------------------------------------------------------------

type IdentityLoadStatus = 'loading' | 'ready' | 'error';

// ---- Sub-components ---------------------------------------------------------

function LoadingSpinner() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4 animate-spin"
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

// ---- Helpers ----------------------------------------------------------------

function hasProvider(identities: UserIdentity[], provider: string): boolean {
  return identities.some((id) => id.provider === provider);
}

// ---- Component --------------------------------------------------------------

export interface LinkedAccountsProps {
  /** The currently authenticated user's ID. Required to guard against missing sessions. */
  readonly userId: string | null;
}

/**
 * Linked Accounts panel: shows linked identity providers and allows
 * the user to add Google as a secondary identity to their phone account.
 */
export function LinkedAccounts({ userId }: LinkedAccountsProps) {
  const [identities, setIdentities] = useState<UserIdentity[]>([]);
  const [identityStatus, setIdentityStatus] = useState<IdentityLoadStatus>('loading');
  const [identityError, setIdentityError] = useState<string | null>(null);
  const [isLinking, setIsLinking] = useState(false);
  const [linkMessage, setLinkMessage] = useState<string | null>(null);
  const [linkMessageType, setLinkMessageType] = useState<'success' | 'error'>('error');

  // Prevent stale async updates after unmount
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // ── Load identities ────────────────────────────────────────────────────────

  const loadIdentities = useCallback(async () => {
    if (!isMountedRef.current) return;
    setIdentityStatus('loading');
    setIdentityError(null);

    try {
      const { data, error } = await supabase.auth.getUserIdentities();

      if (!isMountedRef.current) return;

      if (error) {
        setIdentityError('Could not load linked accounts. Please try again.');
        setIdentityStatus('error');
        return;
      }

      setIdentities(data?.identities ?? []);
      setIdentityStatus('ready');
    } catch {
      if (!isMountedRef.current) return;
      setIdentityError('Could not load linked accounts. Please try again.');
      setIdentityStatus('error');
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      await Promise.resolve();
      if (!cancelled) {
        await loadIdentities();
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [loadIdentities]);

  // ── Initiate linking ───────────────────────────────────────────────────────

  const handleLinkGoogle = useCallback(async () => {
    if (isLinking) return;
    if (!userId) {
      setLinkMessage('You must be signed in to link a Google account.');
      setLinkMessageType('error');
      return;
    }

    setIsLinking(true);
    setLinkMessage(null);
    markPendingGoogleLink(userId);

    try {
      const { error } = await supabase.auth.linkIdentity({
        provider: 'google',
        options: { redirectTo: buildOAuthRedirectUrl() },
      });

      // If linkIdentity returns an error synchronously (before redirect),
      // clear the pending marker and display a readable message.
      if (error) {
        clearPendingGoogleLink();
        if (!isMountedRef.current) return;

        // Detect already-linked conflict
        if (error.message?.toLowerCase().includes('identity_already_exists')) {
          setLinkMessage(
            'This Google account is already linked to a different BHARDE account. ' +
              'No accounts were merged.',
          );
        } else {
          setLinkMessage('Could not start Google account linking. Please try again.');
        }
        setLinkMessageType('error');
        setIsLinking(false);
        return;
      }

      // On success: browser will redirect to Google; component will unmount.
      // isLinking stays true intentionally to block duplicate clicks during redirect.
    } catch {
      clearPendingGoogleLink();
      if (!isMountedRef.current) return;
      setLinkMessage('Could not start Google account linking. Please try again.');
      setLinkMessageType('error');
      setIsLinking(false);
    }
  }, [isLinking, userId]);

  // ── Render ─────────────────────────────────────────────────────────────────

  const isGoogleLinked = identityStatus === 'ready' && hasProvider(identities, 'google');
  const isPhoneLinked = identityStatus === 'ready' && hasProvider(identities, 'phone');

  return (
    <div className="editorial-card space-y-5 p-5 sm:p-6">
      <h2 className="text-sm font-semibold text-[var(--text-primary)]">Linked Accounts</h2>

      {/* Identity list */}
      {identityStatus === 'loading' && (
        <div className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
          <LoadingSpinner />
          <span>Loading linked accounts…</span>
        </div>
      )}

      {identityStatus === 'error' && (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-[var(--color-error,#dc2626)]">
            {identityError}
          </p>
          <button
            type="button"
            onClick={() => void loadIdentities()}
            className="text-sm font-medium text-[var(--text-primary)] underline underline-offset-2"
          >
            Retry
          </button>
        </div>
      )}

      {identityStatus === 'ready' && (
        <ul className="space-y-3" aria-label="Linked identity providers">
          {/* Phone — always the primary identity */}
          <li className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-sm"
              >
                📱
              </span>
              <div>
                <p className="text-sm font-medium text-[var(--text-primary)]">Phone</p>
                <p className="text-xs text-[var(--text-secondary)]">Primary account</p>
              </div>
            </div>
            {isPhoneLinked && (
              <span className="text-xs font-medium text-[var(--text-secondary)]">Linked</span>
            )}
          </li>

          {/* Google */}
          <li className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-sm"
              >
                G
              </span>
              <div>
                <p className="text-sm font-medium text-[var(--text-primary)]">Google</p>
                <p className="text-xs text-[var(--text-secondary)]">
                  {isGoogleLinked ? 'Linked as secondary identity' : 'Not linked'}
                </p>
              </div>
            </div>
            {isGoogleLinked ? (
              <span className="text-xs font-medium text-[var(--text-secondary)]">Linked</span>
            ) : (
              <button
                type="button"
                onClick={() => void handleLinkGoogle()}
                disabled={isLinking || !userId}
                aria-label="Add Google Account"
                className="inline-flex items-center gap-1.5 rounded-[var(--radius-button)] border border-[var(--border-default)] bg-transparent px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isLinking ? (
                  <>
                    <LoadingSpinner />
                    <span>Linking…</span>
                  </>
                ) : (
                  'Add Google Account'
                )}
              </button>
            )}
          </li>
        </ul>
      )}

      {/* Link result message (success or error) */}
      {linkMessage && (
        <p
          role="status"
          aria-live="polite"
          className={`text-sm ${
            linkMessageType === 'success'
              ? 'text-[var(--color-success,#16a34a)]'
              : 'text-[var(--color-error,#dc2626)]'
          }`}
        >
          {linkMessage}
        </p>
      )}
    </div>
  );
}
