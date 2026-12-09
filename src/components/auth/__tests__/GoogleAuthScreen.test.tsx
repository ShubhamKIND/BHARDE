/**
 * @vitest-environment jsdom
 *
 * BHARDE — GoogleAuthScreen Component Tests
 *
 * Verifies:
 * - Google OAuth is the sole login option on the sign-in screen.
 * - Mobile number input, +91 country code, OTP section, and Send OTP button are completely absent.
 * - Reads VITE_PUBLIC_APP_URL for deployed OAuth redirects and never falls back to localhost when deployed.
 * - Prevents duplicate Google OAuth requests while in progress.
 * - Handles provider disabled, network failure, bfcache restore, and iframe popup postMessage flows cleanly.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoogleAuthScreen } from '../GoogleAuthScreen';

// ---- Mocks ----------------------------------------------------------------

const mockSignInWithOAuth = vi.fn();
const mockSetSession = vi.fn();
const mockIsNativePlatform = vi.fn(() => false);
const mockGetPlatform = vi.fn(() => 'web');
const mockBrowserOpen = vi.fn();
const mockBrowserRemove = vi.fn().mockResolvedValue(undefined);
let registeredBrowserFinishedListener: (() => void) | null = null;
const mockBrowserAddListener = vi.fn(
  async (_eventName: string, listener: () => void) => {
    registeredBrowserFinishedListener = listener;
    return { remove: mockBrowserRemove };
  },
);

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mockIsNativePlatform(),
    getPlatform: () => mockGetPlatform(),
  },
}));

vi.mock('@capacitor/browser', () => ({
  Browser: {
    open: (opts: { url: string }) => mockBrowserOpen(opts),
    addListener: (eventName: string, listener: () => void) =>
      mockBrowserAddListener(eventName, listener),
  },
}));

vi.mock('../../../lib/supabase', () => ({
  supabase: {
    auth: {
      signInWithOAuth: (...args: unknown[]) => mockSignInWithOAuth(...args),
      setSession: (...args: unknown[]) => mockSetSession(...args),
    },
  },
}));

// ---- Helpers ---------------------------------------------------------------

function clickGoogleSignIn() {
  fireEvent.click(screen.getByRole('button', { name: /continue with google/i }));
}

// ---- Suite -----------------------------------------------------------------

describe('GoogleAuthScreen', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    mockIsNativePlatform.mockReturnValue(false);
    mockGetPlatform.mockReturnValue('web');
    mockBrowserOpen.mockResolvedValue(undefined);
    registeredBrowserFinishedListener = null;
  });

  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it('renders BHARDE branding, Sign in heading, required description, and Continue with Google button only', () => {
    render(<GoogleAuthScreen />);

    expect(screen.getByText('BHARDE.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    expect(
      screen.getByText('Continue with your Google account.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/no mobile number required/i)).toBeNull();
    expect(screen.getByRole('button', { name: /continue with google/i })).toBeInTheDocument();

    // Phone OTP UI must be completely absent
    expect(screen.queryByLabelText(/mobile number/i)).toBeNull();
    expect(screen.queryByLabelText(/one-time code/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /send otp/i })).toBeNull();
    expect(screen.queryByText(/\+91/)).toBeNull();
    expect(screen.queryByText(/optional mobile otp/i)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('uses configured VITE_PUBLIC_APP_URL for redirectTo and never redirects to localhost when deployed', async () => {
    const deployedUrl = 'https://ais-pre-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app';
    vi.stubEnv('VITE_PUBLIC_APP_URL', deployedUrl);
    mockSignInWithOAuth.mockReturnValue(new Promise(() => {}));

    render(<GoogleAuthScreen />);
    clickGoogleSignIn();

    await waitFor(() => {
      expect(mockSignInWithOAuth).toHaveBeenCalledWith({
        provider: 'google',
        options: { redirectTo: deployedUrl },
      });
    });
    expect(window.sessionStorage.getItem('bharde_pending_google_signin')).not.toBeNull();
  });

  it('calls signInWithOAuth with window.location.origin when VITE_PUBLIC_APP_URL is unset', async () => {
    vi.stubEnv('VITE_PUBLIC_APP_URL', '');
    mockSignInWithOAuth.mockReturnValue(new Promise(() => {}));
    render(<GoogleAuthScreen />);

    clickGoogleSignIn();

    await waitFor(() => {
      expect(mockSignInWithOAuth).toHaveBeenCalledWith({
        provider: 'google',
        options: { redirectTo: window.location.origin },
      });
    });
  });

  it('prevents duplicate Google OAuth requests while sign-in is in progress', async () => {
    mockSignInWithOAuth.mockReturnValue(new Promise(() => {}));
    render(<GoogleAuthScreen />);

    const googleBtn = screen.getByRole('button', { name: /continue with google/i });
    fireEvent.click(googleBtn);
    fireEvent.click(googleBtn);
    fireEvent.click(googleBtn);

    await waitFor(() => {
      expect(screen.getByText(/redirecting to google/i)).toBeInTheDocument();
    });
    expect(mockSignInWithOAuth).toHaveBeenCalledTimes(1);
    expect(googleBtn).toBeDisabled();
  });

  it('shows clear configuration error and clears pending marker when provider is not enabled', async () => {
    mockSignInWithOAuth.mockResolvedValue({
      data: { provider: 'google', url: null },
      error: {
        code: 'validation_failed',
        message: 'Unsupported provider: provider is not enabled',
      },
    });
    render(<GoogleAuthScreen />);

    clickGoogleSignIn();

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        /google sign-in is not enabled on the supabase project/i,
      );
    });
    expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
    expect(screen.getByRole('button', { name: /continue with google/i })).toBeEnabled();
  });

  it('handles missing Supabase backend configuration gracefully', async () => {
    mockSignInWithOAuth.mockResolvedValue({
      data: { provider: 'google', url: null },
      error: {
        message: 'Google OAuth sign-in requires a configured Supabase backend.',
      },
    });
    render(<GoogleAuthScreen />);

    clickGoogleSignIn();

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        /google sign-in is not enabled on the supabase project/i,
      );
    });
  });

  it('prevents redirecting away to raw error JSON when Supabase /auth/v1/settings reports google disabled', async () => {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://kofhqrljewzcplsmetdn.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-test-key');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ external: { google: false } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(<GoogleAuthScreen />);
    clickGoogleSignIn();

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        /google sign-in is not enabled on the supabase project/i,
      );
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/settings',
      expect.objectContaining({ headers: { apikey: 'anon-test-key' } }),
    );
    expect(mockSignInWithOAuth).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it('shows network error when signInWithOAuth rejects', async () => {
    mockSignInWithOAuth.mockRejectedValue(new Error('failed to fetch'));
    render(<GoogleAuthScreen />);

    clickGoogleSignIn();

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/network error/i);
    });
    expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
  });

  it('resets redirecting state on bfcache pageshow restore', async () => {
    mockSignInWithOAuth.mockReturnValue(new Promise(() => {}));
    render(<GoogleAuthScreen />);

    clickGoogleSignIn();
    await waitFor(() => {
      expect(screen.getByText(/redirecting to google/i)).toBeInTheDocument();
    });

    const pageShowEvent = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageShowEvent, 'persisted', { value: true });
    fireEvent(window, pageShowEvent);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /continue with google/i })).toBeEnabled();
    });
    expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
  });

  it('renders touch-friendly Continue with Google button on 360px mobile viewport', () => {
    vi.stubGlobal('innerWidth', 360);
    render(<GoogleAuthScreen />);
    const googleBtn = screen.getByRole('button', { name: /continue with google/i });
    expect(googleBtn.className).toContain('min-h-12');
    expect(googleBtn.className).toContain('w-full');
    vi.unstubAllGlobals();
  });

  describe('when embedded inside an iframe (e.g. AI Studio preview)', () => {
    const originalTopDescriptor = Object.getOwnPropertyDescriptor(window, 'top');

    afterEach(() => {
      if (originalTopDescriptor) {
        Object.defineProperty(window, 'top', originalTopDescriptor);
      }
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    function simulateIframe() {
      Object.defineProperty(window, 'top', {
        configurable: true,
        value: {},
      });
    }

    it('opens Google OAuth in a popup with skipBrowserRedirect and syncs session from redirectOrigin postMessage', async () => {
      simulateIframe();
      const deployedUrl = 'https://ais-pre-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app';
      vi.stubEnv('VITE_PUBLIC_APP_URL', deployedUrl);

      const oauthUrl = 'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/authorize?provider=google';
      mockSignInWithOAuth.mockResolvedValue({
        data: { provider: 'google', url: oauthUrl },
        error: null,
      });
      mockSetSession.mockResolvedValue({ data: { session: {} }, error: null });

      const mockPopup = { closed: false } as unknown as Window;
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(mockPopup);

      render(<GoogleAuthScreen />);
      clickGoogleSignIn();

      await waitFor(() => {
        expect(mockSignInWithOAuth).toHaveBeenCalledWith({
          provider: 'google',
          options: {
            redirectTo: deployedUrl,
            skipBrowserRedirect: true,
          },
        });
        expect(openSpy).toHaveBeenCalledWith(
          oauthUrl,
          'bharde_google_oauth',
          'width=520,height=660',
        );
      });

      // Mismatched origin must be ignored
      const wrongOriginEvent = new MessageEvent('message', {
        origin: 'https://evil.example',
        data: {
          type: 'BHARDE_OAUTH_SESSION',
          access_token: 'evil-at',
          refresh_token: 'evil-rt',
        },
      });
      Object.defineProperty(wrongOriginEvent, 'source', { value: mockPopup });
      window.dispatchEvent(wrongOriginEvent);
      expect(mockSetSession).not.toHaveBeenCalled();

      // Wrong source must also be ignored
      const wrongSourceEvent = new MessageEvent('message', {
        origin: deployedUrl,
        data: {
          type: 'BHARDE_OAUTH_SESSION',
          access_token: 'wrong-at',
          refresh_token: 'wrong-rt',
        },
      });
      Object.defineProperty(wrongSourceEvent, 'source', { value: {} });
      window.dispatchEvent(wrongSourceEvent);
      expect(mockSetSession).not.toHaveBeenCalled();

      // Valid message from popup at deployed redirectOrigin restores session
      const validEvent = new MessageEvent('message', {
        origin: deployedUrl,
        data: {
          type: 'BHARDE_OAUTH_SESSION',
          access_token: 'valid-at',
          refresh_token: 'valid-rt',
        },
      });
      Object.defineProperty(validEvent, 'source', { value: mockPopup });
      window.dispatchEvent(validEvent);

      await waitFor(() => {
        expect(mockSetSession).toHaveBeenCalledWith({
          access_token: 'valid-at',
          refresh_token: 'valid-rt',
        });
        expect(screen.getByRole('button', { name: /continue with google/i })).toBeEnabled();
      });
      expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
    });

    it('shows error when popup is blocked by browser', async () => {
      simulateIframe();
      mockSignInWithOAuth.mockResolvedValue({
        data: {
          provider: 'google',
          url: 'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/authorize?provider=google',
        },
        error: null,
      });
      vi.spyOn(window, 'open').mockReturnValue(null);

      render(<GoogleAuthScreen />);
      clickGoogleSignIn();

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/pop-up was blocked/i);
      });
      expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
      expect(screen.getByRole('button', { name: /continue with google/i })).toBeEnabled();
    });

    it('shows error from popup BHARDE_OAUTH_ERROR message', async () => {
      simulateIframe();
      mockSignInWithOAuth.mockResolvedValue({
        data: {
          provider: 'google',
          url: 'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/authorize?provider=google',
        },
        error: null,
      });
      const mockPopup = { closed: false } as unknown as Window;
      vi.spyOn(window, 'open').mockReturnValue(mockPopup);

      render(<GoogleAuthScreen />);
      clickGoogleSignIn();

      await waitFor(() => {
        expect(window.open).toHaveBeenCalled();
      });

      const errorEvent = new MessageEvent('message', {
        origin: window.location.origin,
        data: {
          type: 'BHARDE_OAUTH_ERROR',
          message: 'Google sign-in was cancelled.',
        },
      });
      Object.defineProperty(errorEvent, 'source', { value: mockPopup });
      window.dispatchEvent(errorEvent);

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent('Google sign-in was cancelled.');
      });
      expect(screen.getByRole('button', { name: /continue with google/i })).toBeEnabled();
    });

    it('rejects non-http(s) OAuth redirect URLs before opening popup', async () => {
      simulateIframe();
      mockSignInWithOAuth.mockResolvedValue({
        data: { provider: 'google', url: 'javascript:alert(1)' },
        error: null,
      });
      const openSpy = vi.spyOn(window, 'open');

      render(<GoogleAuthScreen />);
      clickGoogleSignIn();

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/invalid oauth redirect url/i);
      });
      expect(openSpy).not.toHaveBeenCalled();
    });

    it('resets loading state if user closes popup window manually', async () => {
      simulateIframe();
      mockSignInWithOAuth.mockResolvedValue({
        data: {
          provider: 'google',
          url: 'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/authorize?provider=google',
        },
        error: null,
      });
      const mockPopup = { closed: false };
      vi.spyOn(window, 'open').mockReturnValue(mockPopup as unknown as Window);

      render(<GoogleAuthScreen />);
      clickGoogleSignIn();

      await waitFor(() => {
        expect(screen.getByText(/redirecting to google/i)).toBeInTheDocument();
      });

      mockPopup.closed = true;

      await waitFor(
        () => {
          expect(screen.getByRole('button', { name: /continue with google/i })).toBeEnabled();
        },
        { timeout: 1500 },
      );
      expect(window.sessionStorage.getItem('bharde_pending_google_signin')).toBeNull();
    });
  });

  describe('on native Capacitor Android', () => {
    beforeEach(() => {
      mockIsNativePlatform.mockReturnValue(true);
      mockGetPlatform.mockReturnValue('android');
    });

    it('uses skipBrowserRedirect with native callback URI and opens Browser.open', async () => {
      const oauthUrl = 'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/authorize?provider=google';
      mockSignInWithOAuth.mockResolvedValue({
        data: { provider: 'google', url: oauthUrl },
        error: null,
      });

      render(<GoogleAuthScreen />);
      clickGoogleSignIn();

      await waitFor(() => {
        expect(mockSignInWithOAuth).toHaveBeenCalledWith({
          provider: 'google',
          options: {
            redirectTo: 'com.bharde.app://auth/callback',
            skipBrowserRedirect: true,
          },
        });
        expect(mockBrowserOpen).toHaveBeenCalledWith({ url: oauthUrl });
      });
    });

    it('rejects non-http(s) authorization URLs before calling Browser.open', async () => {
      mockSignInWithOAuth.mockResolvedValue({
        data: { provider: 'google', url: 'javascript:alert(1)' },
        error: null,
      });

      render(<GoogleAuthScreen />);
      clickGoogleSignIn();

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/invalid oauth redirect url/i);
      });
      expect(mockBrowserOpen).not.toHaveBeenCalled();
    });

    it('resets loading state when native browser is dismissed via browserFinished', async () => {
      const oauthUrl = 'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/authorize?provider=google';
      mockSignInWithOAuth.mockResolvedValue({
        data: { provider: 'google', url: oauthUrl },
        error: null,
      });

      render(<GoogleAuthScreen />);
      clickGoogleSignIn();

      await waitFor(() => {
        expect(mockBrowserOpen).toHaveBeenCalledWith({ url: oauthUrl });
        expect(screen.getByText(/redirecting to google/i)).toBeInTheDocument();
      });

      registeredBrowserFinishedListener?.();

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /continue with google/i })).toBeEnabled();
      });
      expect(mockBrowserRemove).toHaveBeenCalledTimes(1);
    });
  });
});
