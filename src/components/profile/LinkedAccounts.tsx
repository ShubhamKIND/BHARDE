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
import type { PluginListenerHandle } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import type { UserIdentity } from '@supabase/supabase-js';
import { supabase } from '../../lib/supabase';
import {
  buildOAuthRedirectUrl,
  clearPendingGoogleLink,
  clearPendingGoogleLinkIfIdle,
  isApprovedPopupRelayOrigin,
  isNativeAndroidPlatform,
  markPendingGoogleLink,
  OAUTH_LINK_UPDATED_EVENT,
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
  const activeLinkAttemptIdRef = useRef<string | null>(null);
  const popupCleanupRef = useRef<(() => void) | null>(null);
  const browserCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (popupCleanupRef.current) {
        popupCleanupRef.current();
        popupCleanupRef.current = null;
      }
      if (browserCleanupRef.current) {
        browserCleanupRef.current();
        browserCleanupRef.current = null;
      }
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

  useEffect(() => {
    const handleLinkUpdated = () => {
      if (!isMountedRef.current) return;
      setIsLinking(false);
      void loadIdentities();
    };
    window.addEventListener(OAUTH_LINK_UPDATED_EVENT, handleLinkUpdated);
    return () => {
      window.removeEventListener(OAUTH_LINK_UPDATED_EVENT, handleLinkUpdated);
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

    let redirectTo: string;
    try {
      redirectTo = buildOAuthRedirectUrl();
    } catch {
      setLinkMessage('Could not determine a valid return URL for Google account linking.');
      setLinkMessageType('error');
      return;
    }

    const isEmbeddedIframe = (() => {
      try {
        return window.self !== window.top;
      } catch {
        return true;
      }
    })();

    if (
      isEmbeddedIframe &&
      (!isApprovedPopupRelayOrigin(window.location.origin) ||
        new URL(redirectTo).origin !== window.location.origin)
    ) {
      setLinkMessage(
        'Google account linking inside this preview frame is disabled for security. Open BHARDE in a full browser tab or at https://bharde.ai.studio to link your account.',
      );
      setLinkMessageType('error');
      return;
    }

    setIsLinking(true);
    setLinkMessage(null);
    const linkAttemptId = markPendingGoogleLink(userId);
    activeLinkAttemptIdRef.current = linkAttemptId;

    try {
      if (isNativeAndroidPlatform()) {
        const { data, error } = await supabase.auth.linkIdentity({
          provider: 'google',
          options: { redirectTo, skipBrowserRedirect: true },
        });

        if (error || !data?.url) {
          clearPendingGoogleLink(linkAttemptId);
          if (!isMountedRef.current) return;
          if (error?.message?.toLowerCase().includes('identity_already_exists')) {
            setLinkMessage(
              'This Google account is already linked to a different BHARDE account. ' +
                'No accounts were merged.',
            );
          } else {
            setLinkMessage('Could not start Google account linking. Please try again.');
          }
          setLinkMessageType('error');
          if (activeLinkAttemptIdRef.current === linkAttemptId) {
            setIsLinking(false);
          }
          return;
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(data.url);
        } catch {
          clearPendingGoogleLink(linkAttemptId);
          if (!isMountedRef.current) return;
          setLinkMessage('Invalid OAuth redirect URL.');
          setLinkMessageType('error');
          if (activeLinkAttemptIdRef.current === linkAttemptId) {
            setIsLinking(false);
          }
          return;
        }

        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
          clearPendingGoogleLink(linkAttemptId);
          if (!isMountedRef.current) return;
          setLinkMessage('Invalid OAuth redirect URL.');
          setLinkMessageType('error');
          if (activeLinkAttemptIdRef.current === linkAttemptId) {
            setIsLinking(false);
          }
          return;
        }

        if (browserCleanupRef.current) {
          browserCleanupRef.current();
          browserCleanupRef.current = null;
        }

        let finishedHandle: PluginListenerHandle | null = null;
        let disposed = false;
        const cleanupBrowser = () => {
          disposed = true;
          if (finishedHandle) {
            void finishedHandle.remove();
            finishedHandle = null;
          }
          if (browserCleanupRef.current === cleanupBrowser) {
            browserCleanupRef.current = null;
          }
        };
        browserCleanupRef.current = cleanupBrowser;

        try {
          finishedHandle = await Browser.addListener('browserFinished', () => {
            cleanupBrowser();
            clearPendingGoogleLinkIfIdle(linkAttemptId);
            if (isMountedRef.current && activeLinkAttemptIdRef.current === linkAttemptId) {
              setIsLinking(false);
            }
          });
          if (disposed) {
            void finishedHandle.remove();
            finishedHandle = null;
            return;
          }
        } catch {
          // Proceed even if listener registration fails
        }

        try {
          await Browser.open({ url: parsedUrl.toString() });
        } catch {
          cleanupBrowser();
          clearPendingGoogleLink(linkAttemptId);
          if (!isMountedRef.current) return;
          setLinkMessage('Could not start Google account linking. Please try again.');
          setLinkMessageType('error');
          if (activeLinkAttemptIdRef.current === linkAttemptId) {
            setIsLinking(false);
          }
        }
        return;
      }

      if (isEmbeddedIframe) {
        const { data, error } = await supabase.auth.linkIdentity({
          provider: 'google',
          options: { redirectTo, skipBrowserRedirect: true },
        });

        if (error || !data?.url) {
          clearPendingGoogleLink(linkAttemptId);
          if (!isMountedRef.current) return;
          if (error?.message?.toLowerCase().includes('identity_already_exists')) {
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

        const parsedUrl = new URL(data.url);
        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
          clearPendingGoogleLink(linkAttemptId);
          if (!isMountedRef.current) return;
          setLinkMessage('Invalid OAuth redirect URL.');
          setLinkMessageType('error');
          setIsLinking(false);
          return;
        }

        const popup = window.open(data.url, 'bharde_google_link', 'width=520,height=660');
        if (!popup) {
          clearPendingGoogleLink(linkAttemptId);
          if (!isMountedRef.current) return;
          setLinkMessage(
            'Pop-up was blocked. Please allow pop-ups or open this app in a full browser tab to link Google.',
          );
          setLinkMessageType('error');
          setIsLinking(false);
          return;
        }

        let settled = false;
        const cleanup = () => {
          window.removeEventListener('message', onMessage);
          clearInterval(pollTimer);
          popupCleanupRef.current = null;
        };

        const finishPopupLink = async (linkedSuccess: boolean, errorMessage?: string) => {
          if (settled) return;
          settled = true;
          cleanup();
          clearPendingGoogleLink(linkAttemptId);
          if (!isMountedRef.current) return;
          if (linkedSuccess) {
            await loadIdentities();
            if (!isMountedRef.current) return;
            setLinkMessage('Google account linked successfully.');
            setLinkMessageType('success');
          } else if (errorMessage) {
            setLinkMessage(errorMessage);
            setLinkMessageType('error');
          }
          setIsLinking(false);
        };

        const redirectOrigin = new URL(redirectTo).origin;
        const onMessage = (event: MessageEvent) => {
          if (
            event.origin !== window.location.origin &&
            event.origin !== redirectOrigin
          ) {
            return;
          }
          if (event.source !== popup) return;
          const payload = event.data as { type?: string; message?: unknown } | null;
          if (!payload || typeof payload.type !== 'string') return;

          if (payload.type === 'BHARDE_OAUTH_LINKED') {
            void finishPopupLink(true);
          } else if (payload.type === 'BHARDE_OAUTH_LINK_ERROR') {
            const msg =
              typeof payload.message === 'string' && payload.message.trim().length > 0
                ? payload.message
                : 'Could not link Google account. Please try again.';
            void finishPopupLink(false, msg);
          }
        };

        const pollTimer = setInterval(() => {
          if (popup.closed) {
            void finishPopupLink(false);
          }
        }, 500);

        popupCleanupRef.current = cleanup;
        window.addEventListener('message', onMessage);
        return;
      }

      const { error } = await supabase.auth.linkIdentity({
        provider: 'google',
        options: { redirectTo },
      });

      // If linkIdentity returns an error synchronously (before redirect),
      // clear the pending marker and display a readable message.
      if (error) {
        clearPendingGoogleLink(linkAttemptId);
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
      clearPendingGoogleLink(linkAttemptId);
      if (!isMountedRef.current) return;
      setLinkMessage('Could not start Google account linking. Please try again.');
      setLinkMessageType('error');
      setIsLinking(false);
    }
  }, [isLinking, loadIdentities, userId]);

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
          {/* Phone (only rendered if user has a verified/linked mobile number) */}
          {isPhoneLinked && (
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
                  <p className="text-xs text-[var(--text-secondary)]">
                    {isGoogleLinked
                      ? 'Verified mobile number'
                      : 'Primary account'}
                  </p>
                </div>
              </div>
              <span className="text-xs font-medium text-[var(--text-secondary)]">Linked</span>
            </li>
          )}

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
                  {isGoogleLinked
                    ? isPhoneLinked
                      ? 'Linked as secondary identity'
                      : 'Primary sign-in account'
                    : 'Not linked'}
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
