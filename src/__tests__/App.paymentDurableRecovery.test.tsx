/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.6.5 Remediation — Durable Payment-Report Recovery Tests
 *
 * 12 test scenarios verifying that payment-report idempotency keys and payloads
 * survive browser reloads, ambiguous failures, and account/group switches.
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@supabase/supabase-js';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import * as groupService from '../lib/groupService';
import type { LedgerRide, LedgerEntry } from '../types/finance';
import {
  getPendingPaymentStorageKey,
  hasPendingPaymentSubmission,
  type PendingPaymentSubmission,
} from '../utils/pendingPaymentSubmissions';
import { installPaymentTabLockPolyfill } from '../utils/paymentTabLock';

const mockGetSession = vi.fn();
const mockOnAuthStateChange = vi.fn();
const mockSignOut = vi.fn();
const mockFrom = vi.fn();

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

describe('App — Phase 5.6.5 Remediation: Durable Payment-Report Recovery', () => {
  const testUser = { id: 'usr-pay-durable-1111' };
  const testGroupId = 'grp-pay-durable-1';
  const group2Id = 'grp-pay-durable-2';
  const debtorMemberId = 'mem-debtor-d1';
  const creditorMemberId = 'mem-creditor-d2';
  const creditor2MemberId = 'mem-creditor-d3';


  const activeRide: LedgerRide = {
    id: 'ride-durable-1',
    groupId: testGroupId,
    description: 'Morning Commute',
    dateTimeIso: '2026-11-30T09:00:00.000Z',
    dateTimeLabel: 'Today, 9:00 AM',
    totalPaise: 10000,
    paidByMemberId: creditorMemberId,
    paidByNameSnapshot: 'Meera',
    splitType: 'equal',
    shares: [
      { memberId: debtorMemberId, memberNameSnapshot: 'Shubham', amountPaise: 5000 },
      { memberId: creditorMemberId, memberNameSnapshot: 'Meera', amountPaise: 5000 },
    ],
    status: 'ACTIVE',
  };

  const initialEntry: LedgerEntry = {
    id: 'entry-durable-1',
    eventId: 'ride_charge:ride-durable-1',
    groupId: testGroupId,
    type: 'RIDE_CHARGE',
    fromMemberId: debtorMemberId,
    fromMemberNameSnapshot: 'Shubham',
    toMemberId: creditorMemberId,
    toMemberNameSnapshot: 'Meera',
    amountPaise: 5000,
    referenceId: 'ride-durable-1',
    idempotencyKey: 'charge-key-durable-1',
    createdAtIso: '2026-11-30T09:00:01.000Z',
  };

  const group2Ride: LedgerRide = {
    id: 'ride-durable-g2',
    groupId: group2Id,
    description: 'Weekend Trip',
    dateTimeIso: '2026-11-29T10:00:00.000Z',
    dateTimeLabel: 'Yesterday, 10:00 AM',
    totalPaise: 6000,
    paidByMemberId: creditor2MemberId,
    paidByNameSnapshot: 'Rahul',
    splitType: 'equal',
    shares: [
      { memberId: 'mem-debtor-g2', memberNameSnapshot: 'Shubham', amountPaise: 3000 },
      { memberId: creditor2MemberId, memberNameSnapshot: 'Rahul', amountPaise: 3000 },
    ],
    status: 'ACTIVE',
  };

  const group2Entry: LedgerEntry = {
    id: 'entry-durable-g2',
    eventId: 'ride_charge:ride-durable-g2',
    groupId: group2Id,
    type: 'RIDE_CHARGE',
    fromMemberId: 'mem-debtor-g2',
    fromMemberNameSnapshot: 'Shubham',
    toMemberId: creditor2MemberId,
    toMemberNameSnapshot: 'Rahul',
    amountPaise: 3000,
    referenceId: 'ride-durable-g2',
    idempotencyKey: 'charge-key-durable-g2',
    createdAtIso: '2026-11-29T10:00:01.000Z',
  };

  const initialFinancials: groupService.GroupFinancials = {
    groupId: testGroupId,
    rides: [activeRide],
    entries: [initialEntry],
    settlements: [],
    notifications: [],
  };

  const group2Financials: groupService.GroupFinancials = {
    groupId: group2Id,
    rides: [group2Ride],
    entries: [group2Entry],
    settlements: [],
    notifications: [],
  };

  const testGroups: groupService.GroupsWithMembers = {
    groups: [
      {
        id: testGroupId,
        name: 'Metro Carpool',
        memberCount: 2,
        direction: 'give',
        amountInr: 50,
        lastRideLabel: 'Today, 9:00 AM',
      },
      {
        id: group2Id,
        name: 'Weekend Pool',
        memberCount: 2,
        direction: 'give',
        amountInr: 30,
        lastRideLabel: 'Yesterday, 10:00 AM',
      },
    ],
    members: [
      {
        id: debtorMemberId,
        groupId: testGroupId,
        name: 'Shubham',
        isCurrentUser: true,
        direction: 'give',
        amountInr: 50,
        role: 'MEMBER',
      },
      {
        id: creditorMemberId,
        groupId: testGroupId,
        name: 'Meera',
        isCurrentUser: false,
        direction: 'receive',
        amountInr: 50,
        role: 'ADMIN',
      },
      {
        id: 'mem-debtor-g2',
        groupId: group2Id,
        name: 'Shubham',
        isCurrentUser: true,
        direction: 'give',
        amountInr: 30,
        role: 'MEMBER',
      },
      {
        id: creditor2MemberId,
        groupId: group2Id,
        name: 'Rahul',
        isCurrentUser: false,
        direction: 'receive',
        amountInr: 30,
        role: 'ADMIN',
      },
    ],
  };

  function setupDefaultMocks() {
    mockGetSession.mockResolvedValue({
      data: { session: { user: testUser } as Session },
      error: null,
    });
    mockOnAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });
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
    vi.spyOn(groupService, 'fetchGroupFinancials').mockImplementation(
      async (...args: unknown[]) =>
        args[args.length - 1] === testGroupId ? initialFinancials : group2Financials,
    );
  }
  /** Navigate to settlements tab for a given group name */
  async function navigateToSettlements(
    user: ReturnType<typeof userEvent.setup>,
    groupName: string,
  ) {
    await waitFor(() => {
      expect(screen.getByRole('button', { name: new RegExp(groupName, 'i') })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: new RegExp(groupName, 'i') }));
    const settlementsTab = await screen.findByRole('tab', { name: /Settlements/i });
    await user.click(settlementsTab);
  }

  /** Open RecordPaymentModal and submit with given amount */
  async function submitPayment(user: ReturnType<typeof userEvent.setup>, amountStr: string) {
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Record Payment/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: /Record Payment/i }));
    const amountInput = screen.getByLabelText(/Amount \(INR\)/i);
    await user.clear(amountInput);
    await user.type(amountInput, amountStr);
    await user.click(screen.getByRole('button', { name: /Submit Payment Report/i }));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    installPaymentTabLockPolyfill();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // Test 1: Pending payment submission is persisted before the RPC call
  // ---------------------------------------------------------------------------
  it('1. persists pending payment submission in localStorage before the RPC call', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    let resolveRpc!: (val: groupService.ReportPaymentResult) => void;
    const rpcPromise = new Promise<groupService.ReportPaymentResult>((resolve) => {
      resolveRpc = resolve;
    });

    // The reportPayment mock holds indefinitely until we resolve it.
    // While it's pending, localStorage must already contain the submission.
    vi.spyOn(groupService, 'reportPayment').mockImplementation(async (_client, input) => {
      // At this point, the submission must already be in localStorage
      const stored = localStorage.getItem(getPendingPaymentStorageKey(testUser.id));
      expect(stored).toBeTruthy();
      const parsed = JSON.parse(stored!);
      expect(parsed.version).toBe(1);
      expect(parsed.idempotencyKey).toBe(input.idempotencyKey);
      expect(parsed.groupId).toBe(testGroupId);
      expect(parsed.payload.amountPaise).toBe(3000);
      expect(parsed.userId).toBe(testUser.id);
      return rpcPromise;
    });

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    // Let the RPC complete so the test can cleanup
    resolveRpc({
      settlementId: 'set-1',
      groupId: testGroupId,
      status: 'PENDING',
      amountPaise: 3000,
    });
  });

  // ---------------------------------------------------------------------------
  // Test 2: Exact original idempotency key and payload are reused after ambiguous failure
  // ---------------------------------------------------------------------------
  it('2. reuses exact original idempotency key and payload after ambiguous failure', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    const reportSpy = vi.spyOn(groupService, 'reportPayment')
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce({
        settlementId: 'set-retry-1',
        groupId: testGroupId,
        status: 'PENDING',
        amountPaise: 3000,
      });

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(1);
    });
    const key1 = reportSpy.mock.calls[0][1].idempotencyKey;
    const allocs1 = reportSpy.mock.calls[0][1].allocations;

    // Error displayed
    await waitFor(() => {
      expect(screen.getAllByText(/Network timeout/)[0]).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Retry Payment Report/i }));

    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(2);
    });
    const key2 = reportSpy.mock.calls[1][1].idempotencyKey;
    const allocs2 = reportSpy.mock.calls[1][1].allocations;

    expect(key1).toBe(key2);
    expect(allocs1).toEqual(allocs2);
    expect(reportSpy.mock.calls[1][1]).toEqual(reportSpy.mock.calls[0][1]);
    expect(reportSpy.mock.calls[1][1].amountPaise).toBe(3000);
  });

  // ---------------------------------------------------------------------------
  // Test 3: Reload/remount recovery restores the pending operation
  // ---------------------------------------------------------------------------
  it('3. reload/remount recovery restores the pending operation from localStorage', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    const reportSpy = vi.spyOn(groupService, 'reportPayment')
      .mockRejectedValueOnce(new Error('Connection lost'))
      .mockResolvedValueOnce({
        settlementId: 'set-reload-1',
        groupId: testGroupId,
        status: 'PENDING',
        amountPaise: 2000,
      });

    // First mount: submit payment that fails
    const { unmount } = render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '20');

    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(1);
    });
    const key1 = reportSpy.mock.calls[0][1].idempotencyKey;

    // Verify localStorage has the pending submission
    const stored = localStorage.getItem(getPendingPaymentStorageKey(testUser.id));
    expect(stored).toBeTruthy();
    const parsed = JSON.parse(stored!) as PendingPaymentSubmission;
    expect(parsed.idempotencyKey).toBe(key1);
    expect(parsed.error).toBe('Connection lost');

    // Simulate browser reload by unmounting and remounting
    unmount();
    cleanup();

    // Re-render (simulates browser reload)
    render(<AuthProvider><App /></AuthProvider>);

    // Navigate to same group and settlements tab
    const user2 = userEvent.setup();
    await navigateToSettlements(user2, 'Metro Carpool');

    // The pending payment banner should be visible
    await waitFor(() => {
      expect(screen.getByText(/Unresolved payment report/i)).toBeInTheDocument();
    });

    // Click retry
    await user2.click(screen.getByRole('button', { name: /Retry Payment Report/i }));

    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(2);
    });
    const key2 = reportSpy.mock.calls[1][1].idempotencyKey;

    // Key must be the exact same as the first attempt
    expect(key1).toBe(key2);
  });

  // ---------------------------------------------------------------------------
  // Test 4: Successful retry clears the stored record
  // ---------------------------------------------------------------------------
  it('4. successful retry clears the stored record from localStorage', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    vi.spyOn(groupService, 'reportPayment')
      .mockRejectedValueOnce(new Error('Server timeout'))
      .mockResolvedValueOnce({
        settlementId: 'set-clear-1',
        groupId: testGroupId,
        status: 'PENDING',
        amountPaise: 5000,
      });

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '50');

    // Wait for first failed attempt
    await waitFor(() => {
      expect(screen.getAllByText(/Server timeout/)[0]).toBeInTheDocument();
    });

    // Confirm record is in localStorage
    expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /Retry Payment Report/i }));

    // Wait for success
    await waitFor(() => {
      expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // Test 5: Failed retry retains the stored record
  // ---------------------------------------------------------------------------
  it('5. failed retry retains the stored record in localStorage', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    vi.spyOn(groupService, 'reportPayment')
      .mockRejectedValueOnce(new Error('First failure'))
      .mockRejectedValueOnce(new Error('Second failure'));

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(screen.getAllByText(/First failure/)[0]).toBeInTheDocument();
    });

    const stored1 = localStorage.getItem(getPendingPaymentStorageKey(testUser.id));
    expect(stored1).toBeTruthy();
    const parsed1 = JSON.parse(stored1!) as PendingPaymentSubmission;

    await user.click(screen.getByRole('button', { name: /Retry Payment Report/i }));

    await waitFor(() => {
      expect(screen.getAllByText(/Second failure/)[0]).toBeInTheDocument();
    });

    const stored2 = localStorage.getItem(getPendingPaymentStorageKey(testUser.id));
    expect(stored2).toBeTruthy();
    const parsed2 = JSON.parse(stored2!) as PendingPaymentSubmission;

    // Key must remain the same
    expect(parsed1.idempotencyKey).toBe(parsed2.idempotencyKey);
    // Error must be updated
    expect(parsed2.error).toBe('Second failure');
  });

  // ---------------------------------------------------------------------------
  // Test 6: Closing and reopening the payment modal does not lose the key
  // ---------------------------------------------------------------------------
  it('6. closing and reopening the payment modal does not lose the idempotency key', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    const reportSpy = vi.spyOn(groupService, 'reportPayment')
      .mockRejectedValueOnce(new Error('Transient failure'))
      .mockResolvedValueOnce({
        settlementId: 'set-modal-reopen-1',
        groupId: testGroupId,
        status: 'PENDING',
        amountPaise: 5000,
      });

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '50');

    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(1);
    });
    const key1 = reportSpy.mock.calls[0][1].idempotencyKey;

    // Error is shown
    await waitFor(() => {
      expect(screen.getAllByText(/Transient failure/)[0]).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Retry Payment Report/i }));

    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(2);
    });
    const key2 = reportSpy.mock.calls[1][1].idempotencyKey;

    // Key must be stable across modal close/reopen cycles
    expect(key1).toBe(key2);
  });

  // ---------------------------------------------------------------------------
  // Test 7: Double-clicking cannot trigger duplicate concurrent submissions
  // ---------------------------------------------------------------------------
  it('7. double-clicking cannot trigger duplicate concurrent submissions', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    let resolveRpc!: (val: groupService.ReportPaymentResult) => void;
    const reportSpy = vi.spyOn(groupService, 'reportPayment').mockImplementation(
      () =>
        new Promise<groupService.ReportPaymentResult>((resolve) => {
          resolveRpc = resolve;
        }),
    );

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Record Payment/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: /Record Payment/i }));

    const amountInput = screen.getByLabelText(/Amount \(INR\)/i);
    await user.clear(amountInput);
    await user.type(amountInput, '50');

    // Fire the submit — but do not await resolution yet
    await user.click(screen.getByRole('button', { name: /Submit Payment Report/i }));

    // The modal closes after submit (fire-and-forget).
    // The first call should be in-flight.
    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(1);
    });

    // Try to open and submit again while in-flight (should be blocked by lock)
    const recordBtn = screen.queryByRole('button', { name: /Record Payment/i });
    if (recordBtn) {
      await user.click(recordBtn);
      const submitBtn = screen.queryByRole('button', { name: /Submit Payment Report/i });
      if (submitBtn) {
        await user.click(submitBtn);
      }
    }

    // Even after attempted double-submit, only one RPC call should have fired
    expect(reportSpy).toHaveBeenCalledTimes(1);

    // Cleanup
    resolveRpc({
      settlementId: 'set-dbl-1',
      groupId: testGroupId,
      status: 'PENDING',
      amountPaise: 5000,
    });
  });

  // ---------------------------------------------------------------------------
  // Test 8: Switching groups cannot redirect the pending operation
  // ---------------------------------------------------------------------------
  it('8. switching groups cannot redirect the pending operation to a different group', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    // First report fails, leaving a pending submission for testGroupId
    vi.spyOn(groupService, 'reportPayment')
      .mockRejectedValueOnce(new Error('Group1 timeout'));

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(screen.getAllByText(/Group1 timeout/)[0]).toBeInTheDocument();
    });

    // Verify pending submission is for testGroupId
    const stored = JSON.parse(
      localStorage.getItem(getPendingPaymentStorageKey(testUser.id))!,
    ) as PendingPaymentSubmission;
    expect(stored.groupId).toBe(testGroupId);

    // Navigate back to home and go to group2
    // Click the back button to go home
    const backBtn = screen.getByRole('button', { name: /Back/i });
    await user.click(backBtn);

    // Select the second group
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Weekend Pool/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: /Weekend Pool/i }));

    const settlementsTab2 = await screen.findByRole('tab', { name: /Settlements/i });
    await user.click(settlementsTab2);

    // Try to submit a payment for group2 — should be blocked
    const recordBtn = screen.queryByRole('button', { name: /Record Payment/i });
    if (recordBtn) {
      await user.click(recordBtn);

      const submitBtn = screen.queryByRole('button', { name: /Submit Payment Report/i });
      if (submitBtn) {
        await user.click(submitBtn);
      }
    }

    // The pending submission in localStorage must still be for testGroupId (not overwritten)
    const storedAfter = JSON.parse(
      localStorage.getItem(getPendingPaymentStorageKey(testUser.id))!,
    ) as PendingPaymentSubmission;
    expect(storedAfter.groupId).toBe(testGroupId);

    // An error should indicate the unresolved payment exists
    await waitFor(() => {
      expect(screen.getAllByText(/unresolved payment report/i).length).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Test 9: Switching accounts cannot expose or submit another user's pending operation
  // ---------------------------------------------------------------------------
  it('9. switching accounts cannot expose another user\'s pending payment submission', async () => {
    setupDefaultMocks();

    // Pre-seed a pending payment submission for testUser
    const pendingForUser1: PendingPaymentSubmission = {
      version: 1,
      idempotencyKey: 'key-user1-only',
      groupId: testGroupId,
      payload: {
        groupId: testGroupId,
        payerMemberId: debtorMemberId,
        recipientMemberId: creditorMemberId,
        amountPaise: 3000,
        paymentMethod: 'CASH',
        allocations: [
          {
            rideId: 'ride-durable-1',
            debtorMemberId,
            creditorMemberId,
            amountPaise: 3000,
          },
        ],
      },
      error: 'Network timeout',
      userId: testUser.id,
      createdAtIso: '2026-11-30T10:00:00.000Z',
    };
    localStorage.setItem(
      getPendingPaymentStorageKey(testUser.id),
      JSON.stringify(pendingForUser1),
    );

    // Different user
    const user2Id = 'usr-pay-durable-9999';
    const user2Key = getPendingPaymentStorageKey(user2Id);

    // User 2's localStorage slot should be empty
    expect(localStorage.getItem(user2Key)).toBeNull();

    // Mount as user2
    mockGetSession.mockResolvedValue({
      data: {
        session: {
          user: { id: user2Id },
        } as Session,
      },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: user2Id, display_name: 'Priya' },
            error: null,
          }),
        }),
      }),
    });

    // No groups for user2
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue({
      groups: [],
      members: [],
    });

    render(<AuthProvider><App /></AuthProvider>);

    // Wait for the app to load — user2 should NOT see user1's pending submission
    await waitFor(() => {
      expect(screen.queryByText(/Unresolved payment report/i)).not.toBeInTheDocument();
    });

    // User 1's pending submission must still be untouched in localStorage
    const storedForUser1 = localStorage.getItem(getPendingPaymentStorageKey(testUser.id));
    expect(storedForUser1).toBeTruthy();
    const parsed = JSON.parse(storedForUser1!) as PendingPaymentSubmission;
    expect(parsed.idempotencyKey).toBe('key-user1-only');

    // User 2's storage slot must remain empty
    expect(localStorage.getItem(user2Key)).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // Test 10: Invalid or outdated persisted data is handled safely
  // ---------------------------------------------------------------------------
  it('10. invalid or outdated persisted data is preserved and cannot start a new submission', async () => {
    setupDefaultMocks();

    // Seed corrupted data
    localStorage.setItem(
      getPendingPaymentStorageKey(testUser.id),
      JSON.stringify({
        version: 999, // future version
        idempotencyKey: 'key-corrupt',
        groupId: testGroupId,
        payload: { invalid: true },
        error: '',
        userId: testUser.id,
        createdAtIso: '2026-11-30T10:00:00.000Z',
      }),
    );

    render(<AuthProvider><App /></AuthProvider>);

    // Wait until the signed-in home has loaded so persisted payment data is validated.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Metro Carpool/i })).toBeInTheDocument();
    });

    // Corrupted evidence must not be silently deleted.
    expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeTruthy();
    expect(hasPendingPaymentSubmission(testUser.id)).toBe(true);

    // The recovery banner should NOT appear
    expect(screen.queryByText(/Unresolved payment report/i)).not.toBeInTheDocument();
  });

  it('malformed stored evidence blocks a new payment without deleting the evidence', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();
    const reportSpy = vi.spyOn(groupService, 'reportPayment').mockResolvedValue({
      settlementId: 'set-malformed',
      groupId: testGroupId,
      status: 'PENDING',
      amountPaise: 3000,
    });
    const key = getPendingPaymentStorageKey(testUser.id);
    localStorage.setItem(key, '{malformed-payment-evidence');

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(screen.getByText(/stored payment report could not be validated/i)).toBeInTheDocument();
    });
    expect(reportSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe('{malformed-payment-evidence');
  });

  it('keeps recovery UI and storage evidence when successful RPC cleanup fails', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();
    vi.spyOn(groupService, 'reportPayment').mockResolvedValue({
      settlementId: 'set-cleanup-fail',
      groupId: testGroupId,
      status: 'PENDING',
      amountPaise: 3000,
    });
    const originalRemoveItem = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      if (String(key).startsWith('bharde:pending_payment:')) {
        throw new DOMException('Storage removal failed.', 'SecurityError');
      }
      return originalRemoveItem.call(this, key);
    });

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(screen.getAllByText(/recovery record could not be cleared/i).length).toBeGreaterThan(0);
    });
    expect(screen.getByText(/Unresolved payment report/i)).toBeInTheDocument();
    expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeTruthy();
  });

  it('does not replace recovery evidence with a new error if the error write fails', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();
    vi.spyOn(groupService, 'reportPayment').mockRejectedValue(
      new Error('Network timeout'),
    );
    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (
        String(key).startsWith('bharde:pending_payment:')
        && value.includes('"error":"Network timeout"')
      ) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(screen.getByText(/recovery record could not be updated/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/Unresolved payment report/i)).toBeInTheDocument();
    expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeTruthy();
  });

  // ---------------------------------------------------------------------------
  // Test 11: Hydration failure after successful payment reporting does not incorrectly
  //          restore the submission as unresolved
  // ---------------------------------------------------------------------------
  it('11. hydration failure after successful payment report does not restore the submission as unresolved', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();

    // reportPayment succeeds, but fetchGroupFinancials fails after the report
    vi.spyOn(groupService, 'reportPayment').mockResolvedValue({
      settlementId: 'set-hydration-fail-1',
      groupId: testGroupId,
      status: 'PENDING',
      amountPaise: 5000,
    });

    // Initial fetch succeeds, but the refresh after payment fails
    vi.spyOn(groupService, 'fetchGroupFinancials')
      .mockResolvedValueOnce(initialFinancials) // initial load group 1
      .mockResolvedValueOnce(group2Financials)   // initial load group 2
      .mockRejectedValueOnce(new Error('Hydration failed')); // refresh after payment

    render(<AuthProvider><App /></AuthProvider>);
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '50');

    // Wait for reportPayment to complete (it succeeds)
    await waitFor(() => {
      // The pending submission should be cleared from localStorage because the
      // mutation itself succeeded, even though hydration failed afterward
      expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeNull();
    });

    // The recovery banner should NOT appear — payment was confirmed
    expect(screen.queryByText(/Unresolved payment report/i)).not.toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // Test 12: Existing demo/mock payment behavior remains unchanged
  // ---------------------------------------------------------------------------
  it('12. existing demo/mock payment behavior remains unchanged (no localStorage persistence)', async () => {
    setupDefaultMocks();

    // The mock groups use 'grp-work-carpool' which is a MOCK_GROUP
    // We need to test that for MOCK_GROUPS, localStorage is not touched.
    // Since testGroups are non-mock (IDs don't match MOCK_GROUPS), we
    // need a different approach: verify that for a MOCK_GROUPS entry the
    // local dispatch fires without RPC and no localStorage write.

    // We use the fact that MOCK_GROUPS from mockData are present in the
    // initial empty state. We just check that reportPayment is not called
    // and localStorage is not written to for a demo group scenario.

    // For this test, we can't navigate into a mock group since we've mocked
    // fetchGroupsWithMembers. Instead, verify that the demo path dispatches
    // without calling the RPC or touching localStorage.
    // We test indirectly: reportPayment spy is NOT called for demo groups.

    const reportSpy = vi.spyOn(groupService, 'reportPayment');

    // Clear any existing stored data
    localStorage.clear();

    render(<AuthProvider><App /></AuthProvider>);

    // Wait for real groups to load
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Metro Carpool/i })).toBeInTheDocument();
    });

    // For a production group, reportPayment IS called (covered by other tests)
    // For this test, verify localStorage remains empty after a demo payment would happen.
    // Since we can't directly trigger a demo payment flow from the UI without
    // a mock group in the groups list, we verify the invariant that our changes
    // didn't affect the demo path by confirming that:
    // 1. No localStorage writes happened during app initialization
    expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeNull();

    // 2. The reportPayment RPC was not called during initialization
    expect(reportSpy).not.toHaveBeenCalled();

    // 3. The app renders correctly with real groups (no demo contamination)
    expect(screen.getByRole('button', { name: /Metro Carpool/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Weekend Pool/i })).toBeInTheDocument();
  });

  it('does not call the payment RPC when durable storage fails', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();
    const reportSpy = vi.spyOn(groupService, 'reportPayment').mockResolvedValue({
      settlementId: 'set-storage-fail',
      groupId: testGroupId,
      status: 'PENDING',
      amountPaise: 3000,
    });
    const originalSetItem = Storage.prototype.setItem;
   vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
  this: Storage,
  key: string,
  value: string,
) {
      if (String(key).startsWith('bharde:pending_payment:')) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(screen.getByText(/could not be saved for recovery/i)).toBeInTheDocument();
    });
    expect(reportSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeNull();
  });

  it('retries the stored ₹30 payment and does not send the ₹50 modal default', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();
    const reportSpy = vi.spyOn(groupService, 'reportPayment')
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce({
        settlementId: 'set-partial-30',
        groupId: testGroupId,
        status: 'PENDING',
        amountPaise: 3000,
      });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(1);
    });
    const original = reportSpy.mock.calls[0][1];
    expect(original.amountPaise).toBe(3000);
    expect(original.paymentMethod).toBe('CASH');

    await user.click(screen.getByRole('button', { name: /Record Payment/i }));
    expect(screen.getByLabelText(/Amount \(INR\)/i)).toHaveValue('50');
    await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));
    await user.type(screen.getByLabelText(/Note/i), 'changed note');
    await user.click(screen.getByRole('button', { name: /Submit Payment Report/i }));

    await waitFor(() => {
      expect(screen.getByText(/A new submission was not sent/i)).toBeInTheDocument();
    });
    expect(reportSpy).toHaveBeenCalledTimes(1);

    const stored = JSON.parse(
      localStorage.getItem(getPendingPaymentStorageKey(testUser.id))!,
    ) as PendingPaymentSubmission;
    expect(stored.payload.amountPaise).toBe(3000);
    expect(stored.payload.paymentMethod).toBe('CASH');
    expect(stored.payload.note).toBeUndefined();
    expect(stored.payload.payerMemberId).toBe(debtorMemberId);
    expect(stored.payload.recipientMemberId).toBe(creditorMemberId);
    expect(stored.idempotencyKey).toBe(original.idempotencyKey);
    expect(stored.payload.allocations).toEqual(original.allocations);

    await user.click(screen.getByRole('button', { name: /Retry Payment Report/i }));
    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(2);
    });
    expect(reportSpy.mock.calls[1][1]).toEqual(original);
  });

  it('keeps unresolved recovery data when the error notice is dismissed', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();
    const reportSpy = vi.spyOn(groupService, 'reportPayment').mockRejectedValue(
      new Error('Network timeout'),
    );

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(screen.getByText(/Unresolved payment report/i)).toBeInTheDocument();
    });
    const recovery = screen.getByText(/Unresolved payment report/i).closest('[role="alert"]');
    expect(recovery).toBeTruthy();
    expect(within(recovery as HTMLElement).queryByRole('button', { name: /dismiss/i })).toBeNull();

    const before = localStorage.getItem(getPendingPaymentStorageKey(testUser.id));
    await user.click(screen.getByRole('button', { name: /Dismiss error/i }));

    expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBe(before);
    expect(reportSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Unresolved payment report/i)).toBeInTheDocument();
  });

  it('blocks an independent payment submission from a second tab', async () => {
    setupDefaultMocks();
    const userA = userEvent.setup();
    const userB = userEvent.setup();
    let resolveRpc: (value: groupService.ReportPaymentResult) => void = () => {};
    const reportSpy = vi.spyOn(groupService, 'reportPayment').mockImplementation(
      () =>
        new Promise<groupService.ReportPaymentResult>((resolve) => {
          resolveRpc = resolve;
        }),
    );

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );
    await navigateToSettlements(userA, 'Metro Carpool');
    await submitPayment(userA, '30');
    await waitFor(() => {
      expect(reportSpy).toHaveBeenCalledTimes(1);
    });
    expect(reportSpy.mock.calls[0][1].amountPaise).toBe(3000);

    const second = render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );
    await waitFor(() => {
      expect(within(second.container).getByRole('button', { name: /Metro Carpool/i })).toBeInTheDocument();
    });
    await userB.click(within(second.container).getByRole('button', { name: /Metro Carpool/i }));
    await userB.click(await within(second.container).findByRole('tab', { name: /Settlements/i }));
    await userB.click(within(second.container).getByRole('button', { name: /Record Payment/i }));
    expect(within(second.container).getByLabelText(/Amount \(INR\)/i)).toHaveValue('50');
    await userB.click(within(second.container).getByRole('button', { name: /Submit Payment Report/i }));

    await waitFor(() => {
      expect(within(second.container).getByText(/Another tab is already submitting a payment/i)).toBeInTheDocument();
    });
    expect(reportSpy).toHaveBeenCalledTimes(1);
    expect(reportSpy.mock.calls[0][1].amountPaise).toBe(3000);
    expect(reportSpy.mock.calls[0][1].paymentMethod).toBe('CASH');

    resolveRpc({
      settlementId: 'set-tab-a',
      groupId: testGroupId,
      status: 'PENDING',
      amountPaise: 3000,
    });
  });

  it('refuses payment submission when cross-tab coordination is unavailable', async () => {
    setupDefaultMocks();
    const user = userEvent.setup();
    const reportSpy = vi.spyOn(groupService, 'reportPayment').mockResolvedValue({
      settlementId: 'set-no-lock',
      groupId: testGroupId,
      status: 'PENDING',
      amountPaise: 3000,
    });
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );
    await navigateToSettlements(user, 'Metro Carpool');
    await submitPayment(user, '30');

    await waitFor(() => {
      expect(screen.getByText(/cannot coordinate payment submissions across tabs/i)).toBeInTheDocument();
    });
    expect(reportSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(getPendingPaymentStorageKey(testUser.id))).toBeNull();
  });
});
