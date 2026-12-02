/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.4 — App Auth & Onboarding Gate Tests
 *
 * Verifies:
 * - Unauthenticated users see GoogleAuthScreen (with no phone/OTP controls).
 * - Profile fetch errors render recoverable error state (not onboarding) with Retry and Sign Out.
 * - Profile onboarding updates AuthContext profile before entering the app.
 * - Switching from User A (onboarded) to User B (Member) does NOT leak onboarding completion.
 */
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import { clearPendingGoogleLink, markPendingGoogleLink } from '../hooks/useOAuthReturn';
import * as groupService from '../lib/groupService';

const mockGetSession = vi.fn();
const mockOnAuthStateChange = vi.fn();
const mockSignOut = vi.fn();
const mockGetUserIdentities = vi.fn();
const mockFrom = vi.fn();

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      onAuthStateChange: (...args: unknown[]) => mockOnAuthStateChange(...args),
      signOut: (...args: unknown[]) => mockSignOut(...args),
      getUserIdentities: (...args: unknown[]) => mockGetUserIdentities(...args),
    },
    from: (table: string, ...args: unknown[]) => {
      if (table === 'groups' || table === 'group_members') {
        const dummyQuery = {
          select: vi.fn().mockReturnThis(),
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
          in: vi.fn().mockReturnThis(),
          is: vi.fn().mockReturnThis(),
        };
        return dummyQuery;
      }
      return mockFrom(table, ...args);
    },
  },
}));

describe('App Auth & Onboarding Gate', () => {
  let authStateCallback: ((event: AuthChangeEvent, session: Session | null) => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    authStateCallback = null;
    mockOnAuthStateChange.mockImplementation(
      (cb: (event: AuthChangeEvent, session: Session | null) => void) => {
        authStateCallback = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
    );
    mockSignOut.mockResolvedValue({ error: null });
  });

  afterEach(() => {
    cleanup();
    clearPendingGoogleLink();
    vi.unstubAllGlobals();
  });

  it('shows GoogleAuthScreen without any phone/OTP inputs when unauthenticated', async () => {
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /continue with google/i })).toBeInTheDocument();
    });
    expect(screen.queryByLabelText(/mobile number/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /send otp/i })).toBeNull();
  });

  it('shows recoverable error state (not onboarding) on profile fetch failure, and retries successfully', async () => {
    const user = { id: 'usr-err-app' };
    mockGetSession.mockResolvedValue({
      data: { session: { user } as Session },
      error: null,
    });

    const maybeSingle = vi
      .fn()
      .mockResolvedValueOnce({ data: null, error: { message: 'Network timeout' } })
      .mockResolvedValueOnce({
        data: { id: 'usr-err-app', display_name: 'Aarav' },
        error: null,
      });

    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({ maybeSingle }),
      }),
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /could not load your profile/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole('heading', { name: /what should we call you/i })).toBeNull();
    expect(screen.getByRole('button', { name: /sign out/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
    });
  });

  it('prevents User B from bypassing onboarding after User A completes onboarding and signs out', async () => {
    const userA = { id: 'usr-a' };
    const userB = { id: 'usr-b' };

    mockGetSession.mockResolvedValue({
      data: { session: { user: userA } as Session },
      error: null,
    });

    let userAName = 'Member';

    mockFrom.mockImplementation(() => ({
      select: vi.fn().mockReturnValue({
        eq: vi.fn((_col: string, id: string) => ({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id, display_name: id === 'usr-a' ? userAName : 'Member' },
            error: null,
          }),
        })),
      }),
      update: vi.fn((payload: { display_name: string }) => ({
        eq: vi.fn((_col: string, id: string) => ({
          select: vi.fn().mockReturnValue({
            single: vi.fn().mockImplementation(async () => {
              if (id === 'usr-a') userAName = payload.display_name;
              return { data: { id }, error: null };
            }),
          }),
        })),
      })),
    }));

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // User A sees onboarding
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /what should we call you/i })).toBeInTheDocument();
    });

    // User A completes onboarding -> enters main app
    fireEvent.change(screen.getByLabelText(/your name/i), { target: { value: 'Aarav' } });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
    });

    // User A signs out -> GoogleAuthScreen shown
    await act(async () => {
      authStateCallback?.('SIGNED_OUT', null);
    });
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    });

    // User B signs in (also has 'Member' profile) -> MUST see onboarding, NOT main app
    await act(async () => {
      authStateCallback?.('SIGNED_IN', { user: userB } as Session);
    });
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /what should we call you/i })).toBeInTheDocument();
    });
    expect(screen.queryByText(/your groups/i)).toBeNull();
  });

  it('handles successful Google OAuth return directly on the Home tab after session restoration', async () => {
    const user = { id: 'usr-home-oauth' };
    markPendingGoogleLink('usr-home-oauth');

    mockGetSession.mockResolvedValue({
      data: { session: { user } as Session },
      error: null,
    });
    mockGetUserIdentities.mockResolvedValue({
      data: { identities: [{ provider: 'phone' }, { provider: 'google' }] },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-home-oauth', display_name: 'Aarav' },
            error: null,
          }),
        }),
      }),
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // Lands on Home tab (Your Groups) and shows OAuth success notice without opening Profile
    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent(
        'Google account linked successfully.',
      );
    });
  });

  it('handles OAuth cancellation on the Home tab without losing the phone session', async () => {
    const user = { id: 'usr-home-cancel' };
    markPendingGoogleLink('usr-home-cancel');

    vi.stubGlobal('location', {
      ...window.location,
      search: '?tab=home&error=access_denied&error_description=User+denied+access',
      hash: '',
      pathname: '/',
      origin: 'http://localhost:5173',
    });
    const replaceStateSpy = vi
      .spyOn(window.history, 'replaceState')
      .mockImplementation(() => {});

    mockGetSession.mockResolvedValue({
      data: { session: { user } as Session },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-home-cancel', display_name: 'Aarav' },
            error: null,
          }),
        }),
      }),
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Google account linking was cancelled.',
      );
    });
    expect(replaceStateSpy).toHaveBeenCalledWith(window.history.state, '', '/?tab=home');
  });

  it('immediately wipes User A groups on sign-out and account-switch without leaking to User B', async () => {
    const userA = { id: 'usr-switch-a' };
    const userB = { id: 'usr-switch-b' };

    mockGetSession.mockResolvedValue({
      data: { session: { user: userA } as Session },
      error: null,
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === 'profiles') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn((_col: string, id: string) => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { id, display_name: id === 'usr-switch-a' ? 'Alice' : 'Bob' },
                error: null,
              }),
            })),
          }),
        };
      }
      return {};
    });

    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockImplementation(async (_client, uid) => {
      if (uid === 'usr-switch-a') {
        return {
          groups: [
            {
              id: 'grp-a-secret',
              name: "User A's Secret Group",
              memberCount: 1,
              direction: 'receive',
              amountInr: 0,
              lastRideLabel: '',
            },
          ],
          members: [
            {
              id: 'mem-a-1',
              groupId: 'grp-a-secret',
              name: 'Alice',
              isCurrentUser: true,
              direction: 'settled',
              amountInr: 0,
            },
          ],
        };
      }
      return { groups: [], members: [] };
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // User A sees their group
    await waitFor(() => {
      expect(screen.getByText("User A's Secret Group")).toBeInTheDocument();
    });

    // User A signs out
    await act(async () => {
      authStateCallback?.('SIGNED_OUT', null);
    });

    // Unauthenticated: User A's secret group must not be in the DOM
    expect(screen.queryByText("User A's Secret Group")).toBeNull();

    // User B signs in
    await act(async () => {
      authStateCallback?.('SIGNED_IN', { user: userB } as Session);
    });

    // User B enters: User A's secret group must NEVER appear
    expect(screen.queryByText("User A's Secret Group")).toBeNull();
  });

  it('admits returning Google user cleanly on OAuth callback and strips URL params without duplicate profile notice', async () => {
    const googleUser = {
      id: 'usr-google-returning',
      email: 'student@gmail.com',
      app_metadata: { provider: 'google', providers: ['google'] },
    };
    window.sessionStorage.setItem(
      'bharde_pending_google_signin',
      JSON.stringify({ startedAt: Date.now() }),
    );

    vi.stubGlobal('location', {
      ...window.location,
      search: '?code=pkce-google-code',
      hash: '',
      pathname: '/',
      origin: 'http://localhost:5173',
    });
    const replaceStateSpy = vi
      .spyOn(window.history, 'replaceState')
      .mockImplementation(() => {});

    mockGetSession.mockResolvedValue({
      data: { session: { user: googleUser } as Session },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-google-returning', display_name: 'Shubham' },
            error: null,
          }),
        }),
      }),
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
      expect(replaceStateSpy).toHaveBeenCalledWith(window.history.state, '', '/');
    });
    expect(screen.queryByText(/google account linked successfully/i)).toBeNull();
    expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
  });

  it('shows dismissible cancellation banner on Sign In screen when Google OAuth is cancelled', async () => {
    window.sessionStorage.setItem(
      'bharde_pending_google_signin',
      JSON.stringify({ startedAt: Date.now() }),
    );
    vi.stubGlobal('location', {
      ...window.location,
      search: '?error=access_denied&error_description=User+denied+access',
      hash: '',
      pathname: '/',
      origin: 'http://localhost:5173',
    });
    vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});

    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent('Google sign-in was cancelled.');
    });

    fireEvent.click(screen.getByRole('button', { name: /dismiss notice/i }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('returns cleanly to Google Sign In screen on logout', async () => {
    const googleUser = { id: 'usr-google-logout', email: 'student@gmail.com' };
    mockGetSession.mockResolvedValue({
      data: { session: { user: googleUser } as Session },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-google-logout', display_name: 'Shubham' },
            error: null,
          }),
        }),
      }),
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
    });

    await act(async () => {
      authStateCallback?.('SIGNED_OUT', null);
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /continue with google/i })).toBeInTheDocument();
    });
  });

  it('provisions first-time Google user into app when trigger sets display_name from Google metadata', async () => {
    const firstTimeGoogleUser = {
      id: 'usr-google-first',
      email: 'newstudent@gmail.com',
      app_metadata: { provider: 'google', providers: ['google'] },
      user_metadata: { name: 'Shubham Kindlekar' },
    };
    window.sessionStorage.setItem(
      'bharde_pending_google_signin',
      JSON.stringify({ startedAt: Date.now() }),
    );
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });

    const maybeSingle = vi.fn().mockResolvedValue({
      data: { id: 'usr-google-first', display_name: 'Shubham Kindlekar' },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({ maybeSingle }),
      }),
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /continue with google/i })).toBeInTheDocument();
    });

    await act(async () => {
      authStateCallback?.('SIGNED_IN', { user: firstTimeGoogleUser } as unknown as Session);
    });

    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
    });
    expect(maybeSingle).toHaveBeenCalledTimes(1);
  });

  it('persists Google authenticated session across application remount/refresh', async () => {
    const googleUser = {
      id: 'usr-google-persist',
      email: 'persist@gmail.com',
      app_metadata: { provider: 'google', providers: ['google'] },
    };
    mockGetSession.mockResolvedValue({
      data: { session: { user: googleUser } as Session },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'usr-google-persist', display_name: 'Shubham' },
            error: null,
          }),
        }),
      }),
    });

    const { unmount } = render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
    });
    unmount();

    // Simulate page reload: fresh AuthProvider calls getSession() again
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/your groups/i)).toBeInTheDocument();
    });
    expect(mockGetSession).toHaveBeenCalledTimes(2);
  });
});
