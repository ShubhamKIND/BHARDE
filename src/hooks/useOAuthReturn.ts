/**
 * BHARDE Phase 5.4 — OAuth Return Handler Hook
 *
 * Handles the browser return from a Google OAuth identity-linking flow
 * (triggered by supabase.auth.linkIdentity) at the top-level App shell so
 * it works regardless of which tab (Home, Profile, etc.) is active after
 * a full-page redirect.
 *
 * Design & Security Guarantees:
 * - Waits until AuthContext finishes session restoration (isAuthLoading === false)
 *   so it never races Supabase's detectSessionInUrl callback processing.
 * - Uses sessionStorage (userId + timestamp only, never tokens) to persist the
 *   pre-redirect phone user ID across the full-page OAuth redirect.
 * - Does NOT require `provider=google` in the redirect URL (Supabase GoTrue
 *   returns `?code=...`, `#access_token=...`, or `?error=...` / `#error=...`).
 * - Strips only OAuth-specific parameters from query string and hash,
 *   preserving unrelated query parameters and unrelated URL hashes.
 * - Verifies that the restored user ID matches the pre-redirect user ID and
 *   confirms the Google identity via getUserIdentities().
 * - Never calls signInWithOAuth(), never merges accounts, and never logs tokens.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';

const PENDING_LINK_STORAGE_KEY = 'bharde_pending_google_link';
const PENDING_LINK_TTL_MS = 15 * 60 * 1000; // 15 minutes

const OAUTH_SEARCH_KEYS = [
  'error',
  'error_description',
  'error_code',
  'code',
  'state',
  'flow_id',
  'provider',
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

/** Persists the pre-redirect phone user ID in sessionStorage before linkIdentity(). */
export function markPendingGoogleLink(userId: string): void {
  try {
    const payload: PendingGoogleLink = {
      expectedUserId: userId,
      startedAt: Date.now(),
    };
    window.sessionStorage.setItem(PENDING_LINK_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage errors (e.g. private browsing restrictions)
  }
}

/** Clears any pending Google link marker from sessionStorage. */
export function clearPendingGoogleLink(): void {
  try {
    window.sessionStorage.removeItem(PENDING_LINK_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/** Reads and validates a pending Google link marker without removing it. */
function readPendingGoogleLink(): PendingGoogleLink | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_LINK_STORAGE_KEY);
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
  readonly error: string | null;
  readonly errorDescription: string | null;
  readonly errorCode: string | null;
  readonly hasOAuthParams: boolean;
}

/** Extracts OAuth parameters from both query string and URL hash (implicit or PKCE). */
function parseOAuthUrlParams(): ParsedOAuthUrlParams {
  const searchParams = new URLSearchParams(window.location.search);
  const rawHash = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  const hashParams = rawHash.includes('=') ? new URLSearchParams(rawHash) : null;

  const error = searchParams.get('error') ?? hashParams?.get('error') ?? null;
  const errorDescription =
    searchParams.get('error_description') ?? hashParams?.get('error_description') ?? null;
  const errorCode = searchParams.get('error_code') ?? hashParams?.get('error_code') ?? null;

  const hasSearchOAuth = OAUTH_SEARCH_KEYS.some((k) => searchParams.has(k));
  const hasHashOAuth = hashParams
    ? OAUTH_HASH_KEYS.some((k) => hashParams.has(k))
    : false;

  return {
    error,
    errorDescription,
    errorCode,
    hasOAuthParams: hasSearchOAuth || hasHashOAuth,
  };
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

function mapOAuthErrorMessage(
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

  const dismissNotice = useCallback(() => {
    setNotice(null);
  }, []);

  useEffect(() => {
    // Wait until Supabase detectSessionInUrl + AuthContext getSession() finish
    if (isAuthLoading || processedRef.current) {
      return;
    }

    const pending = readPendingGoogleLink();
    const urlOAuth = parseOAuthUrlParams();
    const hasOAuthError = Boolean(
      urlOAuth.error || urlOAuth.errorDescription || urlOAuth.errorCode,
    );

    // Nothing to process if neither a pending link nor an OAuth error is present
    if (!pending && !hasOAuthError) {
      return;
    }

    processedRef.current = true;
    clearPendingGoogleLink();
    if (urlOAuth.hasOAuthParams) {
      stripOAuthParamsFromUrl();
    }

    let cancelled = false;

    async function resolveReturn() {
      // Microtask yield avoids synchronous setState inside effect body
      await Promise.resolve();
      if (cancelled) return;

      if (hasOAuthError) {
        setNotice({
          type: 'error',
          message: mapOAuthErrorMessage(
            urlOAuth.error,
            urlOAuth.errorDescription,
            urlOAuth.errorCode,
          ),
        });
        return;
      }

      if (!currentUserId) {
        setNotice({
          type: 'error',
          message:
            'Your session expired during Google account linking. Please sign in again.',
        });
        return;
      }

      if (pending && pending.expectedUserId !== currentUserId) {
        setNotice({
          type: 'error',
          message:
            'Identity verification failed: the returned session does not match your account. ' +
            'No accounts were merged.',
        });
        return;
      }

      try {
        const { data, error } = await supabase.auth.getUserIdentities();
        if (cancelled) return;

        if (error) {
          setNotice({
            type: 'error',
            message: 'Could not verify linked Google account. Please check your Profile tab.',
          });
          return;
        }

        const hasGoogle = (data?.identities ?? []).some((id) => id.provider === 'google');
        if (!hasGoogle) {
          setNotice({
            type: 'error',
            message: 'Google account was not linked. Please try again from your Profile.',
          });
          return;
        }

        setNotice({
          type: 'success',
          message: 'Google account linked successfully.',
        });
      } catch {
        if (cancelled) return;
        setNotice({
          type: 'error',
          message: 'Could not verify linked Google account. Please check your Profile tab.',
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

/**
 * Builds the redirectTo URL for linkIdentity.
 */
export function buildOAuthRedirectUrl(): string {
  return window.location.origin;
}
