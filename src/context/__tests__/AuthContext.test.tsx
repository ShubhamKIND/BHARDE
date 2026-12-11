/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { AuthProvider, useAuth } from '../AuthContext';

// Hoisted mocks for Supabase client
const mockGetSession = vi.fn();
const mockOnAuthStateChange = vi.fn();
const mockSignOut = vi.fn();
const mockFrom = vi.fn();
const mockUnsubscribe = vi.fn();

vi.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      onAuthStateChange: (...args: unknown[]) => mockOnAuthStateChange(...args),
      signOut: (...args: unknown[]) => mockSignOut(...args),
    },
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

function ConsumerTestComponent() {
  const { session, user, profile, profileStatus, isLoading, error, signOut, refreshProfile } =
    useAuth();
  return (
    <div>
      <div data-testid="loading">{isLoading ? 'loading' : 'idle'}</div>
      <div data-testid="user">{user?.email ?? 'none'}</div>
      <div data-testid="profile">{profile?.display_name ?? 'none'}</div>
      <div data-testid="profile-status">{profileStatus}</div>
      <div data-testid="session">{session ? 'active' : 'inactive'}</div>
      <div data-testid="error">{error ?? 'none'}</div>
      <button type="button" onClick={() => void signOut()}>
        Sign Out
      </button>
      <button type="button" onClick={() => void refreshProfile()}>
        Refresh Profile
      </button>
    </div>
  );
}

describe('AuthContext & AuthProvider', () => {
  let authStateCallback: ((event: AuthChangeEvent, session: Session | null) => void) | null = null;

  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    authStateCallback = null;

    mockOnAuthStateChange.mockImplementation(
      (cb: (event: AuthChangeEvent, session: Session | null) => void) => {
        authStateCallback = cb;
        return { data: { subscription: { unsubscribe: mockUnsubscribe } } };
      },
    );

    mockSignOut.mockResolvedValue({ error: null });
  });

  it('throws error when useAuth is used outside an AuthProvider', () => {
    // Prevent Vitest error boundary noise
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => renderHook(() => useAuth())).toThrow(
      'useAuth must be used within an AuthProvider',
    );
    consoleSpy.mockRestore();
  });

  it('handles no-session initial state correctly', async () => {
    mockGetSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    expect(screen.getByTestId('loading').textContent).toBe('loading');

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('idle');
    });

    expect(screen.getByTestId('user').textContent).toBe('none');
    expect(screen.getByTestId('profile').textContent).toBe('none');
    expect(screen.getByTestId('session').textContent).toBe('inactive');
    expect(screen.getByTestId('error').textContent).toBe('none');
  });

  it('restores authenticated session and fetches explicit non-PII user profile columns', async () => {
    const mockUser = { id: 'usr-123', email: 'student@example.com' };
    const mockSession = { user: mockUser, access_token: 'fake-token' };
    const mockProfile = {
      id: 'usr-123',
      display_name: 'Aarav Sharma',
      created_at: '2026-11-29T00:00:00Z',
      updated_at: '2026-11-29T00:00:00Z',
    };

    mockGetSession.mockResolvedValue({
      data: { session: mockSession },
      error: null,
    });

    const mockSelect = vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: vi.fn().mockResolvedValue({
          data: mockProfile,
          error: null,
        }),
      }),
    });
    mockFrom.mockReturnValue({
      select: mockSelect,
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('idle');
    });

    expect(mockFrom).toHaveBeenCalledWith('profiles');
    expect(mockSelect).toHaveBeenCalledWith('id, display_name, created_at, updated_at');
    expect(screen.getByTestId('user').textContent).toBe('student@example.com');
    expect(screen.getByTestId('profile').textContent).toBe('Aarav Sharma');
    expect(screen.getByTestId('session').textContent).toBe('active');
    expect(screen.getByTestId('error').textContent).toBe('none');
  });

  it('handles profile-fetch failure and exposes error without breaking user session', async () => {
    const mockUser = { id: 'usr-err', email: 'err@example.com' };
    const mockSession = { user: mockUser, access_token: 'fake-token' };

    mockGetSession.mockResolvedValue({
      data: { session: mockSession },
      error: null,
    });

    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: null,
            error: { message: 'Database connection failed' },
          }),
        }),
      }),
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('idle');
    });

    expect(screen.getByTestId('user').textContent).toBe('err@example.com');
    expect(screen.getByTestId('profile').textContent).toBe('none');
    expect(screen.getByTestId('error').textContent).toContain(
      'Failed to fetch user profile: Database connection failed',
    );
  });

  it('handles sign-out and clears user and profile state', async () => {
    const mockUser = { id: 'usr-so', email: 'signout@example.com' };
    const mockSession = { user: mockUser };
    const mockProfile = { id: 'usr-so', display_name: 'Signout User' };

    mockGetSession.mockResolvedValue({
      data: { session: mockSession },
      error: null,
    });

    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: mockProfile,
            error: null,
          }),
        }),
      }),
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('profile').textContent).toBe('Signout User');
    });

    const signOutButton = screen.getByRole('button', { name: /sign out/i });
    await act(async () => {
      signOutButton.click();
    });

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('user').textContent).toBe('none');
    expect(screen.getByTestId('profile').textContent).toBe('none');
    expect(screen.getByTestId('session').textContent).toBe('inactive');
  });

  it('falls back to local sign-out when global sign-out returns an error and clears pending OAuth markers', async () => {
    const mockUser = { id: 'usr-so-fb', email: 'fallback@example.com' };
    mockGetSession.mockResolvedValue({
      data: { session: { user: mockUser } },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-so-fb', display_name: 'Fallback User' },
            error: null,
          }),
        }),
      }),
    });
    window.sessionStorage.setItem('bharde_pending_google_signin', '{"startedAt":1}');
    window.sessionStorage.setItem('bharde_pending_google_link', '{"expectedUserId":"usr-so-fb","startedAt":1}');
    window.localStorage.setItem('bharde_pending_google_signin', '{"startedAt":1}');
    window.localStorage.setItem('bharde_pending_google_link', '{"expectedUserId":"usr-so-fb","startedAt":1}');

    mockSignOut
      .mockResolvedValueOnce({ error: { message: 'Service unavailable' } })
      .mockResolvedValueOnce({ error: null });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('profile').textContent).toBe('Fallback User');
    });

    await act(async () => {
      screen.getByRole('button', { name: /sign out/i }).click();
    });

    expect(mockSignOut).toHaveBeenCalledTimes(2);
    expect(mockSignOut).toHaveBeenNthCalledWith(1);
    expect(mockSignOut).toHaveBeenNthCalledWith(2, { scope: 'local' });
    expect(screen.getByTestId('session').textContent).toBe('inactive');
    expect(screen.getByTestId('user').textContent).toBe('none');
    expect(screen.getByTestId('error').textContent).toBe('none');
    expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
    expect(window.sessionStorage.getItem('bharde_pending_google_link')).toBeNull();
    expect(window.localStorage.getItem('bharde_pending_google_signin')).toBeNull();
    expect(window.localStorage.getItem('bharde_pending_google_link')).toBeNull();
  });

  it('falls back to local sign-out when global sign-out throws offline/network exception', async () => {
    const mockUser = { id: 'usr-so-offline', email: 'offline@example.com' };
    mockGetSession.mockResolvedValue({
      data: { session: { user: mockUser } },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-so-offline', display_name: 'Offline User' },
            error: null,
          }),
        }),
      }),
    });

    mockSignOut
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce({ error: null });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('profile').textContent).toBe('Offline User');
    });

    await act(async () => {
      screen.getByRole('button', { name: /sign out/i }).click();
    });

    expect(mockSignOut).toHaveBeenCalledTimes(2);
    expect(mockSignOut).toHaveBeenNthCalledWith(2, { scope: 'local' });
    expect(screen.getByTestId('session').textContent).toBe('inactive');
    expect(screen.getByTestId('error').textContent).toBe('none');
  });

  it('reports local cleanup error while keeping React auth state cleared when local fallback also fails', async () => {
    const mockUser = { id: 'usr-so-fail', email: 'fail@example.com' };
    mockGetSession.mockResolvedValue({
      data: { session: { user: mockUser } },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-so-fail', display_name: 'Fail User' },
            error: null,
          }),
        }),
      }),
    });

    mockSignOut
      .mockResolvedValueOnce({ error: { message: 'Global error' } })
      .mockResolvedValueOnce({ error: { message: 'Local cleanup failed' } });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('profile').textContent).toBe('Fail User');
    });

    await act(async () => {
      screen.getByRole('button', { name: /sign out/i }).click();
    });

    expect(mockSignOut).toHaveBeenCalledTimes(2);
    expect(mockSignOut).toHaveBeenNthCalledWith(2, { scope: 'local' });
    expect(screen.getByTestId('session').textContent).toBe('inactive');
    expect(screen.getByTestId('user').textContent).toBe('none');
    expect(screen.getByTestId('error').textContent).toContain('Local cleanup failed');
  });

  it('updates state dynamically on onAuthStateChange events', async () => {
    mockGetSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('idle');
    });

    expect(screen.getByTestId('user').textContent).toBe('none');

    // Simulate SIGNED_IN event
    const newUser = { id: 'usr-dyn', email: 'dynamic@example.com' };
    const newSession = { user: newUser } as Session;
    const newProfile = { id: 'usr-dyn', display_name: 'Dynamic User' };

    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: newProfile,
            error: null,
          }),
        }),
      }),
    });

    await act(async () => {
      authStateCallback?.('SIGNED_IN', newSession);
    });

    await waitFor(() => {
      expect(screen.getByTestId('user').textContent).toBe('dynamic@example.com');
      expect(screen.getByTestId('profile').textContent).toBe('Dynamic User');
    });

    // Simulate SIGNED_OUT event
    await act(async () => {
      authStateCallback?.('SIGNED_OUT', null);
    });

    expect(screen.getByTestId('user').textContent).toBe('none');
    expect(screen.getByTestId('profile').textContent).toBe('none');
  });

  it('suppresses duplicate profile fetches on TOKEN_REFRESHED for the same user', async () => {
    const mockUser = { id: 'usr-refresh', email: 'refresh@example.com' };
    const mockSession = { user: mockUser } as Session;
    const mockProfile = { id: 'usr-refresh', display_name: 'Token User' };

    mockGetSession.mockResolvedValue({
      data: { session: mockSession },
      error: null,
    });

    const mockMaybeSingle = vi.fn().mockResolvedValue({
      data: mockProfile,
      error: null,
    });

    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: mockMaybeSingle,
        }),
      }),
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('profile').textContent).toBe('Token User');
    });

    expect(mockMaybeSingle).toHaveBeenCalledTimes(1);

    // Fire TOKEN_REFRESHED with identical user ID
    await act(async () => {
      authStateCallback?.('TOKEN_REFRESHED', mockSession);
    });

    // Profile query should NOT have been called again
    expect(mockMaybeSingle).toHaveBeenCalledTimes(1);
  });

  it('prevents stale async profile responses from overwriting active user profile', async () => {
    mockGetSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('idle');
    });

    // Deferred promise for User 1 (slow network)
    let resolveUser1!: (val: unknown) => void;
    const user1Promise = new Promise((resolve) => {
      resolveUser1 = resolve;
    });

    // Immediate resolution for User 2 (fast network)
    const user2Profile = { id: 'usr-fast', display_name: 'Fast User 2' };

    mockFrom.mockImplementation(() => ({
      select: vi.fn().mockReturnValue({
        eq: vi.fn((_col: string, val: string) => ({
          maybeSingle: () => {
            if (val === 'usr-slow') {
              return user1Promise;
            }
            return Promise.resolve({ data: user2Profile, error: null });
          },
        })),
      }),
    }));

    // User 1 signs in (slow response)
    await act(async () => {
      authStateCallback?.('SIGNED_IN', {
        user: { id: 'usr-slow', email: 'slow@example.com' },
      } as Session);
    });

    // User 2 signs in immediately before User 1 resolves
    await act(async () => {
      authStateCallback?.('SIGNED_IN', {
        user: { id: 'usr-fast', email: 'fast@example.com' },
      } as Session);
    });

    await waitFor(() => {
      expect(screen.getByTestId('profile').textContent).toBe('Fast User 2');
    });

    // Now User 1 resolves late
    await act(async () => {
      resolveUser1({
        data: { id: 'usr-slow', display_name: 'Slow User 1 Stale' },
        error: null,
      });
    });

    // Active profile must REMAIN User 2, not overwritten by stale User 1
    expect(screen.getByTestId('profile').textContent).toBe('Fast User 2');
    expect(screen.getByTestId('user').textContent).toBe('fast@example.com');
  });

  it('unsubscribes from auth events on unmount', () => {
    mockGetSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    const { unmount } = render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    expect(mockUnsubscribe).not.toHaveBeenCalled();
    unmount();
    expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps onAuthStateChange callback synchronous (does not return a Promise)', async () => {
    mockGetSession.mockResolvedValue({
      data: { session: null },
      error: null,
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('loading').textContent).toBe('idle');
    });

    let callbackReturn: unknown;
    act(() => {
      callbackReturn = authStateCallback?.('SIGNED_OUT', null);
    });

    expect(callbackReturn).toBeUndefined();
  });

  it('prevents stale initial getSession (null) from overwriting newer SIGNED_IN event', async () => {
    let resolveInitialSession!: (val: { data: { session: Session | null }; error: null }) => void;
    mockGetSession.mockReturnValue(
      new Promise((resolve) => {
        resolveInitialSession = resolve;
      }),
    );

    const signedInUser = { id: 'usr-new', email: 'new@example.com' };
    const signedInSession = { user: signedInUser } as Session;
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-new', display_name: 'New User' },
            error: null,
          }),
        }),
      }),
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    // SIGNED_IN arrives before initial getSession resolves
    await act(async () => {
      authStateCallback?.('SIGNED_IN', signedInSession);
    });

    await waitFor(() => {
      expect(screen.getByTestId('profile').textContent).toBe('New User');
    });

    // Now stale getSession resolves with null
    await act(async () => {
      resolveInitialSession({ data: { session: null }, error: null });
    });

    // Newer SIGNED_IN session and profile must remain intact
    expect(screen.getByTestId('session').textContent).toBe('active');
    expect(screen.getByTestId('user').textContent).toBe('new@example.com');
    expect(screen.getByTestId('profile').textContent).toBe('New User');
  });

  it('prevents stale initial getSession (active) from overwriting newer SIGNED_OUT event', async () => {
    let resolveInitialSession!: (val: { data: { session: Session | null }; error: null }) => void;
    mockGetSession.mockReturnValue(
      new Promise((resolve) => {
        resolveInitialSession = resolve;
      }),
    );

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    // SIGNED_OUT arrives before initial getSession resolves
    await act(async () => {
      authStateCallback?.('SIGNED_OUT', null);
    });

    // Now stale getSession resolves with an old active session
    await act(async () => {
      resolveInitialSession({
        data: { session: { user: { id: 'usr-old', email: 'old@example.com' } } as Session },
        error: null,
      });
    });

    expect(screen.getByTestId('session').textContent).toBe('inactive');
    expect(screen.getByTestId('user').textContent).toBe('none');
    expect(screen.getByTestId('profile').textContent).toBe('none');
  });

  it('distinguishes missing profile from error and supports refreshProfile retry/update', async () => {
    const mockUser = { id: 'usr-retry', email: 'retry@example.com' };
    const mockSession = { user: mockUser } as Session;

    mockGetSession.mockResolvedValue({
      data: { session: mockSession },
      error: null,
    });

    const mockMaybeSingle = vi
      .fn()
      .mockResolvedValueOnce({ data: null, error: { message: 'Temporary error' } })
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({
        data: { id: 'usr-retry', display_name: 'Updated Name' },
        error: null,
      });

    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: mockMaybeSingle,
        }),
      }),
    });

    render(
      <AuthProvider>
        <ConsumerTestComponent />
      </AuthProvider>,
    );

    // 1. Initial fetch fails -> profileStatus is 'error'
    await waitFor(() => {
      expect(screen.getByTestId('profile-status').textContent).toBe('error');
    });
    expect(screen.getByTestId('error').textContent).toContain('Temporary error');

    // 2. Retry succeeds with no row -> profileStatus is 'missing', error cleared
    await act(async () => {
      screen.getByRole('button', { name: /refresh profile/i }).click();
    });
    await waitFor(() => {
      expect(screen.getByTestId('profile-status').textContent).toBe('missing');
    });
    expect(screen.getByTestId('error').textContent).toBe('none');

    // 3. Refresh after onboarding -> profileStatus is 'ready' with updated display_name
    await act(async () => {
      screen.getByRole('button', { name: /refresh profile/i }).click();
    });
    await waitFor(() => {
      expect(screen.getByTestId('profile-status').textContent).toBe('ready');
      expect(screen.getByTestId('profile').textContent).toBe('Updated Name');
    });
  });
});
