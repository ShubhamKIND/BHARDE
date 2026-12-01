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
  clearPendingGoogleLink,
  markPendingGoogleLink,
  useOAuthReturn,
} from '../useOAuthReturn';

const mockGetUserIdentities = vi.fn();

vi.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getUserIdentities: (...args: unknown[]) => mockGetUserIdentities(...args),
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
    vi.clearAllMocks();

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
    vi.unstubAllGlobals();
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

  it('rejects when restored user ID differs from pre-redirect phone user ID in sessionStorage', async () => {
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
    expect(mockGetUserIdentities).not.toHaveBeenCalled();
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
});
