/**
 * BHARDE — Google OAuth Authentication Screen
 *
 * Single primary sign-in flow using Supabase Google OAuth.
 * Phone OTP authentication has been removed for BHARDE V1.
 *
 * Security:
 * - Uses only the public anon key (via supabase singleton from lib/supabase.ts).
 * - Never collects or stores Google passwords or OAuth client secrets.
 * - Prevents duplicate submissions via googleSigningInRef guard.
 * - When embedded inside an iframe (e.g. AI Studio preview), launches Google OAuth
 *   in a top-level popup and validates postMessage origin + popup source.
 */

import { useEffect, useRef, useState } from 'react';
import type { PluginListenerHandle } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { supabase } from '../../lib/supabase';
import {
  buildOAuthRedirectUrl,
  clearPendingGoogleSignIn,
  clearPendingGoogleSignInIfIdle,
  isApprovedPopupRelayOrigin,
  isNativeAndroidPlatform,
  markPendingGoogleSignIn,
} from '../../hooks/useOAuthReturn';

const SETTINGS_TIMEOUT_MS = 4000;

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

function GoogleLogo() {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5 shrink-0"
      viewBox="0 0 24 24"
    >
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.3 0 6.08-1.09 8.1-2.96l-3.88-3.05c-1.09.73-2.49 1.16-4.22 1.16-3.24 0-5.99-2.19-6.97-5.13H1.02v3.14C3.03 21.15 7.21 24 12 24Z"
      />
      <path
        fill="#FBBC05"
        d="M5.03 14.02A7.18 7.18 0 0 1 4.65 12c0-.7.13-1.38.38-2.02V6.84H1.02A11.98 11.98 0 0 0 0 12c0 1.94.46 3.77 1.02 5.16l4.01-3.14Z"
      />
      <path
        fill="#EA4335"
        d="M12 4.85c1.8 0 3.41.62 4.68 1.83l3.51-3.51C18.07 1.19 15.3 0 12 0 7.21 0 3.03 2.85 1.02 6.84l4.01 3.14c.98-2.94 3.73-5.13 6.97-5.13Z"
      />
    </svg>
  );
}

/**
 * Checks whether Google OAuth is enabled on the configured Supabase project
 * before redirecting the browser away from the app. Returns true if enabled
 * or if env/network settings cannot be probed (e.g. unit test environment).
 */
async function checkGoogleProviderEnabled(): Promise<boolean> {
  const url = import.meta.env.VITE_SUPABASE_URL?.trim();
  const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) {
    return true;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), SETTINGS_TIMEOUT_MS);

  try {
    const response = await fetch(`${url.replace(/\/$/, '')}/auth/v1/settings`, {
      headers: { apikey: anonKey },
      signal: controller.signal,
    });
    if (!response.ok) {
      return true;
    }
    const settings = (await response.json()) as {
      external?: { google?: boolean };
    };
    return settings.external?.google !== false;
  } catch {
    return true;
  } finally {
    clearTimeout(timeoutId);
  }
}

export function GoogleAuthScreen() {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isGoogleSigningIn, setIsGoogleSigningIn] = useState(false);

  // Prevents double-submission if button is clicked rapidly
  const googleSigningInRef = useRef(false);
  const activeAttemptIdRef = useRef<string | null>(null);
  const isMountedRef = useRef(true);
  const popupCleanupRef = useRef<(() => void) | null>(null);
  const browserCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        googleSigningInRef.current = false;
        setIsGoogleSigningIn(false);
        clearPendingGoogleSignIn();
      }
    };
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      isMountedRef.current = false;
      window.removeEventListener('pageshow', handlePageShow);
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

  const handleGoogleSignIn = async () => {
    if (googleSigningInRef.current) return;
    googleSigningInRef.current = true;
    setIsGoogleSigningIn(true);
    setSubmitError(null);

    const isEmbeddedIframe = (() => {
      try {
        return window.self !== window.top;
      } catch {
        return true;
      }
    })();

    try {
      const providerEnabled = await checkGoogleProviderEnabled();
      if (!providerEnabled) {
        setSubmitError(
          'Google sign-in is not enabled on the Supabase project yet. Enable the Google provider (Client ID and Client Secret) in Supabase Authentication settings.',
        );
        setIsGoogleSigningIn(false);
        googleSigningInRef.current = false;
        return;
      }

      let redirectTo: string;
      try {
        redirectTo = buildOAuthRedirectUrl();
      } catch (redirectError: unknown) {
        const msg =
          redirectError instanceof Error && redirectError.message.trim().length > 0
            ? redirectError.message
            : 'Could not determine a valid return URL for Google sign-in.';
        setSubmitError(msg);
        setIsGoogleSigningIn(false);
        googleSigningInRef.current = false;
        return;
      }

      if (
        isEmbeddedIframe &&
        (!isApprovedPopupRelayOrigin(window.location.origin) ||
          new URL(redirectTo).origin !== window.location.origin)
      ) {
        setSubmitError(
          'Google sign-in inside this preview frame is disabled for security. Open BHARDE in a full browser tab or at https://bharde.ai.studio to sign in.',
        );
        setIsGoogleSigningIn(false);
        googleSigningInRef.current = false;
        return;
      }

      const attemptId = markPendingGoogleSignIn();
      activeAttemptIdRef.current = attemptId;

      if (isNativeAndroidPlatform()) {
        const { data, error } = await supabase.auth.signInWithOAuth({
          provider: 'google',
          options: {
            redirectTo,
            skipBrowserRedirect: true,
          },
        });

        if (error || !data?.url) {
          clearPendingGoogleSignIn(attemptId);
          if (isMountedRef.current && activeAttemptIdRef.current === attemptId) {
            setSubmitError(
              error ? friendlyAuthError(error) : 'Could not start Google sign-in. Please try again.',
            );
            setIsGoogleSigningIn(false);
          }
          if (activeAttemptIdRef.current === attemptId) {
            googleSigningInRef.current = false;
          }
          return;
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(data.url);
        } catch {
          clearPendingGoogleSignIn(attemptId);
          if (isMountedRef.current && activeAttemptIdRef.current === attemptId) {
            setSubmitError('Invalid OAuth redirect URL.');
            setIsGoogleSigningIn(false);
          }
          if (activeAttemptIdRef.current === attemptId) {
            googleSigningInRef.current = false;
          }
          return;
        }

        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
          clearPendingGoogleSignIn(attemptId);
          if (isMountedRef.current && activeAttemptIdRef.current === attemptId) {
            setSubmitError('Invalid OAuth redirect URL.');
            setIsGoogleSigningIn(false);
          }
          if (activeAttemptIdRef.current === attemptId) {
            googleSigningInRef.current = false;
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
            clearPendingGoogleSignInIfIdle(attemptId);
            if (activeAttemptIdRef.current === attemptId) {
              googleSigningInRef.current = false;
              if (isMountedRef.current) {
                setIsGoogleSigningIn(false);
              }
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
          clearPendingGoogleSignIn(attemptId);
          if (isMountedRef.current && activeAttemptIdRef.current === attemptId) {
            setSubmitError('Could not open browser for Google sign-in. Please try again.');
            setIsGoogleSigningIn(false);
          }
          if (activeAttemptIdRef.current === attemptId) {
            googleSigningInRef.current = false;
          }
        }
        return;
      }

      if (isEmbeddedIframe) {
        const redirectOrigin = new URL(redirectTo).origin;
        const { data, error } = await supabase.auth.signInWithOAuth({
          provider: 'google',
          options: {
            redirectTo,
            skipBrowserRedirect: true,
          },
        });

        if (error || !data?.url) {
          clearPendingGoogleSignIn(attemptId);
          setSubmitError(
            error ? friendlyAuthError(error) : 'Could not start Google sign-in. Please try again.',
          );
          setIsGoogleSigningIn(false);
          googleSigningInRef.current = false;
          return;
        }

        const parsedUrl = new URL(data.url);
        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
          clearPendingGoogleSignIn(attemptId);
          setSubmitError('Invalid OAuth redirect URL.');
          setIsGoogleSigningIn(false);
          googleSigningInRef.current = false;
          return;
        }

        const popup = window.open(
          data.url,
          'bharde_google_oauth',
          'width=520,height=660',
        );
        if (!popup) {
          clearPendingGoogleSignIn(attemptId);
          setSubmitError(
            'Pop-up was blocked. Please allow pop-ups or open this app in a full browser tab to sign in with Google.',
          );
          setIsGoogleSigningIn(false);
          googleSigningInRef.current = false;
          return;
        }

        let settled = false;
        const cleanup = () => {
          window.removeEventListener('message', onMessage);
          clearInterval(pollTimer);
          popupCleanupRef.current = null;
        };

        const finishPopupFlow = (errorMessage?: string) => {
          if (settled) return;
          settled = true;
          cleanup();
          clearPendingGoogleSignIn(attemptId);
          if (errorMessage) {
            setSubmitError(errorMessage);
          }
          setIsGoogleSigningIn(false);
          googleSigningInRef.current = false;
        };

        const onMessage = async (event: MessageEvent) => {
          if (
            event.origin !== window.location.origin &&
            event.origin !== redirectOrigin
          ) {
            return;
          }
          if (event.source !== popup) return;
          const payload = event.data as
            | { type?: string; access_token?: unknown; refresh_token?: unknown; message?: unknown }
            | null;
          if (!payload || typeof payload.type !== 'string') return;

          if (
            payload.type === 'BHARDE_OAUTH_SESSION' &&
            typeof payload.access_token === 'string' &&
            payload.access_token.trim().length > 0 &&
            typeof payload.refresh_token === 'string' &&
            payload.refresh_token.trim().length > 0
          ) {
            try {
              const { error: sessionError } = await supabase.auth.setSession({
                access_token: payload.access_token,
                refresh_token: payload.refresh_token,
              });
              if (sessionError) {
                finishPopupFlow(friendlyAuthError(sessionError));
                return;
              }
              finishPopupFlow();
            } catch {
              finishPopupFlow('Network error. Please check your connection and try again.');
            }
          } else if (payload.type === 'BHARDE_OAUTH_ERROR') {
            const msg =
              typeof payload.message === 'string' && payload.message.trim().length > 0
                ? payload.message
                : 'Google sign-in failed. Please try again.';
            finishPopupFlow(msg);
          }
        };

        const pollTimer = setInterval(() => {
          if (popup.closed) {
            finishPopupFlow();
          }
        }, 500);

        popupCleanupRef.current = cleanup;
        window.addEventListener('message', onMessage);
        return;
      }

      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
        },
      });

      if (error) {
        clearPendingGoogleSignIn(attemptId);
        setSubmitError(friendlyAuthError(error));
        setIsGoogleSigningIn(false);
        googleSigningInRef.current = false;
      }
    } catch {
      clearPendingGoogleSignIn(activeAttemptIdRef.current ?? undefined);
      setSubmitError('Network error. Please check your connection and try again.');
      setIsGoogleSigningIn(false);
      googleSigningInRef.current = false;
    }
  };

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-[var(--bg-page)] px-4 py-12">
      <div className="w-full max-w-sm">
        {/* Brand */}
        <div className="mb-10 text-center">
          <span className="font-[var(--font-heading)] text-4xl font-extrabold tracking-tight text-[var(--text-primary)]">
            BHARDE.
          </span>
          <p className="mt-2 text-sm text-[var(--text-secondary)]">
            Shared rides, simplified.
          </p>
        </div>

        <div className="editorial-card p-6 sm:p-8">
          <div className="space-y-5">
            <div>
              <h1 className="font-[var(--font-heading)] text-xl font-bold text-[var(--text-primary)]">
                Sign in
              </h1>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Continue with your Google account.
              </p>
            </div>

            <button
              type="button"
              onClick={() => void handleGoogleSignIn()}
              disabled={isGoogleSigningIn}
              className="inline-flex min-h-12 w-full items-center justify-center gap-2.5 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-3 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              {isGoogleSigningIn ? (
                <>
                  <LoadingSpinner />
                  <span>Redirecting to Google…</span>
                </>
              ) : (
                <>
                  <GoogleLogo />
                  <span>Continue with Google</span>
                </>
              )}
            </button>

            {submitError && (
              <p
                role="alert"
                className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-to-give)]"
              >
                {submitError}
              </p>
            )}

          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Maps raw Supabase/GoTrue error codes and messages to user-friendly copy.
 * Never exposes technical internal details or credentials.
 */
function friendlyAuthError(error: {
  message?: string | null;
  code?: string | null;
}): string {
  const code = (error.code ?? '').toLowerCase();
  const lower = (error.message ?? '').toLowerCase();

  if (
    lower.includes('requires a configured supabase backend') ||
    lower.includes('provider is not enabled') ||
    lower.includes('unsupported provider') ||
    code === 'provider_disabled' ||
    (lower.includes('google') && lower.includes('disabled'))
  ) {
    return 'Google sign-in is not enabled on the Supabase project yet. Enable the Google provider (Client ID and Client Secret) in Supabase Authentication settings.';
  }
  if (lower.includes('access_denied') || lower.includes('cancelled') || lower.includes('canceled')) {
    return 'Google sign-in was cancelled.';
  }
  if (
    code === 'over_request_rate_limit' ||
    lower.includes('rate limit') ||
    lower.includes('too many')
  ) {
    return 'Too many attempts. Please wait a moment before trying again.';
  }
  if (lower.includes('network') || lower.includes('fetch') || lower.includes('failed to fetch')) {
    return 'Network error. Please check your connection and try again.';
  }
  if (
    code === 'signup_disabled' ||
    (lower.includes('signup') && lower.includes('disabled'))
  ) {
    return 'Sign-up is currently disabled. Please contact support.';
  }
  // Generic fallback — intentionally vague for security
  return 'Something went wrong. Please try again.';
}
