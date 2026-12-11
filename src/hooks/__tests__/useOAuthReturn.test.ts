/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.4 — useOAuthReturn Hook Tests
 *
 * Verifies:
 * - No-op when neither pending Google link nor OAuth error params exist.
 * - Waits until isAuthLoading is false before inspecting URL or sessionStorage
 *   (prevents racing Supabase's detectSessionInUrl processing).
 * - Works with actual Supabase callback URL formats (without provider=google):
 *   - Clean URL after GoTrue cleared #access_token / ?code
 *   - PKCE ?code=...&flow_id=...
 *   - Implicit #access_token=...
 *   - Error in query string (?error=access_denied) or hash (#error=access_denied)
 * - Verifies original phone user ID from sessionStorage against restored user ID.
 * - Rejects user ID mismatch without merging accounts.
 * - Handles session expiry (currentUserId === null) cleanly.
 * - Verifies Google identity via getUserIdentities() on successful return.
 * - Strips only OAuth-related params, preserving unrelated query params and hash.
 * - Processes return once per redirect and allows dismissing the notice.
 *
 * NOTE: Uses mocked Supabase Auth and stubbed browser location/history.
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOAuthRedirectUrl,
  clearPendingGoogleLink,
  clearPendingGoogleLinkIfIdle,
  clearPendingGoogleSignIn,
  clearPendingGoogleSignInIfIdle,
  KNOWN_DEPLOYED_OAUTH_ORIGINS,
  markPendingGoogleLink,
  markPendingGoogleSignIn,
  NATIVE_OAUTH_CALLBACK_URL,
  OAUTH_LINK_UPDATED_EVENT,
  PRODUCTION_OAUTH_ORIGIN,
  useOAuthReturn,
} from '../useOAuthReturn';

const mockGetUserIdentities = vi.fn();
const mockGetSession = vi.fn();
const mockExchangeCodeForSession = vi.fn();
const mockSignOut = vi.fn();
const mockIsNativePlatform = vi.fn(() => false);
const mockGetPlatform = vi.fn(() => 'web');
const mockAppGetLaunchUrl = vi.fn();
const mockBrowserClose = vi.fn();
const mockRemoveListener = vi.fn().mockResolvedValue(undefined);
let registeredAppUrlOpenListener: ((event: { url: string }) => void) | null = null;
const mockAppAddListener = vi.fn(
  async (_eventName: string, listener: (event: { url: string }) => void) => {
    registeredAppUrlOpenListener = listener;
    return { remove: mockRemoveListener };
  },
);

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mockIsNativePlatform(),
    getPlatform: () => mockGetPlatform(),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: (eventName: string, listener: (event: { url: string }) => void) =>
      mockAppAddListener(eventName, listener),
    getLaunchUrl: () => mockAppGetLaunchUrl(),
  },
}));

vi.mock('@capacitor/browser', () => ({
  Browser: {
    close: () => mockBrowserClose(),
  },
}));

vi.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getUserIdentities: (...args: unknown[]) => mockGetUserIdentities(...args),
      getSession: (...args: unknown[]) => mockGetSession(...args),
      exchangeCodeForSession: (...args: unknown[]) => mockExchangeCodeForSession(...args),
      signOut: (...args: unknown[]) => mockSignOut(...args),
    },
  },
}));

let stubbedSearch = '';
let stubbedHash = '';
const capturedReplaceStateUrls: string[] = [];

function setLocationUrl(query: string, hash = '') {
  stubbedSearch = query ? `?${query}` : '';
  stubbedHash = hash ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
}

describe('useOAuthReturn', () => {
  beforeEach(() => {
    stubbedSearch = '';
    stubbedHash = '';
    capturedReplaceStateUrls.length = 0;
    window.sessionStorage.clear();
    window.localStorage.clear();
    vi.clearAllMocks();
    mockSignOut.mockResolvedValue({ error: null });
    mockIsNativePlatform.mockReturnValue(false);
    mockGetPlatform.mockReturnValue('web');
    mockAppGetLaunchUrl.mockResolvedValue(undefined);
    mockBrowserClose.mockResolvedValue(undefined);
    registeredAppUrlOpenListener = null;

    vi.stubGlobal('location', {
      ...window.location,
      get search() {
        return stubbedSearch;
      },
      get hash() {
        return stubbedHash;
      },
      origin: 'http://localhost:5173',
      pathname: '/',
    });

    vi.spyOn(window.history, 'replaceState').mockImplementation(
      (_state: unknown, _title: string, url?: string | URL | null) => {
        if (url != null) {
          capturedReplaceStateUrls.push(String(url));
        }
      },
    );
  });

  afterEach(() => {
    cleanup();
    clearPendingGoogleLink();
    clearPendingGoogleSignIn();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('does nothing when no pending link and no OAuth error params exist', () => {
    setLocationUrl('tab=home');
    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-1' }),
    );

    expect(result.current.notice).toBeNull();
    expect(mockGetUserIdentities).not.toHaveBeenCalled();
    expect(capturedReplaceStateUrls).toHaveLength(0);
  });

  it('waits until isAuthLoading becomes false before processing OAuth return', async () => {
    markPendingGoogleLink('usr-1');
    setLocationUrl('code=pkce-code-123&flow_id=flow-1');
    mockGetUserIdentities.mockResolvedValue({
      data: { identities: [{ provider: 'phone' }, { provider: 'google' }] },
      error: null,
    });

    const { result, rerender } = renderHook(
      ({ isAuthLoading, currentUserId }: { isAuthLoading: boolean; currentUserId: string | null }) =>
        useOAuthReturn({ isAuthLoading, currentUserId }),
      { initialProps: { isAuthLoading: true, currentUserId: null as string | null } },
    );

    // While AuthContext is restoring session / running detectSessionInUrl, do NOT touch URL or storage
    expect(result.current.notice).toBeNull();
    expect(capturedReplaceStateUrls).toHaveLength(0);
    expect(mockGetUserIdentities).not.toHaveBeenCalled();

    // Once AuthContext finishes restoring the session, process the return
    rerender({ isAuthLoading: false, currentUserId: 'usr-1' });

    await waitFor(() => {
      expect(result.current.notice).toEqual({
        type: 'success',
        message: 'Google account linked successfully.',
      });
    });
    expect(mockGetUserIdentities).toHaveBeenCalledTimes(1);
    expect(capturedReplaceStateUrls).toEqual(['/']);
  });

  it('succeeds even when GoTrue already stripped #access_token / ?code during detectSessionInUrl', async () => {
    markPendingGoogleLink('usr-phone-1');
    setLocationUrl(''); // GoTrue already cleared URL hash/code before getSession() resolved
    mockGetUserIdentities.mockResolvedValue({
      data: { identities: [{ provider: 'phone' }, { provider: 'google' }] },
      error: null,
    });

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-phone-1' }),
    );

    await waitFor(() => {
      expect(result.current.notice).toEqual({
        type: 'success',
        message: 'Google account linked successfully.',
      });
    });
  });

  it('handles OAuth cancellation in query string without provider=google and preserves unrelated params/hash', async () => {
    markPendingGoogleLink('usr-1');
    setLocationUrl(
      'tab=home&error=access_denied&error_description=User+denied+access&ref=nav',
      '#section-2',
    );

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-1' }),
    );

    await waitFor(() => {
      expect(result.current.notice).toEqual({
        type: 'error',
        message: 'Google account linking was cancelled.',
      });
    });
    expect(capturedReplaceStateUrls).toEqual(['/?tab=home&ref=nav#section-2']);
  });

  it('handles OAuth cancellation in URL hash (#error=access_denied)', async () => {
    setLocationUrl('tab=home', '#error=access_denied&error_description=Denied');

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-1' }),
    );

    await waitFor(() => {
      expect(result.current.notice).toEqual({
        type: 'error',
        message: 'Google account linking was cancelled.',
      });
    });
    expect(capturedReplaceStateUrls).toEqual(['/?tab=home']);
  });

  it('handles identity_already_exists conflict without merging accounts', async () => {
    markPendingGoogleLink('usr-1');
    setLocationUrl(
      'error=server_error&error_code=identity_already_exists&error_description=Identity+is+already+linked',
    );

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-1' }),
    );

    await waitFor(() => {
      expect(result.current.notice?.type).toBe('error');
      expect(result.current.notice?.message).toContain(
        'already linked to a different BHARDE account',
      );
      expect(result.current.notice?.message).toContain('No accounts were merged');
    });
  });

  it('rejects and signs out locally when restored user ID differs from pre-redirect phone user ID in sessionStorage', async () => {
    markPendingGoogleLink('usr-original-phone');
    setLocationUrl('');

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-different-user' }),
    );

    await waitFor(() => {
      expect(result.current.notice?.type).toBe('error');
      expect(result.current.notice?.message).toContain('Identity verification failed');
      expect(result.current.notice?.message).toContain('No accounts were merged');
    });
    expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(mockGetUserIdentities).not.toHaveBeenCalled();
  });

  it('reports local cleanup failure cleanly on web linking mismatch when signOut fails', async () => {
    markPendingGoogleLink('usr-original-phone');
    setLocationUrl('');
    mockSignOut.mockResolvedValueOnce({ error: { message: 'Storage locked' } });

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-different-user' }),
    );

    await waitFor(() => {
      expect(result.current.notice?.type).toBe('error');
      expect(result.current.notice?.message).toContain('local session cleanup failed');
      expect(result.current.notice?.message).toContain('No accounts were merged');
    });
    expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('reports session expired when currentUserId is null on return', async () => {
    markPendingGoogleLink('usr-1');
    setLocationUrl('');

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
    );

    await waitFor(() => {
      expect(result.current.notice?.type).toBe('error');
      expect(result.current.notice?.message).toContain('session expired');
    });
  });

  it('reports an error if getUserIdentities does not include google after return', async () => {
    markPendingGoogleLink('usr-1');
    setLocationUrl('');
    mockGetUserIdentities.mockResolvedValue({
      data: { identities: [{ provider: 'phone' }] },
      error: null,
    });

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-1' }),
    );

    await waitFor(() => {
      expect(result.current.notice).toEqual({
        type: 'error',
        message: 'Google account was not linked. Please try again from your Profile.',
      });
    });
  });

  it('allows dismissing the notice and processes the return only once on rerender', async () => {
    markPendingGoogleLink('usr-1');
    setLocationUrl('');
    mockGetUserIdentities.mockResolvedValue({
      data: { identities: [{ provider: 'phone' }, { provider: 'google' }] },
      error: null,
    });

    const { result, rerender } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-1' }),
    );

    await waitFor(() => {
      expect(result.current.notice?.type).toBe('success');
    });

    rerender();
    expect(mockGetUserIdentities).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.dismissNotice();
    });
    expect(result.current.notice).toBeNull();
  });

  // ── Primary Google OAuth sign-in callbacks ────────────────────────────────

  it('completes Google OAuth sign-in cleanly, strips URL params, and does not emit linking notice', async () => {
    markPendingGoogleSignIn();
    setLocationUrl('code=pkce-google-123&state=abc');

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-google-1' }),
    );

    await waitFor(() => {
      expect(capturedReplaceStateUrls).toEqual(['/']);
    });
    expect(result.current.notice).toBeNull();
    expect(mockGetUserIdentities).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
  });

  it('shows sign-in cancellation message when Google OAuth sign-in is cancelled', async () => {
    markPendingGoogleSignIn();
    setLocationUrl('error=access_denied&error_description=User+denied+access');

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
    );

    await waitFor(() => {
      expect(result.current.notice).toEqual({
        type: 'error',
        message: 'Google sign-in was cancelled.',
      });
    });
    expect(capturedReplaceStateUrls).toEqual(['/']);
  });

  it('shows sign-in error when Google OAuth fails while unauthenticated even without pending marker', async () => {
    setLocationUrl('error=server_error&error_description=OAuth+exchange+failed');

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
    );

    await waitFor(() => {
      expect(result.current.notice).toEqual({
        type: 'error',
        message: 'Google sign-in failed. Please try again.',
      });
    });
  });

  it('shows hook error notice if Before User Created hook blocks new Google user', async () => {
    markPendingGoogleSignIn();
    setLocationUrl(
      'error=server_error&error_description=New+account+registration+is+only+permitted+via+phone+number',
    );

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
    );

    await waitFor(() => {
      expect(result.current.notice?.type).toBe('error');
      expect(result.current.notice?.message).toContain('hook_before_user_created');
    });
  });

  it('reports incomplete Google sign-in if pending marker exists but session was not established', async () => {
    markPendingGoogleSignIn();
    setLocationUrl('');

    const { result } = renderHook(() =>
      useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
    );

    await waitFor(() => {
      expect(result.current.notice).toEqual({
        type: 'error',
        message: 'Could not complete Google sign-in. Please try again.',
      });
    });
  });

  it('forwards BHARDE_OAUTH_SESSION to window.opener and closes popup when sign-in finishes in popup', async () => {
    const postMessageSpy = vi.fn();
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const originalOpener = Object.getOwnPropertyDescriptor(window, 'opener');
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { postMessage: postMessageSpy },
    });

    try {
      setLocationUrl('code=pkce-popup-123&state=abc');
      mockGetSession.mockResolvedValue({
        data: {
          session: {
            access_token: 'popup-at',
            refresh_token: 'popup-rt',
          },
        },
        error: null,
      });

      renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-popup-1' }),
      );

      await waitFor(() => {
        expect(postMessageSpy).toHaveBeenCalledWith(
          {
            type: 'BHARDE_OAUTH_SESSION',
            access_token: 'popup-at',
            refresh_token: 'popup-rt',
          },
          'http://localhost:5173',
        );
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalOpener) {
        Object.defineProperty(window, 'opener', originalOpener);
      } else {
        delete (window as unknown as { opener?: unknown }).opener;
      }
      closeSpy.mockRestore();
    }
  });

  it('forwards BHARDE_OAUTH_ERROR to window.opener and closes popup when sign-in fails in popup', async () => {
    const postMessageSpy = vi.fn();
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const originalOpener = Object.getOwnPropertyDescriptor(window, 'opener');
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { postMessage: postMessageSpy },
    });

    try {
      setLocationUrl('error=access_denied&error_description=User+denied+access');

      const { result } = renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
      );

      await waitFor(() => {
        expect(postMessageSpy).toHaveBeenCalledWith(
          {
            type: 'BHARDE_OAUTH_ERROR',
            message: 'Google sign-in was cancelled.',
          },
          'http://localhost:5173',
        );
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(result.current.notice).toBeNull();
    } finally {
      if (originalOpener) {
        Object.defineProperty(window, 'opener', originalOpener);
      } else {
        delete (window as unknown as { opener?: unknown }).opener;
      }
      closeSpy.mockRestore();
    }
  });

  it('does NOT relay BHARDE_OAUTH_SESSION when only window.name matches without OAuth params or pending marker', async () => {
    const postMessageSpy = vi.fn();
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const originalOpener = Object.getOwnPropertyDescriptor(window, 'opener');
    const originalName = window.name;
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { postMessage: postMessageSpy },
    });
    window.name = 'bharde_google_oauth';

    try {
      setLocationUrl('');
      mockGetSession.mockResolvedValue({
        data: {
          session: {
            access_token: 'existing-at',
            refresh_token: 'existing-rt',
          },
        },
        error: null,
      });

      renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-existing-session' }),
      );

      await Promise.resolve();
      await Promise.resolve();
      expect(postMessageSpy).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      window.name = originalName;
      if (originalOpener) {
        Object.defineProperty(window, 'opener', originalOpener);
      } else {
        delete (window as unknown as { opener?: unknown }).opener;
      }
      closeSpy.mockRestore();
    }
  });

  it('does NOT relay existing session when pending markers and OAuth callback parameters are both missing', async () => {
    const postMessageSpy = vi.fn();
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const originalOpener = Object.getOwnPropertyDescriptor(window, 'opener');
    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { postMessage: postMessageSpy },
    });

    try {
      setLocationUrl('tab=home');
      mockGetSession.mockResolvedValue({
        data: {
          session: {
            access_token: 'existing-at',
            refresh_token: 'existing-rt',
          },
        },
        error: null,
      });

      renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-existing-session' }),
      );

      await Promise.resolve();
      await Promise.resolve();
      expect(postMessageSpy).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      if (originalOpener) {
        Object.defineProperty(window, 'opener', originalOpener);
      } else {
        delete (window as unknown as { opener?: unknown }).opener;
      }
      closeSpy.mockRestore();
    }
  });

  it('forwards BHARDE_OAUTH_SESSION ONLY to https://bharde.ai.studio and excludes preview origins in production', async () => {
    expect(KNOWN_DEPLOYED_OAUTH_ORIGINS).toEqual([PRODUCTION_OAUTH_ORIGIN]);

    const postMessageSpy = vi.fn();
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const originalOpener = Object.getOwnPropertyDescriptor(window, 'opener');
    const originalName = window.name;

    vi.stubGlobal('location', {
      ...window.location,
      get search() {
        return stubbedSearch;
      },
      get hash() {
        return stubbedHash;
      },
      origin: 'https://bharde.ai.studio',
      hostname: 'bharde.ai.studio',
      pathname: '/',
    });

    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { postMessage: postMessageSpy },
    });
    window.name = 'bharde_google_oauth';

    try {
      setLocationUrl('code=pkce-prod-123');
      mockGetSession.mockResolvedValue({
        data: {
          session: {
            access_token: 'deployed-at',
            refresh_token: 'deployed-rt',
          },
        },
        error: null,
      });

      renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-popup-deployed' }),
      );

      await waitFor(() => {
        expect(postMessageSpy).toHaveBeenCalledWith(
          {
            type: 'BHARDE_OAUTH_SESSION',
            access_token: 'deployed-at',
            refresh_token: 'deployed-rt',
          },
          'https://bharde.ai.studio',
        );
      });
      expect(postMessageSpy).toHaveBeenCalledTimes(1);
      expect(postMessageSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        'https://ais-dev-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app',
      );
      expect(postMessageSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        'https://ais-pre-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app',
      );
      expect(postMessageSpy).not.toHaveBeenCalledWith(expect.anything(), '*');
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.name = originalName;
      if (originalOpener) {
        Object.defineProperty(window, 'opener', originalOpener);
      } else {
        delete (window as unknown as { opener?: unknown }).opener;
      }
      closeSpy.mockRestore();
    }
  });

  it('refuses to relay tokens when popup runs on AI Studio preview origin', async () => {
    const postMessageSpy = vi.fn();
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {});
    const originalOpener = Object.getOwnPropertyDescriptor(window, 'opener');

    vi.stubGlobal('location', {
      ...window.location,
      get search() {
        return stubbedSearch;
      },
      get hash() {
        return stubbedHash;
      },
      origin: 'https://ais-pre-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app',
      hostname: 'ais-pre-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app',
      pathname: '/',
    });

    Object.defineProperty(window, 'opener', {
      configurable: true,
      value: { postMessage: postMessageSpy },
    });

    try {
      setLocationUrl('code=pkce-preview-123');
      mockGetSession.mockResolvedValue({
        data: {
          session: {
            access_token: 'preview-at',
            refresh_token: 'preview-rt',
          },
        },
        error: null,
      });

      renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-preview' }),
      );

      await Promise.resolve();
      await Promise.resolve();
      expect(postMessageSpy).not.toHaveBeenCalled();
      expect(closeSpy).not.toHaveBeenCalled();
    } finally {
      if (originalOpener) {
        Object.defineProperty(window, 'opener', originalOpener);
      } else {
        delete (window as unknown as { opener?: unknown }).opener;
      }
      closeSpy.mockRestore();
    }
  });

  describe('buildOAuthRedirectUrl', () => {
    it('uses VITE_PUBLIC_APP_URL cleanly when it matches window.location.origin and strips trailing slash', () => {
      vi.stubEnv('VITE_PUBLIC_APP_URL', 'https://bharde.ai.studio/');
      vi.stubGlobal('location', {
        ...window.location,
        origin: 'https://bharde.ai.studio',
      });

      expect(buildOAuthRedirectUrl()).toBe('https://bharde.ai.studio');
    });

    it('rejects cross-origin VITE_PUBLIC_APP_URL that would break PKCE verifier lookup', () => {
      vi.stubEnv('VITE_PUBLIC_APP_URL', 'https://bharde.ai.studio');
      vi.stubGlobal('location', {
        ...window.location,
        origin: 'https://ais-dev-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app',
      });

      expect(() => buildOAuthRedirectUrl()).toThrow(/does not match the current app origin/i);
    });

    it('does not silently redirect preview origins to https://bharde.ai.studio when VITE_PUBLIC_APP_URL is unset', () => {
      vi.stubEnv('VITE_PUBLIC_APP_URL', '');
      const previewOrigin =
        'https://ais-dev-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app';
      vi.stubGlobal('location', {
        ...window.location,
        origin: previewOrigin,
      });

      expect(buildOAuthRedirectUrl()).toBe(previewOrigin);
    });

    it('returns https://bharde.ai.studio on published custom-domain context', () => {
      vi.stubEnv('VITE_PUBLIC_APP_URL', '');
      vi.stubGlobal('location', {
        ...window.location,
        origin: 'https://bharde.ai.studio',
      });

      expect(buildOAuthRedirectUrl()).toBe('https://bharde.ai.studio');
    });

    it('preserves localhost when intentionally running local development without override', () => {
      vi.stubEnv('VITE_PUBLIC_APP_URL', '');
      vi.stubGlobal('location', {
        ...window.location,
        origin: 'http://localhost:3000',
      });

      expect(buildOAuthRedirectUrl()).toBe('http://localhost:3000');
    });

    it('throws when VITE_PUBLIC_APP_URL is malformed instead of falling back', () => {
      vi.stubEnv('VITE_PUBLIC_APP_URL', 'javascript:alert(1)');
      vi.stubGlobal('location', {
        ...window.location,
        origin: 'http://localhost:3000',
      });

      expect(() => buildOAuthRedirectUrl()).toThrow(/invalid vite_public_app_url/i);
    });

    it('returns com.bharde.app://auth/callback on native Capacitor Android even when VITE_PUBLIC_APP_URL is set', () => {
      mockIsNativePlatform.mockReturnValue(true);
      mockGetPlatform.mockReturnValue('android');
      vi.stubEnv('VITE_PUBLIC_APP_URL', 'https://bharde.ai.studio');

      expect(buildOAuthRedirectUrl()).toBe(NATIVE_OAUTH_CALLBACK_URL);
    });
  });

  describe('native Capacitor Android OAuth', () => {
    beforeEach(() => {
      mockIsNativePlatform.mockReturnValue(true);
      mockGetPlatform.mockReturnValue('android');
    });

    it('exchanges PKCE code from appUrlOpen, closes browser, and clears pending sign-in marker', async () => {
      markPendingGoogleSignIn();
      mockExchangeCodeForSession.mockResolvedValue({
        data: { session: { access_token: 'at', refresh_token: 'rt', user: { id: 'usr-1' } }, user: { id: 'usr-1' } },
        error: null,
      });

      const { result, unmount } = renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
      );

      await waitFor(() => {
        expect(mockAppAddListener).toHaveBeenCalledWith('appUrlOpen', expect.any(Function));
      });

      await act(async () => {
        registeredAppUrlOpenListener?.({
          url: 'com.bharde.app://auth/callback?code=pkce-native-123&state=xyz',
        });
      });

      await waitFor(() => {
        expect(mockExchangeCodeForSession).toHaveBeenCalledWith('pkce-native-123');
        expect(mockBrowserClose).toHaveBeenCalledTimes(1);
      });
      expect(result.current.notice).toBeNull();
      expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
      expect(window.localStorage.getItem('bharde_pending_google_signin')).toBeNull();

      unmount();
      expect(mockRemoveListener).toHaveBeenCalledTimes(1);
    });

    it('handles cold-start callback URLs via App.getLaunchUrl() after auth loading finishes', async () => {
      markPendingGoogleSignIn();
      mockAppGetLaunchUrl.mockResolvedValue({
        url: 'com.bharde.app://auth/callback?code=cold-start-code',
      });
      mockExchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: 'usr-cold' } }, user: { id: 'usr-cold' } },
        error: null,
      });

      const { rerender } = renderHook(
        ({ isAuthLoading }: { isAuthLoading: boolean }) =>
          useOAuthReturn({ isAuthLoading, currentUserId: null }),
        { initialProps: { isAuthLoading: true } },
      );

      await waitFor(() => {
        expect(mockAppGetLaunchUrl).toHaveBeenCalledTimes(1);
      });
      expect(mockExchangeCodeForSession).not.toHaveBeenCalled();

      rerender({ isAuthLoading: false });

      await waitFor(() => {
        expect(mockExchangeCodeForSession).toHaveBeenCalledWith('cold-start-code');
        expect(mockBrowserClose).toHaveBeenCalledTimes(1);
      });
    });

    it('prevents duplicate callback exchanges for the same PKCE code', async () => {
      markPendingGoogleSignIn();
      mockAppGetLaunchUrl.mockResolvedValue({
        url: 'com.bharde.app://auth/callback?code=dup-code-1',
      });
      mockExchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: 'usr-1' } }, user: { id: 'usr-1' } },
        error: null,
      });

      renderHook(() => useOAuthReturn({ isAuthLoading: false, currentUserId: null }));

      await waitFor(() => {
        expect(mockExchangeCodeForSession).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        registeredAppUrlOpenListener?.({
          url: 'com.bharde.app://auth/callback?code=dup-code-1',
        });
      });

      expect(mockExchangeCodeForSession).toHaveBeenCalledTimes(1);
    });

    it('handles OAuth error callbacks on native Android without calling exchangeCodeForSession', async () => {
      markPendingGoogleSignIn();

      const { result } = renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
      );

      await waitFor(() => {
        expect(registeredAppUrlOpenListener).not.toBeNull();
      });

      await act(async () => {
        registeredAppUrlOpenListener?.({
          url: 'com.bharde.app://auth/callback?error=access_denied&error_description=User+cancelled',
        });
      });

      await waitFor(() => {
        expect(result.current.notice).toEqual({
          type: 'error',
          message: 'Google sign-in was cancelled.',
        });
      });
      expect(mockExchangeCodeForSession).not.toHaveBeenCalled();
      expect(mockBrowserClose).toHaveBeenCalledTimes(1);
    });

    it('verifies expected user and Google identity on native Google account linking callback', async () => {
      markPendingGoogleLink('usr-link-1');
      mockExchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: 'usr-link-1' } }, user: { id: 'usr-link-1' } },
        error: null,
      });
      mockGetUserIdentities.mockResolvedValue({
        data: { identities: [{ provider: 'phone' }, { provider: 'google' }] },
        error: null,
      });
      const eventSpy = vi.fn();
      window.addEventListener(OAUTH_LINK_UPDATED_EVENT, eventSpy);

      try {
        const { result } = renderHook(() =>
          useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-link-1' }),
        );

        await waitFor(() => {
          expect(registeredAppUrlOpenListener).not.toBeNull();
        });

        await act(async () => {
          registeredAppUrlOpenListener?.({
            url: 'com.bharde.app://auth/callback?code=link-code-1',
          });
        });

        await waitFor(() => {
          expect(result.current.notice).toEqual({
            type: 'success',
            message: 'Google account linked successfully.',
          });
        });
        expect(mockExchangeCodeForSession).toHaveBeenCalledWith('link-code-1');
        expect(mockGetUserIdentities).toHaveBeenCalledTimes(1);
        expect(eventSpy).toHaveBeenCalledTimes(1);
        expect(mockBrowserClose).toHaveBeenCalledTimes(1);
      } finally {
        window.removeEventListener(OAUTH_LINK_UPDATED_EVENT, eventSpy);
      }
    });

    it('rejects native Google account linking when returned user ID mismatches expectedUserId and signs out local mismatched session', async () => {
      markPendingGoogleLink('usr-original');
      mockExchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: 'usr-other' } }, user: { id: 'usr-other' } },
        error: null,
      });

      const { result } = renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-original' }),
      );

      await waitFor(() => {
        expect(registeredAppUrlOpenListener).not.toBeNull();
      });

      await act(async () => {
        registeredAppUrlOpenListener?.({
          url: 'com.bharde.app://auth/callback?code=link-mismatch-code',
        });
      });

      await waitFor(() => {
        expect(result.current.notice?.type).toBe('error');
        expect(result.current.notice?.message).toContain('Identity verification failed');
        expect(result.current.notice?.message).toContain('No accounts were merged');
      });
      expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });
      expect(mockGetUserIdentities).not.toHaveBeenCalled();
    });

    it('reports cleanup failure when native mismatch signOut fails', async () => {
      markPendingGoogleLink('usr-original');
      mockExchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: 'usr-other' } }, user: { id: 'usr-other' } },
        error: null,
      });
      mockSignOut.mockRejectedValueOnce(new Error('Storage failure'));

      const { result } = renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: 'usr-original' }),
      );

      await waitFor(() => {
        expect(registeredAppUrlOpenListener).not.toBeNull();
      });

      await act(async () => {
        registeredAppUrlOpenListener?.({
          url: 'com.bharde.app://auth/callback?code=link-mismatch-cleanup-fail',
        });
      });

      await waitFor(() => {
        expect(result.current.notice?.type).toBe('error');
        expect(result.current.notice?.message).toContain('local session cleanup failed');
        expect(result.current.notice?.message).toContain('No accounts were merged');
      });
      expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });
    });

    it('preserves pending markers while a native callback is queued and prevents late attempt clears from wiping newer markers', async () => {
      const linkAttempt1 = markPendingGoogleLink('usr-1');
      const linkAttempt2 = markPendingGoogleLink('usr-1');
      // Old attempt cannot clear newer attempt's marker
      clearPendingGoogleLinkIfIdle(linkAttempt1);
      expect(window.localStorage.getItem('bharde_pending_google_link')).not.toBeNull();

      // Queue a native callback while auth is loading; browserFinished idle-clear must preserve marker
      const { rerender, result } = renderHook(
        ({ isAuthLoading }: { isAuthLoading: boolean }) =>
          useOAuthReturn({ isAuthLoading, currentUserId: 'usr-1' }),
        { initialProps: { isAuthLoading: true } },
      );

      await waitFor(() => {
        expect(registeredAppUrlOpenListener).not.toBeNull();
      });

      act(() => {
        registeredAppUrlOpenListener?.({
          url: 'com.bharde.app://auth/callback?code=queued-link-code',
        });
      });

      clearPendingGoogleLinkIfIdle(linkAttempt2);
      expect(window.localStorage.getItem('bharde_pending_google_link')).not.toBeNull();

      mockExchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: 'usr-1' } }, user: { id: 'usr-1' } },
        error: null,
      });
      mockGetUserIdentities.mockResolvedValue({
        data: { identities: [{ provider: 'phone' }, { provider: 'google' }] },
        error: null,
      });

      rerender({ isAuthLoading: false });

      await waitFor(() => {
        expect(result.current.notice).toEqual({
          type: 'success',
          message: 'Google account linked successfully.',
        });
      });
    });

    it('clears stale link marker when starting a new sign-in so sign-in succeeds cleanly', async () => {
      markPendingGoogleLink('usr-canceled-link');
      const signInAttempt = markPendingGoogleSignIn();
      expect(window.localStorage.getItem('bharde_pending_google_link')).toBeNull();
      expect(window.localStorage.getItem('bharde_pending_google_signin')).not.toBeNull();

      mockExchangeCodeForSession.mockResolvedValue({
        data: { session: { user: { id: 'usr-new-signin' } }, user: { id: 'usr-new-signin' } },
        error: null,
      });

      const { result } = renderHook(() =>
        useOAuthReturn({ isAuthLoading: false, currentUserId: null }),
      );

      await waitFor(() => {
        expect(registeredAppUrlOpenListener).not.toBeNull();
      });

      await act(async () => {
        registeredAppUrlOpenListener?.({
          url: 'com.bharde.app://auth/callback?code=signin-after-cancel',
        });
      });

      await waitFor(() => {
        expect(mockExchangeCodeForSession).toHaveBeenCalledWith('signin-after-cancel');
      });
      expect(result.current.notice).toBeNull();
      expect(mockSignOut).not.toHaveBeenCalled();

      // Calling idle clear on the consumed sign-in attempt does not throw
      clearPendingGoogleSignInIfIdle(signInAttempt);
    });
  });
});
