/**
 * BHARDE — OAuth Return Handler Hook
 *
 * Handles the browser return from Google OAuth primary sign-in
 * (triggered by supabase.auth.signInWithOAuth) and optional secondary account
 * linking (triggered by supabase.auth.linkIdentity) at the top-level App shell.
 *
 * Design & Security Guarantees:
 * - Waits until AuthContext finishes session restoration (isAuthLoading === false)
 *   so it never races Supabase's detectSessionInUrl callback processing.
 * - Uses sessionStorage (marker/userId + timestamp only, never tokens) across
 *   OAuth redirects.
 * - Strips only OAuth-specific parameters from query string and hash,
 *   preserving unrelated query parameters and unrelated URL hashes.
 * - Verifies that the restored user ID matches the pre-redirect user ID on
 *   linking flows and confirms the Google identity via getUserIdentities().
 * - Never logs tokens and never uses wildcard ('*') postMessage targets.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { supabase } from '../lib/supabase';

export const NATIVE_OAUTH_CALLBACK_URL = 'com.bharde.app://auth/callback';
export const OAUTH_LINK_UPDATED_EVENT = 'bharde:oauth-link-updated';
const OAUTH_ATTEMPT_STARTED_EVENT = 'bharde:oauth-attempt-started';

const PENDING_LINK_STORAGE_KEY = 'bharde_pending_google_link';
const PENDING_SIGNIN_STORAGE_KEY = 'bharde_pending_google_signin';
const PENDING_LINK_TTL_MS = 15 * 60 * 1000; // 15 minutes

export function isNativeAndroidPlatform(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

const OAUTH_SEARCH_KEYS = [
  'error',
  'error_description',
  'error_code',
  'code',
  'state',
  'flow_id',
  'provider',
  'sb_flow_id',
];

const OAUTH_HASH_KEYS = [
  'access_token',
  'refresh_token',
  'expires_in',
  'expires_at',
  'token_type',
  'provider_token',
  'provider_refresh_token',
  'type',
  'error',
  'error_description',
  'error_code',
];

export interface PendingGoogleLink {
  readonly expectedUserId: string;
  readonly startedAt: number;
}

export interface PendingGoogleSignIn {
  readonly startedAt: number;
}

export interface OAuthReturnNotice {
  readonly type: 'success' | 'error';
  readonly message: string;
}

export interface UseOAuthReturnOptions {
  /** True while AuthContext is restoring the session (prevents racing detectSessionInUrl). */
  readonly isAuthLoading: boolean;
  /** Authenticated user ID after session restoration, or null if signed out. */
  readonly currentUserId: string | null;
}

export interface UseOAuthReturnResult {
  readonly notice: OAuthReturnNotice | null;
  readonly dismissNotice: () => void;
}

/** Persists a marker before signInWithOAuth({ provider: 'google' }). */
export function markPendingGoogleSignIn(): void {
  const serialized = JSON.stringify({
    startedAt: Date.now(),
  } satisfies PendingGoogleSignIn);
  try {
    window.sessionStorage.setItem(PENDING_SIGNIN_STORAGE_KEY, serialized);
  } catch {
    // Ignore storage errors (e.g. private browsing restrictions)
  }
  if (isNativeAndroidPlatform()) {
    try {
      window.localStorage.setItem(PENDING_SIGNIN_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage errors
    }
  }
  try {
    window.dispatchEvent(new Event(OAUTH_ATTEMPT_STARTED_EVENT));
  } catch {
    // Ignore event dispatch errors
  }
}

/** Clears any pending Google sign-in marker from storage. */
export function clearPendingGoogleSignIn(): void {
  try {
    window.sessionStorage.removeItem(PENDING_SIGNIN_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
  try {
    window.localStorage.removeItem(PENDING_SIGNIN_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/** Reads and validates a pending Google sign-in marker without removing it. */
function readPendingGoogleSignIn(): PendingGoogleSignIn | null {
  try {
    const raw =
      window.sessionStorage.getItem(PENDING_SIGNIN_STORAGE_KEY) ??
      (isNativeAndroidPlatform()
        ? window.localStorage.getItem(PENDING_SIGNIN_STORAGE_KEY)
        : null);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingGoogleSignIn>;
    if (typeof parsed.startedAt !== 'number') {
      return null;
    }
    if (Date.now() - parsed.startedAt > PENDING_LINK_TTL_MS) {
      return null;
    }
    return {
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

/** Persists the pre-redirect user ID before linkIdentity(). */
export function markPendingGoogleLink(userId: string): void {
  const serialized = JSON.stringify({
    expectedUserId: userId,
    startedAt: Date.now(),
  } satisfies PendingGoogleLink);
  try {
    window.sessionStorage.setItem(PENDING_LINK_STORAGE_KEY, serialized);
  } catch {
    // Ignore storage errors (e.g. private browsing restrictions)
  }
  if (isNativeAndroidPlatform()) {
    try {
      window.localStorage.setItem(PENDING_LINK_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage errors
    }
  }
  try {
    window.dispatchEvent(new Event(OAUTH_ATTEMPT_STARTED_EVENT));
  } catch {
    // Ignore event dispatch errors
  }
}

/** Clears any pending Google link marker from storage. */
export function clearPendingGoogleLink(): void {
  try {
    window.sessionStorage.removeItem(PENDING_LINK_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
  try {
    window.localStorage.removeItem(PENDING_LINK_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/** Reads and validates a pending Google link marker without removing it. */
function readPendingGoogleLink(): PendingGoogleLink | null {
  try {
    const raw =
      window.sessionStorage.getItem(PENDING_LINK_STORAGE_KEY) ??
      (isNativeAndroidPlatform()
        ? window.localStorage.getItem(PENDING_LINK_STORAGE_KEY)
        : null);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingGoogleLink>;
    if (
      typeof parsed.expectedUserId !== 'string' ||
      parsed.expectedUserId.length === 0 ||
      typeof parsed.startedAt !== 'number'
    ) {
      return null;
    }
    if (Date.now() - parsed.startedAt > PENDING_LINK_TTL_MS) {
      return null;
    }
    return {
      expectedUserId: parsed.expectedUserId,
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

interface ParsedOAuthUrlParams {
  readonly code: string | null;
  readonly error: string | null;
  readonly errorDescription: string | null;
  readonly errorCode: string | null;
  readonly hasOAuthParams: boolean;
}

/** Extracts OAuth parameters from query string and URL hash (implicit or PKCE). */
function parseOAuthUrlParams(
  search: string = window.location.search,
  hash: string = window.location.hash,
): ParsedOAuthUrlParams {
  const searchParams = new URLSearchParams(search);
  const rawHash = hash.startsWith('#') ? hash.slice(1) : hash;
  const hashParams = rawHash.includes('=') ? new URLSearchParams(rawHash) : null;

  const code = searchParams.get('code');
  const error = searchParams.get('error') ?? hashParams?.get('error') ?? null;
  const errorDescription =
    searchParams.get('error_description') ?? hashParams?.get('error_description') ?? null;
  const errorCode = searchParams.get('error_code') ?? hashParams?.get('error_code') ?? null;

  const hasSearchOAuth = OAUTH_SEARCH_KEYS.some((k) => searchParams.has(k));
  const hasHashOAuth = hashParams
    ? OAUTH_HASH_KEYS.some((k) => hashParams.has(k))
    : false;

  return {
    code,
    error,
    errorDescription,
    errorCode,
    hasOAuthParams: hasSearchOAuth || hasHashOAuth,
  };
}

function isNativeOAuthCallbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'com.bharde.app:' &&
      parsed.hostname.toLowerCase() === 'auth' &&
      parsed.pathname.replace(/\/+$/, '') === '/callback'
    );
  } catch {
    return false;
  }
}

/**
 * Strips only OAuth-related parameters from search and hash, preserving
 * unrelated query parameters and unrelated URL hashes.
 */
function stripOAuthParamsFromUrl(): void {
  const searchParams = new URLSearchParams(window.location.search);
  let searchChanged = false;
  for (const key of OAUTH_SEARCH_KEYS) {
    if (searchParams.has(key)) {
      searchParams.delete(key);
      searchChanged = true;
    }
  }

  let nextHash = window.location.hash;
  let hashChanged = false;
  const rawHash = nextHash.startsWith('#') ? nextHash.slice(1) : nextHash;
  if (rawHash.includes('=')) {
    const hashParams = new URLSearchParams(rawHash);
    for (const key of OAUTH_HASH_KEYS) {
      if (hashParams.has(key)) {
        hashParams.delete(key);
        hashChanged = true;
      }
    }
    if (hashChanged) {
      const remainingHash = hashParams.toString();
      nextHash = remainingHash ? `#${remainingHash}` : '';
    }
  }

  if (!searchChanged && !hashChanged) return;

  const remainingSearch = searchParams.toString();
  const nextUrl =
    window.location.pathname +
    (remainingSearch ? `?${remainingSearch}` : '') +
    nextHash;
  window.history.replaceState(window.history.state, '', nextUrl);
}

function mapOAuthLinkErrorMessage(
  error: string | null,
  errorDescription: string | null,
  errorCode: string | null,
): string {
  const combined = `${error ?? ''} ${errorDescription ?? ''} ${errorCode ?? ''}`.toLowerCase();
  if (error === 'access_denied') {
    return 'Google account linking was cancelled.';
  }
  if (combined.includes('identity_already_exists')) {
    return (
      'This Google account is already linked to a different BHARDE account. ' +
      'No accounts were merged.'
    );
  }
  return 'Could not link Google account. Please try again.';
}

function mapOAuthSignInErrorMessage(
  error: string | null,
  errorDescription: string | null,
  errorCode: string | null,
): string {
  const combined = `${error ?? ''} ${errorDescription ?? ''} ${errorCode ?? ''}`.toLowerCase();
  if (error === 'access_denied' || combined.includes('access_denied')) {
    return 'Google sign-in was cancelled.';
  }
  if (
    combined.includes('provider is not enabled') ||
    combined.includes('unsupported provider') ||
    combined.includes('validation_failed')
  ) {
    return 'Google sign-in is not enabled on the Supabase project yet.';
  }
  if (combined.includes('only permitted via phone') || combined.includes('hook')) {
    return 'New Google sign-ups are blocked by a Supabase Auth hook (hook_before_user_created). Update or disable that hook in Supabase Authentication settings.';
  }
  if (combined.includes('signup') && combined.includes('disabled')) {
    return 'Sign-up is currently disabled. Please contact support.';
  }
  return 'Google sign-in failed. Please try again.';
}

/**
 * Top-level OAuth return handler.
 * Waits for AuthContext session restoration before inspecting OAuth return state.
 */
export function useOAuthReturn({
  isAuthLoading,
  currentUserId,
}: UseOAuthReturnOptions): UseOAuthReturnResult {
  const [notice, setNotice] = useState<OAuthReturnNotice | null>(null);
  const processedRef = useRef(false);
  const isMountedRef = useRef(true);
  const isAuthLoadingRef = useRef(isAuthLoading);
  const currentUserIdRef = useRef(currentUserId);
  const handledCodesRef = useRef<Set<string>>(new Set());
  const handledErrorUrlsRef = useRef<Set<string>>(new Set());
  const inFlightCallbackUrlsRef = useRef<Set<string>>(new Set());
  const queuedNativeUrlRef = useRef<string | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    isAuthLoadingRef.current = isAuthLoading;
    currentUserIdRef.current = currentUserId;
  }, [isAuthLoading, currentUserId]);

  const dismissNotice = useCallback(() => {
    setNotice(null);
  }, []);

  const processNativeCallbackUrl = useCallback(async (rawUrl: string) => {
    if (!isNativeOAuthCallbackUrl(rawUrl)) {
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return;
    }

    const urlParams = parseOAuthUrlParams(parsed.search, parsed.hash);
    if (inFlightCallbackUrlsRef.current.has(rawUrl)) {
      return;
    }
    if (urlParams.code) {
      if (handledCodesRef.current.has(urlParams.code)) {
        return;
      }
      handledCodesRef.current.add(urlParams.code);
    } else {
      if (handledErrorUrlsRef.current.has(rawUrl)) {
        return;
      }
      handledErrorUrlsRef.current.add(rawUrl);
    }

    inFlightCallbackUrlsRef.current.add(rawUrl);

    const pendingLink = readPendingGoogleLink();
    const pendingSignIn = readPendingGoogleSignIn();
    clearPendingGoogleLink();
    clearPendingGoogleSignIn();

    const activeUserId = currentUserIdRef.current;
    const isSignInFlow = !pendingLink && (Boolean(pendingSignIn) || !activeUserId);
    const hasOAuthError = Boolean(
      urlParams.error || urlParams.errorDescription || urlParams.errorCode,
    );

    try {
      if (hasOAuthError) {
        const message = isSignInFlow
          ? mapOAuthSignInErrorMessage(
              urlParams.error,
              urlParams.errorDescription,
              urlParams.errorCode,
            )
          : mapOAuthLinkErrorMessage(
              urlParams.error,
              urlParams.errorDescription,
              urlParams.errorCode,
            );
        if (isMountedRef.current) {
          setNotice({ type: 'error', message });
        }
        return;
      }

      if (!urlParams.code) {
        if (isMountedRef.current && (pendingSignIn || pendingLink)) {
          setNotice({
            type: 'error',
            message: isSignInFlow
              ? 'Could not complete Google sign-in. Please try again.'
              : 'Could not verify linked Google account. Please check your Profile tab.',
          });
        }
        return;
      }

      const { data, error: exchangeError } = await supabase.auth.exchangeCodeForSession(
        urlParams.code,
      );

      if (exchangeError) {
        const message = isSignInFlow
          ? mapOAuthSignInErrorMessage(
              exchangeError.code ?? null,
              exchangeError.message ?? null,
              exchangeError.code ?? null,
            )
          : mapOAuthLinkErrorMessage(
              exchangeError.code ?? null,
              exchangeError.message ?? null,
              exchangeError.code ?? null,
            );
        if (isMountedRef.current) {
          setNotice({ type: 'error', message });
        }
        return;
      }

      if (isSignInFlow) {
        if (!data?.session) {
          if (isMountedRef.current) {
            setNotice({
              type: 'error',
              message: 'Could not complete Google sign-in. Please try again.',
            });
          }
          return;
        }
        if (isMountedRef.current) {
          setNotice(null);
        }
        return;
      }

      const returnedUserId =
        data?.user?.id ?? data?.session?.user?.id ?? currentUserIdRef.current;
      if (!returnedUserId) {
        if (isMountedRef.current) {
          setNotice({
            type: 'error',
            message:
              'Your session expired during Google account linking. Please sign in again.',
          });
        }
        return;
      }

      if (pendingLink && pendingLink.expectedUserId !== returnedUserId) {
        if (isMountedRef.current) {
          setNotice({
            type: 'error',
            message:
              'Identity verification failed: the returned session does not match your account. ' +
              'No accounts were merged.',
          });
        }
        return;
      }

      const { data: identitiesData, error: identitiesError } =
        await supabase.auth.getUserIdentities();

      if (identitiesError) {
        if (isMountedRef.current) {
          setNotice({
            type: 'error',
            message: 'Could not verify linked Google account. Please check your Profile tab.',
          });
        }
        return;
      }

      const hasGoogle = (identitiesData?.identities ?? []).some(
        (id) => id.provider === 'google',
      );
      if (!hasGoogle) {
        if (isMountedRef.current) {
          setNotice({
            type: 'error',
            message: 'Google account was not linked. Please try again from your Profile.',
          });
        }
        return;
      }

      try {
        window.dispatchEvent(new CustomEvent(OAUTH_LINK_UPDATED_EVENT));
      } catch {
        // Ignore event dispatch errors
      }
      if (isMountedRef.current) {
        setNotice({
          type: 'success',
          message: 'Google account linked successfully.',
        });
      }
    } catch {
      if (isMountedRef.current) {
        setNotice({
          type: 'error',
          message: isSignInFlow
            ? 'Google sign-in failed. Please try again.'
            : 'Could not link Google account. Please try again.',
        });
      }
    } finally {
      inFlightCallbackUrlsRef.current.delete(rawUrl);
      try {
        await Browser.close();
      } catch {
        // Ignore if browser tab is already closed
      }
    }
  }, []);

  useEffect(() => {
    if (!isNativeAndroidPlatform()) {
      return;
    }

    let cancelled = false;
    let urlListenerHandle: PluginListenerHandle | null = null;

    const handleAttemptStarted = () => {
      handledErrorUrlsRef.current.clear();
    };
    window.addEventListener(OAUTH_ATTEMPT_STARTED_EVENT, handleAttemptStarted);

    const dispatchNativeUrl = (url: string) => {
      if (cancelled || !isNativeOAuthCallbackUrl(url)) {
        return;
      }
      if (isAuthLoadingRef.current) {
        queuedNativeUrlRef.current = url;
        return;
      }
      void processNativeCallbackUrl(url);
    };

    void App.addListener('appUrlOpen', (event) => {
      dispatchNativeUrl(event.url);
    })
      .then((handle) => {
        if (cancelled) {
          void handle.remove();
          return;
        }
        urlListenerHandle = handle;
      })
      .catch(() => {
        // Ignore listener registration errors
      });

    void App.getLaunchUrl()
      .then((launch) => {
        if (launch?.url) {
          dispatchNativeUrl(launch.url);
        }
      })
      .catch(() => {
        // Ignore launch URL read errors
      });

    return () => {
      cancelled = true;
      window.removeEventListener(OAUTH_ATTEMPT_STARTED_EVENT, handleAttemptStarted);
      if (urlListenerHandle) {
        void urlListenerHandle.remove();
        urlListenerHandle = null;
      }
    };
  }, [processNativeCallbackUrl]);

  useEffect(() => {
    if (!isNativeAndroidPlatform() || isAuthLoading) {
      return;
    }
    const queuedUrl = queuedNativeUrlRef.current;
    if (!queuedUrl) {
      return;
    }
    queuedNativeUrlRef.current = null;
    void processNativeCallbackUrl(queuedUrl);
  }, [isAuthLoading, processNativeCallbackUrl]);

  useEffect(() => {
    // Web OAuth return handling only; native Android callbacks arrive via appUrlOpen / getLaunchUrl.
    if (isNativeAndroidPlatform()) {
      return;
    }
    // Wait until Supabase detectSessionInUrl + AuthContext getSession() finish
    if (isAuthLoading || processedRef.current) {
      return;
    }

    const pendingLink = readPendingGoogleLink();
    const pendingSignIn = readPendingGoogleSignIn();
    const urlOAuth = parseOAuthUrlParams();
    const hasOAuthError = Boolean(
      urlOAuth.error || urlOAuth.errorDescription || urlOAuth.errorCode,
    );
    const hasOpener = (() => {
      try {
        return Boolean(window.opener && window.opener !== window);
      } catch {
        return false;
      }
    })();
    const isPopupSignIn =
      hasOpener &&
      !pendingLink &&
      window.name !== 'bharde_google_link' &&
      (urlOAuth.hasOAuthParams || window.name === 'bharde_google_oauth');
    const isPopupLink =
      hasOpener &&
      (window.name === 'bharde_google_link' || Boolean(pendingLink));

    // Nothing to process if neither a pending OAuth flow nor OAuth params/errors exist
    if (
      !pendingLink &&
      !pendingSignIn &&
      !hasOAuthError &&
      !urlOAuth.hasOAuthParams &&
      !isPopupSignIn &&
      !isPopupLink
    ) {
      return;
    }

    processedRef.current = true;
    clearPendingGoogleLink();
    clearPendingGoogleSignIn();
    if (urlOAuth.hasOAuthParams) {
      stripOAuthParamsFromUrl();
    }

    // Determine whether this return belongs to primary sign-in or secondary account linking
    const isSignInFlow =
      !isPopupLink &&
      (Boolean(pendingSignIn) || isPopupSignIn || (!pendingLink && !currentUserId));

    let cancelled = false;

    async function resolveReturn() {
      // Microtask yield avoids synchronous setState inside effect body
      await Promise.resolve();
      if (cancelled) return;

      const notifyOpener = (payload: Record<string, unknown>) => {
        try {
          if (window.opener && window.opener !== window) {
            const currentOrigin = window.location.origin;
            const currentUrl = parseHttpOrigin(currentOrigin);
            const targetOrigins =
              currentUrl && !isLocalHostname(currentUrl.hostname)
                ? Array.from(new Set([currentOrigin, ...KNOWN_DEPLOYED_OAUTH_ORIGINS]))
                : [currentOrigin];
            for (const targetOrigin of targetOrigins) {
              window.opener.postMessage(payload, targetOrigin);
            }
            window.close();
            return true;
          }
        } catch {
          // Cross-origin opener or blocked close; fall back to normal UI rendering
        }
        return false;
      };

      if (hasOAuthError) {
        const message = isSignInFlow
          ? mapOAuthSignInErrorMessage(
              urlOAuth.error,
              urlOAuth.errorDescription,
              urlOAuth.errorCode,
            )
          : mapOAuthLinkErrorMessage(
              urlOAuth.error,
              urlOAuth.errorDescription,
              urlOAuth.errorCode,
            );
        if (isSignInFlow && notifyOpener({ type: 'BHARDE_OAUTH_ERROR', message })) {
          return;
        }
        if (!isSignInFlow && isPopupLink && notifyOpener({ type: 'BHARDE_OAUTH_LINK_ERROR', message })) {
          return;
        }
        setNotice({
          type: 'error',
          message,
        });
        return;
      }

      if (isSignInFlow) {
        if (!currentUserId) {
          if (pendingSignIn) {
            const message = 'Could not complete Google sign-in. Please try again.';
            if (notifyOpener({ type: 'BHARDE_OAUTH_ERROR', message })) {
              return;
            }
            setNotice({
              type: 'error',
              message,
            });
          }
          return;
        }
        // Sign-in succeeded; if running inside an OAuth popup, sync session back to opener
        if (window.opener && window.opener !== window && typeof supabase.auth.getSession === 'function') {
          try {
            const { data } = await supabase.auth.getSession();
            const activeSession = data?.session;
            if (activeSession?.access_token && activeSession?.refresh_token) {
              notifyOpener({
                type: 'BHARDE_OAUTH_SESSION',
                access_token: activeSession.access_token,
                refresh_token: activeSession.refresh_token,
              });
            }
          } catch {
            // Leave popup signed in as fallback
          }
        }
        return;
      }

      if (!currentUserId) {
        const message =
          'Your session expired during Google account linking. Please sign in again.';
        if (isPopupLink && notifyOpener({ type: 'BHARDE_OAUTH_LINK_ERROR', message })) {
          return;
        }
        setNotice({
          type: 'error',
          message,
        });
        return;
      }

      if (pendingLink && pendingLink.expectedUserId !== currentUserId) {
        const message =
          'Identity verification failed: the returned session does not match your account. ' +
          'No accounts were merged.';
        if (isPopupLink && notifyOpener({ type: 'BHARDE_OAUTH_LINK_ERROR', message })) {
          return;
        }
        setNotice({
          type: 'error',
          message,
        });
        return;
      }

      try {
        const { data, error } = await supabase.auth.getUserIdentities();
        if (cancelled) return;

        if (error) {
          const message =
            'Could not verify linked Google account. Please check your Profile tab.';
          if (isPopupLink && notifyOpener({ type: 'BHARDE_OAUTH_LINK_ERROR', message })) {
            return;
          }
          setNotice({
            type: 'error',
            message,
          });
          return;
        }

        const hasGoogle = (data?.identities ?? []).some((id) => id.provider === 'google');
        if (!hasGoogle) {
          const message =
            'Google account was not linked. Please try again from your Profile.';
          if (isPopupLink && notifyOpener({ type: 'BHARDE_OAUTH_LINK_ERROR', message })) {
            return;
          }
          setNotice({
            type: 'error',
            message,
          });
          return;
        }

        if (isPopupLink && notifyOpener({ type: 'BHARDE_OAUTH_LINKED' })) {
          return;
        }

        setNotice({
          type: 'success',
          message: 'Google account linked successfully.',
        });
      } catch {
        if (cancelled) return;
        const message =
          'Could not verify linked Google account. Please check your Profile tab.';
        if (isPopupLink && notifyOpener({ type: 'BHARDE_OAUTH_LINK_ERROR', message })) {
          return;
        }
        setNotice({
          type: 'error',
          message,
        });
      }
    }

    void resolveReturn();

    return () => {
      cancelled = true;
    };
  }, [isAuthLoading, currentUserId]);

  return { notice, dismissNotice };
}

export const SUPABASE_OAUTH_CALLBACK_URL =
  'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/callback';

export const KNOWN_DEPLOYED_OAUTH_ORIGINS = [
  'https://bharde.ai.studio',
  'https://ais-dev-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app',
  'https://ais-pre-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app',
] as const;

export function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '0.0.0.0' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function parseHttpOrigin(rawUrl: string | undefined): URL | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed || trimmed === 'null') {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Builds the redirectTo URL for OAuth signInWithOAuth and linkIdentity.
 *
 * Safeguards:
 * - On native Capacitor Android, returns the exact custom deep-link callback URI
 *   (`com.bharde.app://auth/callback`) so Chrome Custom Tabs returns to the app.
 * - On web, reads import.meta.env.VITE_PUBLIC_APP_URL and validates it as a clean HTTP(S) origin.
 * - Rejects malformed non-empty VITE_PUBLIC_APP_URL overrides instead of silently falling back.
 * - Rejects a localhost VITE_PUBLIC_APP_URL override whenever the app is running
 *   on a non-localhost origin so production/preview logins never bounce to localhost.
 * - When running on a deployed host without VITE_PUBLIC_APP_URL set, defaults to https://bharde.ai.studio.
 * - Preserves localhost only when intentionally running on localhost for local development.
 */
export function buildOAuthRedirectUrl(): string {
  if (isNativeAndroidPlatform()) {
    return NATIVE_OAUTH_CALLBACK_URL;
  }

  const locationOrigin = parseHttpOrigin(window.location.origin);
  const rawConfiguredUrl = import.meta.env.VITE_PUBLIC_APP_URL?.trim();

  if (rawConfiguredUrl) {
    const configuredOrigin = parseHttpOrigin(rawConfiguredUrl);
    if (!configuredOrigin) {
      throw new Error(
        'Invalid VITE_PUBLIC_APP_URL configuration for Google sign-in redirect.',
      );
    }
    const runningOnDeployedHost =
      locationOrigin !== null && !isLocalHostname(locationOrigin.hostname);
    if (!runningOnDeployedHost || !isLocalHostname(configuredOrigin.hostname)) {
      return configuredOrigin.origin;
    }
  }

  const runningOnDeployedHost =
    locationOrigin !== null && !isLocalHostname(locationOrigin.hostname);

  if (runningOnDeployedHost) {
    return 'https://bharde.ai.studio';
  }

  if (locationOrigin) {
    return locationOrigin.origin;
  }

  throw new Error(
    'Unable to determine a valid application origin for Google sign-in redirect.',
  );
}
