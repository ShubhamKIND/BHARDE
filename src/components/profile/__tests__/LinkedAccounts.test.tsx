/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.4 — LinkedAccounts Component Tests
 *
 * Verifies:
 * - Phone-only state renders "Add Google Account" button.
 * - Phone + Google linked state hides the "Add Google Account" button.
 * - Missing session blocks linking attempt.
 * - Successful link initiation passes correct arguments to linkIdentity.
 * - Duplicate link attempts are prevented while in progress.
 * - SDK synchronous errors produce readable failure messages.
 * - Identity-already-linked conflict produces a clear no-merge message.
 * - Loading state is shown while fetching identities.
 * - Identity fetch failure shows retry option.
 *
 * NOTE: These tests use mocked Supabase Auth. They verify frontend behaviour
 * and argument correctness only. They do NOT prove a real Google OAuth exchange.
 */
import '@testing-library/jest-dom/vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinkedAccounts } from '../LinkedAccounts';

// ---- Mocks ------------------------------------------------------------------

const mockGetUserIdentities = vi.fn();
const mockLinkIdentity = vi.fn();
const mockMarkPendingGoogleLink = vi.fn(() => 'link-attempt-1');
const mockClearPendingGoogleLink = vi.fn();
const mockClearPendingGoogleLinkIfIdle = vi.fn();
const mockIsNativeAndroidPlatform = vi.fn(() => false);
const mockIsApprovedPopupRelayOrigin = vi.fn(
  (origin: string) =>
    origin === 'https://bharde.ai.studio' ||
    origin.startsWith('http://localhost') ||
    origin.startsWith('http://127.0.0.1'),
);
const mockBrowserOpen = vi.fn();
const mockBrowserRemove = vi.fn().mockResolvedValue(undefined);
let registeredBrowserFinishedListener: (() => void) | null = null;
const mockBrowserAddListener = vi.fn(
  async (_eventName: string, listener: () => void) => {
    registeredBrowserFinishedListener = listener;
    return { remove: mockBrowserRemove };
  },
);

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
      getUserIdentities: (...args: unknown[]) => mockGetUserIdentities(...args),
      linkIdentity: (...args: unknown[]) => mockLinkIdentity(...args),
    },
  },
}));

vi.mock('../../../hooks/useOAuthReturn', () => ({
  buildOAuthRedirectUrl: () =>
    mockIsNativeAndroidPlatform() ? 'com.bharde.app://auth/callback' : window.location.origin,
  isNativeAndroidPlatform: () => mockIsNativeAndroidPlatform(),
  isApprovedPopupRelayOrigin: (origin: string) => mockIsApprovedPopupRelayOrigin(origin),
  OAUTH_LINK_UPDATED_EVENT: 'bharde:oauth-link-updated',
  markPendingGoogleLink: (...args: unknown[]) => mockMarkPendingGoogleLink(...args),
  clearPendingGoogleLink: (...args: unknown[]) => mockClearPendingGoogleLink(...args),
  clearPendingGoogleLinkIfIdle: (...args: unknown[]) => mockClearPendingGoogleLinkIfIdle(...args),
}));

// ---- Helpers ----------------------------------------------------------------

const TEST_USER_ID = 'usr-link-test-01';

function phoneIdentity() {
  return { provider: 'phone', identity_id: 'id-phone' };
}
function googleIdentity() {
  return { provider: 'google', identity_id: 'id-google' };
}

function mockIdentities(providers: ReturnType<typeof phoneIdentity>[]) {
  mockGetUserIdentities.mockResolvedValue({
    data: { identities: providers },
    error: null,
  });
}

function renderLinkedAccounts(userId: string | null = TEST_USER_ID) {
  render(<LinkedAccounts userId={userId} />);
}

// ---- Suite ------------------------------------------------------------------

describe('LinkedAccounts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsNativeAndroidPlatform.mockReturnValue(false);
    mockBrowserOpen.mockResolvedValue(undefined);
    registeredBrowserFinishedListener = null;
  });

  afterEach(() => {
    cleanup();
  });

  // ── Loading state ──────────────────────────────────────────────────────────

  it('shows a loading indicator while fetching identities', () => {
    // Never resolves during this test
    mockGetUserIdentities.mockReturnValue(new Promise(() => {}));
    renderLinkedAccounts();
    expect(screen.getByText(/loading linked accounts/i)).toBeInTheDocument();
  });

  // ── Phone only → Add Google button visible ─────────────────────────────────

  it('shows "Add Google Account" button when only phone is linked', async () => {
    mockIdentities([phoneIdentity()]);
    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /add google account/i })).toBeInTheDocument();
    });
    // Google row shows "Not linked"
    expect(screen.getByText('Not linked')).toBeInTheDocument();
  });

  // ── Phone + Google linked → button hidden ──────────────────────────────────

  it('hides "Add Google Account" button when Google is already linked', async () => {
    mockIdentities([phoneIdentity(), googleIdentity()]);
    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /add google account/i })).toBeNull();
    });
    // Both should show "Linked"
    const linkedLabels = screen.getAllByText('Linked');
    expect(linkedLabels).toHaveLength(2);
  });

  // ── Google only → unlinked phone row is omitted ────────────────────────────

  it('omits the Phone row and optional label when phone is not linked', async () => {
    mockIdentities([googleIdentity()]);
    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.getByText('Google')).toBeInTheDocument();
    });

    // Unlinked phone row, 'Optional · Not required', and 'Optional' badge should not be present
    expect(screen.queryByText('Phone')).toBeNull();
    expect(screen.queryByText(/optional/i)).toBeNull();
    // Only Google should show 'Linked'
    expect(screen.getAllByText('Linked')).toHaveLength(1);
  });

  // ── Missing session → linking blocked ─────────────────────────────────────

  it('shows an error and does not call linkIdentity when userId is null', async () => {
    mockIdentities([phoneIdentity()]);
    renderLinkedAccounts(null);

    // The button should be disabled when userId is null
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: /add google account/i });
      expect(btn).toBeDisabled();
    });

    // Clicking a disabled button should not call linkIdentity
    fireEvent.click(screen.getByRole('button', { name: /add google account/i }));
    expect(mockLinkIdentity).not.toHaveBeenCalled();
  });

  // ── Successful link initiation → correct arguments ─────────────────────────

  it('calls linkIdentity with provider=google and correct redirectTo when button clicked', async () => {
    mockIdentities([phoneIdentity()]);
    // linkIdentity triggers a browser redirect in reality; here we simulate it hanging
    mockLinkIdentity.mockReturnValue(new Promise(() => {}));
    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /add google account/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /add google account/i }));

    await waitFor(() => {
      expect(mockMarkPendingGoogleLink).toHaveBeenCalledWith(TEST_USER_ID);
      expect(mockLinkIdentity).toHaveBeenCalledWith({
        provider: 'google',
        options: { redirectTo: window.location.origin },
      });
    });
  });

  // ── Loading state → duplicate attempts blocked ─────────────────────────────

  it('prevents duplicate link attempts while linking is in progress', async () => {
    mockIdentities([phoneIdentity()]);
    mockLinkIdentity.mockReturnValue(new Promise(() => {})); // Never resolves
    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /add google account/i })).toBeInTheDocument();
    });

    const btn = screen.getByRole('button', { name: /add google account/i });
    fireEvent.click(btn);
    fireEvent.click(btn); // Second click while in progress
    fireEvent.click(btn); // Third click

    await waitFor(() => {
      // "Linking…" state shown
      expect(screen.getByText(/linking…/i)).toBeInTheDocument();
    });

    // linkIdentity was called exactly once despite multiple clicks
    expect(mockLinkIdentity).toHaveBeenCalledTimes(1);
  });

  // ── SDK synchronous error → readable failure message ──────────────────────

  it('shows a readable error when linkIdentity returns an error synchronously', async () => {
    mockIdentities([phoneIdentity()]);
    mockLinkIdentity.mockResolvedValue({
      error: { message: 'Internal server error' },
    });
    renderLinkedAccounts();

    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: /add google account/i }));
    });

    await waitFor(() => {
      const alert = screen.getByRole('status');
      expect(alert).toHaveTextContent(/could not start google account linking/i);
      expect(mockClearPendingGoogleLink).toHaveBeenCalledTimes(1);
    });
    // No sensitive server details exposed
    expect(screen.queryByText(/internal server error/i)).toBeNull();
  });

  // ── Identity conflict → no merge, clear message ────────────────────────────

  it('shows an identity conflict message without merging accounts', async () => {
    mockIdentities([phoneIdentity()]);
    mockLinkIdentity.mockResolvedValue({
      error: { message: 'identity_already_exists: linked to another user' },
    });
    renderLinkedAccounts();

    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: /add google account/i }));
    });

    await waitFor(() => {
      const status = screen.getByRole('status');
      expect(status).toHaveTextContent(/already linked to a different bharde account/i);
      expect(status).toHaveTextContent(/no accounts were merged/i);
    });
  });

  // ── Identity fetch failure → shows retry ──────────────────────────────────

  it('shows an error and retry button when getUserIdentities fails', async () => {
    mockGetUserIdentities.mockResolvedValue({
      data: null,
      error: { message: 'Network error' },
    });
    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/could not load linked accounts/i);
      expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    });
  });

  // ── Retry reloads identities ───────────────────────────────────────────────

  it('retries identity fetch when Retry button is clicked', async () => {
    mockGetUserIdentities
      .mockResolvedValueOnce({ data: null, error: { message: 'Fail' } })
      .mockResolvedValueOnce({ data: { identities: [phoneIdentity()] }, error: null });

    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /add google account/i })).toBeInTheDocument();
    });
    expect(mockGetUserIdentities).toHaveBeenCalledTimes(2);
  });

  // ── Native Capacitor Android linking ───────────────────────────────────────

  it('uses skipBrowserRedirect with native callback URI, opens Browser.open, and resets on browserFinished', async () => {
    mockIsNativeAndroidPlatform.mockReturnValue(true);
    mockIdentities([phoneIdentity()]);
    const oauthUrl = 'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/authorize?provider=google';
    mockLinkIdentity.mockResolvedValue({
      data: { url: oauthUrl },
      error: null,
    });

    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /add google account/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /add google account/i }));

    await waitFor(() => {
      expect(mockMarkPendingGoogleLink).toHaveBeenCalledWith(TEST_USER_ID);
      expect(mockLinkIdentity).toHaveBeenCalledWith({
        provider: 'google',
        options: {
          redirectTo: 'com.bharde.app://auth/callback',
          skipBrowserRedirect: true,
        },
      });
      expect(mockBrowserOpen).toHaveBeenCalledWith({ url: oauthUrl });
      expect(screen.getByText(/linking…/i)).toBeInTheDocument();
    });

    registeredBrowserFinishedListener?.();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /add google account/i })).toBeEnabled();
    });
    expect(mockBrowserRemove).toHaveBeenCalledTimes(1);
    expect(mockClearPendingGoogleLinkIfIdle).toHaveBeenCalledWith('link-attempt-1');
  });

  it('reloads linked identities when native link completion event is dispatched', async () => {
    mockIdentities([phoneIdentity()]);
    renderLinkedAccounts();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /add google account/i })).toBeInTheDocument();
    });

    mockIdentities([phoneIdentity(), googleIdentity()]);
    window.dispatchEvent(new CustomEvent('bharde:oauth-link-updated'));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /add google account/i })).toBeNull();
    });
  });

  describe('embedded iframe popup account linking', () => {
    const originalTopDescriptor = Object.getOwnPropertyDescriptor(window, 'top');

    afterEach(() => {
      if (originalTopDescriptor) {
        Object.defineProperty(window, 'top', originalTopDescriptor);
      }
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    function simulateIframe() {
      Object.defineProperty(window, 'top', {
        configurable: true,
        value: {},
      });
    }

    it('completes popup account linking on approved origin and validates event.origin and event.source', async () => {
      simulateIframe();
      mockIdentities([phoneIdentity()]);
      const oauthUrl = 'https://kofhqrljewzcplsmetdn.supabase.co/auth/v1/authorize?provider=google';
      mockLinkIdentity.mockResolvedValue({
        data: { url: oauthUrl },
        error: null,
      });
      const mockPopup = { closed: false } as unknown as Window;
      vi.spyOn(window, 'open').mockReturnValue(mockPopup);

      renderLinkedAccounts();
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /add google account/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /add google account/i }));

      await waitFor(() => {
        expect(mockLinkIdentity).toHaveBeenCalledWith({
          provider: 'google',
          options: {
            redirectTo: window.location.origin,
            skipBrowserRedirect: true,
          },
        });
      });

      // Mismatched origin must be ignored
      const wrongOrigin = new MessageEvent('message', {
        origin: 'https://evil.example',
        data: { type: 'BHARDE_OAUTH_LINKED' },
      });
      Object.defineProperty(wrongOrigin, 'source', { value: mockPopup });
      window.dispatchEvent(wrongOrigin);
      expect(screen.queryByText(/google account linked successfully/i)).toBeNull();

      // Valid message from popup succeeds
      mockIdentities([phoneIdentity(), googleIdentity()]);
      const validEvent = new MessageEvent('message', {
        origin: window.location.origin,
        data: { type: 'BHARDE_OAUTH_LINKED' },
      });
      Object.defineProperty(validEvent, 'source', { value: mockPopup });
      window.dispatchEvent(validEvent);

      await waitFor(() => {
        expect(screen.getByRole('status')).toHaveTextContent('Google account linked successfully.');
      });
    });

    it('rejects embedded popup account linking on unapproved preview origin without calling linkIdentity', async () => {
      simulateIframe();
      mockIdentities([phoneIdentity()]);
      vi.stubGlobal('location', {
        ...window.location,
        origin: 'https://ais-pre-jlqyhltrgfnl3bt4kvanhz-1025854961148.asia-east1.run.app',
      });
      const openSpy = vi.spyOn(window, 'open');

      renderLinkedAccounts();
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /add google account/i })).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /add google account/i }));

      await waitFor(() => {
        expect(screen.getByRole('status')).toHaveTextContent(/preview frame is disabled/i);
      });
      expect(mockLinkIdentity).not.toHaveBeenCalled();
      expect(openSpy).not.toHaveBeenCalled();
    });
  });
});
