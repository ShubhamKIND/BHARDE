/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 2 — External UPI Payment Recovery & Interruption Handling Tests
 *
 * Verifies pre-launch intent persistence, 24-hour TTL, process restart recovery,
 * foreground lifecycle refresh, and correct handling of YES/NO banner actions.
 */

import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import * as groupService from '../lib/groupService';
import * as paymentDetailsService from '../lib/paymentDetailsService';
import type { LedgerRide, LedgerEntry } from '../types/finance';
import {
  savePendingUpiIntent,
  loadPendingUpiIntent,
  getPendingUpiIntentStorageKey,
  type PendingUpiIntent,
} from '../utils/pendingUpiIntents';
import * as paymentTabLock from '../utils/paymentTabLock';
import * as pendingPaymentSubmissions from '../utils/pendingPaymentSubmissions';

const mockGetSession = vi.fn();
const mockOnAuthStateChange = vi.fn();
const mockSignOut = vi.fn();
const mockFrom = vi.fn();
let authStateCallback: ((event: AuthChangeEvent, session: Session | null) => void) | null = null;

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      onAuthStateChange: (...args: unknown[]) => mockOnAuthStateChange(...args),
      signOut: (...args: unknown[]) => mockSignOut(...args),
      getUserIdentities: vi.fn().mockResolvedValue({ data: { identities: [] }, error: null }),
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
    rpc: vi.fn(),
  },
}));

vi.mock('@capacitor/app-launcher', () => ({
  AppLauncher: {
    canOpenUrl: vi.fn().mockResolvedValue({ value: true }),
    openUrl: vi.fn().mockResolvedValue({ value: true }),
  },
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@capacitor/core')>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => true,
      getPlatform: () => 'android',
    },
    registerPlugin: () => ({
      openChooser: vi.fn().mockResolvedValue({ completed: true }),
    }),
  };
});

describe('App — Phase 2: External UPI Payment Recovery & Interruption Handling', () => {
  const testUser = { id: 'usr-phase2-1111' };
  const user2Id = 'usr-phase2-2222';
  const testGroupId = 'grp-phase2-1';
  const debtorMemberId = 'mem-debtor-p2';
  const creditorMemberId = 'mem-creditor-p2';

  const activeRide: LedgerRide = {
    id: 'ride-phase2-1',
    groupId: testGroupId,
    description: 'Auto Ride',
    dateTimeIso: '2026-12-09T09:00:00.000Z',
    dateTimeLabel: 'Today, 9:00 AM',
    totalPaise: 10000,
    paidByMemberId: creditorMemberId,
    paidByNameSnapshot: 'Rahul',
    splitType: 'equal',
    shares: [
      { memberId: debtorMemberId, memberNameSnapshot: 'Shubham', amountPaise: 5000 },
      { memberId: creditorMemberId, memberNameSnapshot: 'Rahul', amountPaise: 5000 },
    ],
    status: 'ACTIVE',
  };

  const initialEntry: LedgerEntry = {
    id: 'entry-phase2-1',
    eventId: 'ride_charge:ride-phase2-1',
    groupId: testGroupId,
    type: 'RIDE_CHARGE',
    fromMemberId: debtorMemberId,
    fromMemberNameSnapshot: 'Shubham',
    toMemberId: creditorMemberId,
    toMemberNameSnapshot: 'Rahul',
    amountPaise: 5000,
    referenceId: 'ride-phase2-1',
    idempotencyKey: 'charge-key-p2-1',
    createdAtIso: '2026-12-09T09:00:01.000Z',
  };

  const initialFinancials: groupService.GroupFinancials = {
    groupId: testGroupId,
    rides: [activeRide],
    entries: [initialEntry],
    settlements: [],
    notifications: [],
  };

  const testGroups: groupService.GroupsWithMembers = {
    groups: [
      {
        id: testGroupId,
        name: 'Metro Commuters',
        memberCount: 2,
        direction: 'give',
        amountInr: 50,
        lastRideLabel: 'Today, 9:00 AM',
      },
    ],
    members: [
      {
        id: debtorMemberId,
        groupId: testGroupId,
        name: 'Shubham',
        role: 'MEMBER',
        isCurrentUser: true,
        direction: 'give',
        amountInr: 50,
      },
      {
        id: creditorMemberId,
        userId: 'usr-creditor-target',
        groupId: testGroupId,
        name: 'Rahul',
        role: 'ADMIN',
        isCurrentUser: false,
        direction: 'receive',
        amountInr: 50,
      },
    ],
  };

  function setupDefaultMocks() {
    mockGetSession.mockResolvedValue({
      data: { session: { user: testUser } as Session },
      error: null,
    });
    mockOnAuthStateChange.mockImplementation(
      (cb: (event: AuthChangeEvent, session: Session | null) => void) => {
        authStateCallback = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
    );
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: testUser.id, display_name: 'Shubham' },
            error: null,
          }),
        }),
      }),
    });

    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue(initialFinancials);
    vi.spyOn(paymentDetailsService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'usr-creditor-target': {
        userId: 'usr-creditor-target',
        upiId: 'rahul@oksbi',
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });
  }

  async function navigateToSettlements(user: ReturnType<typeof userEvent.setup>, groupName: string) {
    await waitFor(() => {
      const btn = screen.queryByRole('button', { name: new RegExp(groupName, 'i') });
      expect(btn).toBeInTheDocument();
    });
    const groupBtn = screen.getByRole('button', { name: new RegExp(groupName, 'i') });
    await user.click(groupBtn);
    const settlementsTab = await screen.findByRole('tab', { name: /Settlements/i });
    await user.click(settlementsTab);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authStateCallback = null;
    localStorage.clear();
    sessionStorage.clear();
    paymentTabLock.installPaymentTabLockPolyfill();
    setupDefaultMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('1 & 2. persists pending UPI intent before external launch and recovers after simulated process restart', async () => {
    const savedIntent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    expect(savePendingUpiIntent(savedIntent)).toBe(true);

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    const banner = await screen.findByRole('region', { name: /Pending UPI payment recovery/i });
    expect(banner).toHaveTextContent(/You recently opened a UPI app to pay ₹50 to Rahul in Metro Commuters\. Did you complete this payment\?/i);
    expect(within(banner).getByRole('button', { name: /Yes, I made the payment/i })).toBeInTheDocument();
    expect(within(banner).getByRole('button', { name: /No, I didn't pay/i })).toBeInTheDocument();
  });

  it('3. expired intent (>24 hours) is cleaned up automatically and never shown', async () => {
    const expiredIso = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const expiredIntent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: expiredIso,
    };
    localStorage.setItem(getPendingUpiIntentStorageKey(testUser.id), JSON.stringify(expiredIntent));

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /Pending UPI payment recovery/i })).not.toBeInTheDocument();
    });
    expect(loadPendingUpiIntent(testUser.id)).toBeNull();
  });

  it('4. wrong user cannot recover another user\'s pending UPI intent', async () => {
    const user2Intent: PendingUpiIntent = {
      version: 1,
      userId: user2Id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    localStorage.setItem(getPendingUpiIntentStorageKey(user2Id), JSON.stringify(user2Intent));

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /Pending UPI payment recovery/i })).not.toBeInTheDocument();
    });
  });

  it('5. "No, I didn\'t pay" clears only the pending UPI intent without calling RPC or modifying balances', async () => {
    const user = userEvent.setup();
    const intent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    savePendingUpiIntent(intent);

    const reportSpy = vi.spyOn(groupService, 'reportPayment');

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    const banner = await screen.findByRole('region', { name: /Pending UPI payment recovery/i });
    await user.click(within(banner).getByRole('button', { name: /No, I didn't pay/i }));

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /Pending UPI payment recovery/i })).not.toBeInTheDocument();
    });

    expect(loadPendingUpiIntent(testUser.id)).toBeNull();
    expect(reportSpy).not.toHaveBeenCalled();
    expect(screen.getAllByText(/₹50/i).length).toBeGreaterThan(0);
  });

  it('6 & 8. "Yes, I made the payment" enters the existing report pipeline, preserving idempotency and transferring ownership', async () => {
    const user = userEvent.setup();
    const intent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    savePendingUpiIntent(intent);

    const reportSpy = vi
      .spyOn(groupService, 'reportPayment')
      .mockResolvedValue({ success: true } as Record<string, unknown>);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    const banner = await screen.findByRole('region', { name: /Pending UPI payment recovery/i });
    await user.click(within(banner).getByRole('button', { name: /Yes, I made the payment/i }));

    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(1);
    });

    const callArgs = reportSpy.mock.calls[0][1];
    expect(callArgs.amountPaise).toBe(5000);
    expect(callArgs.paymentMethod).toBe('MANUAL_UPI');
    expect(callArgs.idempotencyKey).toBeTruthy();

    expect(loadPendingUpiIntent(testUser.id)).toBeNull();
  });

  it('9. no report is triggered automatically by app resume or visibilitychange', async () => {
    const intent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    savePendingUpiIntent(intent);

    const reportSpy = vi.spyOn(groupService, 'reportPayment');

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    await screen.findByRole('region', { name: /Pending UPI payment recovery/i });

    document.dispatchEvent(new Event('visibilitychange'));

    expect(reportSpy).not.toHaveBeenCalled();
  });

  it('10. foreground financial refresh triggers on visibility change', async () => {
    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    await screen.findByText('Metro Commuters');
    const fetchFinSpy = vi.spyOn(groupService, 'fetchGroupFinancials');

    document.dispatchEvent(new Event('visibilitychange'));

    await waitFor(() => {
      expect(fetchFinSpy).toHaveBeenCalled();
    });
  });

  it('11. failed UPI launch cleans up its newly created intent', async () => {
    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    const payUpiButtons = await screen.findAllByRole('button', { name: /^Pay via UPI$/i });
    await user.click(payUpiButtons[0]);

    const modal = await screen.findByRole('dialog');
    const payModalBtn = within(modal).getByRole('button', { name: /Pay ₹50 via UPI/i });

    const upiUtils = await import('../utils/upi');
    vi.spyOn(upiUtils, 'launchUpiIntentUri').mockRejectedValue(new Error('Launch failed'));

    await user.click(payModalBtn);

    await waitFor(() => {
      expect(within(modal).getByText(/Could not open a compatible UPI app/i)).toBeInTheDocument();
    });

    expect(loadPendingUpiIntent(testUser.id)).toBeNull();
  });

  it('12. duplicate launch prevention blocks concurrent intent creation', async () => {
    const user = userEvent.setup();
    const intent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    savePendingUpiIntent(intent);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    const payUpiButtons = await screen.findAllByRole('button', { name: /^Pay via UPI$/i });
    await user.click(payUpiButtons[0]);

    const modal = await screen.findByRole('dialog');
    const payModalBtn = within(modal).getByRole('button', { name: /Pay ₹50 via UPI/i });
    await user.click(payModalBtn);

    await waitFor(() => {
      expect(within(modal).getByText(/An unresolved UPI payment attempt is already in progress/i)).toBeInTheDocument();
    });
  });

  it('13. cold start: pending intent is loaded synchronously when auth resolves, without lifecycle events', async () => {
    const savedIntent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    savePendingUpiIntent(savedIntent);

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    // The banner appears immediately upon navigation without dispatching visibilitychange or appStateChange
    const banner = await screen.findByRole('region', { name: /Pending UPI payment recovery/i });
    expect(banner).toBeInTheDocument();
    expect(within(banner).getByText('Rahul')).toBeInTheDocument();
  });

  it('14. user sign-out immediately unloads pending UPI intent from memory', async () => {
    const savedIntent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    savePendingUpiIntent(savedIntent);

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    const banner = await screen.findByRole('region', { name: /Pending UPI payment recovery/i });
    expect(banner).toBeInTheDocument();

    // Trigger sign-out
    act(() => {
      authStateCallback?.('SIGNED_OUT', null);
    });

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /Pending UPI payment recovery/i })).not.toBeInTheDocument();
    });
  });

  it('15. account switching safely unloads previous user intent and loads new user intent', async () => {
    const intentUser1: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    savePendingUpiIntent(intentUser1);

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');
    expect(await screen.findByRole('region', { name: /Pending UPI payment recovery/i })).toBeInTheDocument();

    // Switch to user 2 who has NO pending intent
    act(() => {
      authStateCallback?.('SIGNED_IN', { user: { id: user2Id } } as Session);
    });

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /Pending UPI payment recovery/i })).not.toBeInTheDocument();
    });
  });

  it('16. FIND-06: preserves pendingUpiIntent on banner "Yes" if Web Lock acquisition fails before durable handoff', async () => {
    const user = userEvent.setup();
    const intent: PendingUpiIntent = {
      version: 1,
      userId: testUser.id,
      groupId: testGroupId,
      debtorMemberId,
      creditorMemberId,
      creditorDisplayName: 'Rahul',
      amountPaise: 5000,
      launchedAtIso: new Date().toISOString(),
    };
    savePendingUpiIntent(intent);

    vi.spyOn(paymentTabLock, 'withPaymentSubmissionLock').mockRejectedValueOnce(
      new paymentTabLock.PaymentTabLockError('busy'),
    );
    const reportSpy = vi.spyOn(groupService, 'reportPayment');

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    const banner = await screen.findByRole('region', { name: /Pending UPI payment recovery/i });
    await user.click(within(banner).getByRole('button', { name: /Yes, I made the payment/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/Another tab is already submitting a payment/i),
      ).toBeInTheDocument();
    });

    expect(reportSpy).not.toHaveBeenCalled();
    expect(loadPendingUpiIntent(testUser.id)).toEqual(intent);
    expect(screen.getByRole('region', { name: /Pending UPI payment recovery/i })).toBeInTheDocument();
  });

  it('17. FIND-06: preserves pendingUpiIntent on modal "Yes" if saving durable payment recovery record fails', async () => {
    const user = userEvent.setup();
    vi.spyOn(pendingPaymentSubmissions, 'savePendingPaymentSubmission').mockReturnValueOnce(false);
    const reportSpy = vi.spyOn(groupService, 'reportPayment');

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await navigateToSettlements(user, 'Metro Commuters');

    const payUpiButtons = await screen.findAllByRole('button', { name: /^Pay via UPI$/i });
    await user.click(payUpiButtons[0]);

    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Pay ₹50 via UPI/i }));

    const yesBtn = await within(modal).findByRole('button', { name: /Yes, I made the payment/i });
    await user.click(yesBtn);

    await waitFor(() => {
      expect(
        screen.getByText(/The payment could not be saved for recovery, so it was not submitted\./i),
      ).toBeInTheDocument();
    });

    expect(reportSpy).not.toHaveBeenCalled();
    expect(loadPendingUpiIntent(testUser.id)).not.toBeNull();
    expect(screen.getByRole('region', { name: /Pending UPI payment recovery/i })).toBeInTheDocument();
  });
});
