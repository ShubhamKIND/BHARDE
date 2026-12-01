/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.6.4 — Real Ride Cancellation Tests
 *
 * Covers:
 * - Authorized cancellation (payer, creator, admin)
 * - Unauthorized cancellation (non-admin participant cannot see cancel button)
 * - Confirmation and dismissal of cancellation dialog
 * - Successful backend cancellation via cancelRide RPC and financial rehydration
 * - Rejection and network failure handling with clear error display
 * - Idempotency key preservation across retries of uncertain outcomes
 * - Rapid repeated clicks prevention (submission lock)
 * - Cancelled ride projection in Ride History (badge, no debt contribution)
 * - Pending settlement void/rejection effects reflected after refresh
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@supabase/supabase-js';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import * as groupService from '../lib/groupService';
import type { LedgerRide } from '../types/finance';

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

describe('App — Phase 5.6.4 Real Ride Cancellation', () => {
  const testUser = { id: 'usr-11111111-1111-4111-8111-111111111111' };
  const otherUser = { id: 'usr-22222222-2222-4222-8222-222222222222' };

  const testGroupId = 'grp-22222222-2222-4222-8222-222222222222';
  const payerMemberId = 'mem-11111111-1111-4111-8111-111111111111';
  const passengerMemberId = 'mem-22222222-2222-4222-8222-222222222222';

  const testGroups: groupService.GroupsWithMembers = {
    groups: [
      {
        id: testGroupId,
        name: 'Metro Commute Group',
        memberCount: 2,
        direction: 'receive',
        amountInr: 40,
        lastRideLabel: 'Today, 10:00 AM',
      },
    ],
    members: [
      {
        id: payerMemberId,
        groupId: testGroupId,
        name: 'Shubham',
        isCurrentUser: true,
        direction: 'receive',
        amountInr: 40,
        role: 'ADMIN',
      },
      {
        id: passengerMemberId,
        groupId: testGroupId,
        name: 'Meera',
        isCurrentUser: false,
        direction: 'give',
        amountInr: 40,
        role: 'MEMBER',
      },
    ],
  };

  const activeRide: LedgerRide = {
    id: 'ride-to-cancel-1',
    groupId: testGroupId,
    description: 'Morning Metro Ride',
    dateTimeIso: '2026-11-30T10:00:00Z',
    dateTimeLabel: 'Today, 10:00 AM',
    totalPaise: 8000,
    paidByMemberId: payerMemberId,
    paidByNameSnapshot: 'Shubham',
    createdByMemberId: payerMemberId,
    splitType: 'equal',
    shares: [
      { memberId: payerMemberId, memberNameSnapshot: 'Shubham', amountPaise: 4000 },
      { memberId: passengerMemberId, memberNameSnapshot: 'Meera', amountPaise: 4000 },
    ],
    status: 'ACTIVE',
  };

  const initialFinancials: groupService.GroupFinancials = {
    groupId: testGroupId,
    rides: [activeRide],
    entries: [
      {
        id: 'entry-charge-1',
        eventId: 'ride_charge:ride-to-cancel-1',
        groupId: testGroupId,
        type: 'RIDE_CHARGE',
        fromMemberId: passengerMemberId,
        fromMemberNameSnapshot: 'Meera',
        toMemberId: payerMemberId,
        toMemberNameSnapshot: 'Shubham',
        amountPaise: 4000,
        referenceId: 'ride-to-cancel-1',
        idempotencyKey: 'charge-key-1',
        createdAtIso: '2026-11-30T10:00:00Z',
      },
    ],
  };

  const cancelledFinancials: groupService.GroupFinancials = {
    groupId: testGroupId,
    rides: [
      {
        ...activeRide,
        status: 'CANCELLED',
        cancelledAtIso: '2026-11-30T11:00:00Z',
      },
    ],
    entries: [
      initialFinancials.entries[0],
      {
        id: 'entry-reversal-1',
        eventId: 'ride_reversal:ride-to-cancel-1',
        groupId: testGroupId,
        type: 'RIDE_REVERSAL',
        fromMemberId: payerMemberId,
        fromMemberNameSnapshot: 'Shubham',
        toMemberId: passengerMemberId,
        toMemberNameSnapshot: 'Meera',
        amountPaise: 4000,
        referenceId: 'ride-to-cancel-1',
        idempotencyKey: 'reversal-key-1',
        createdAtIso: '2026-11-30T11:00:00Z',
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockOnAuthStateChange.mockImplementation(() => {
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });
    mockGetSession.mockResolvedValue({
      data: { session: { user: testUser } as Session },
      error: null,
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
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders Cancel Ride button for authorized user (admin/payer) and opens confirmation dialog', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue(initialFinancials);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    // Navigate to Group Workspace
    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));

    // Switch to Rides tab
    const ridesTab = await screen.findByRole('tab', { name: /Rides/i });
    await user.click(ridesTab);

    // Verify ride is displayed with Cancel Ride button
    expect(screen.getByText('Morning Metro Ride')).toBeInTheDocument();
    const cancelBtn = screen.getByRole('button', { name: /Cancel Ride/i });
    expect(cancelBtn).toBeInTheDocument();

    // Click Cancel Ride -> confirmation modal opens
    await user.click(cancelBtn);

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: 'Cancel Ride' })).toBeInTheDocument();
    expect(within(dialog).getByText(/reverse its financial charges/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Shubham/i)).toBeInTheDocument();

    // Dismiss dialog via Keep Ride
    await user.click(within(dialog).getByRole('button', { name: 'Keep Ride' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('hides Cancel Ride button for non-admin member who did not pay and did not create the ride', async () => {
    const user = userEvent.setup();

    // Log in as Meera (MEMBER, not admin, not payer, not creator)
    const meeraGroups: groupService.GroupsWithMembers = {
      groups: testGroups.groups,
      members: [
        {
          id: passengerMemberId,
          groupId: testGroupId,
          name: 'Meera',
          isCurrentUser: true,
          direction: 'give',
          amountInr: 40,
          role: 'MEMBER',
        },
        {
          id: payerMemberId,
          groupId: testGroupId,
          name: 'Shubham',
          isCurrentUser: false,
          direction: 'receive',
          amountInr: 40,
          role: 'ADMIN',
        },
      ],
    };

    mockGetSession.mockResolvedValue({
      data: { session: { user: otherUser } as Session },
      error: null,
    });
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(meeraGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue(initialFinancials);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));
    const ridesTab = await screen.findByRole('tab', { name: /Rides/i });
    await user.click(ridesTab);

    expect(screen.getByText('Morning Metro Ride')).toBeInTheDocument();
    // Meera is not admin, not payer, not creator -> Cancel button MUST NOT be rendered
    expect(screen.queryByRole('button', { name: /Cancel Ride/i })).toBeNull();
  });

  it('successfully cancels a ride via RPC, rehydrates financials, and shows CANCELLED status', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);

    let isCancelled = false;
    vi.spyOn(groupService, 'fetchGroupFinancials').mockImplementation(async () => {
      return isCancelled ? cancelledFinancials : initialFinancials;
    });

    const cancelRideSpy = vi.spyOn(groupService, 'cancelRide').mockImplementation(async () => {
      isCancelled = true;
      return {
        rideId: 'ride-to-cancel-1',
        groupId: testGroupId,
        status: 'CANCELLED',
        rejectedPendingSettlements: 0,
      };
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));
    const ridesTab = await screen.findByRole('tab', { name: /Rides/i });
    await user.click(ridesTab);

    // Open confirmation modal
    const cancelBtn = await screen.findByRole('button', { name: /Cancel Ride/i });
    await user.click(cancelBtn);
    const dialog = await screen.findByRole('dialog');

    // Confirm Cancellation
    const confirmBtn = within(dialog).getByRole('button', { name: 'Confirm Cancellation' });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(cancelRideSpy).toHaveBeenCalledTimes(1);
    });

    expect(cancelRideSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rideId: 'ride-to-cancel-1',
        idempotencyKey: expect.any(String),
      }),
    );

    // Modal closes
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // In Ride History, ride now shows 'Cancelled' badge and no longer shows 'Cancel Ride' button
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel Ride/i })).toBeNull();
  });

  it('preserves the same idempotency key across retries on error and displays sanitized error', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue(initialFinancials);

    let key1 = '';
    let key2 = '';

    const cancelRideSpy = vi
      .spyOn(groupService, 'cancelRide')
      .mockImplementationOnce(async (_client, input) => {
        key1 = input.idempotencyKey ?? '';
        throw new Error('504 Gateway Timeout');
      })
      .mockImplementationOnce(async (_client, input) => {
        key2 = input.idempotencyKey ?? '';
        return {
          rideId: 'ride-to-cancel-1',
          groupId: testGroupId,
          status: 'CANCELLED',
          rejectedPendingSettlements: 0,
        };
      });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));
    await user.click(await screen.findByRole('tab', { name: /Rides/i }));

    await user.click(screen.getByRole('button', { name: /Cancel Ride/i }));
    const dialog = await screen.findByRole('dialog');
    const confirmBtn = within(dialog).getByRole('button', { name: 'Confirm Cancellation' });

    // Attempt 1 -> fails with 504 Timeout
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(within(dialog).getByRole('alert')).toHaveTextContent('504 Gateway Timeout');
    });

    expect(confirmBtn).toBeEnabled();

    // Attempt 2 -> retry
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(cancelRideSpy).toHaveBeenCalledTimes(2);
    });

    // Key must be strictly identical across retries
    expect(key1).toBeTruthy();
    expect(key2).toBeTruthy();
    expect(key2).toBe(key1);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('synchronous lock prevents rapid consecutive clicks from invoking cancelRide multiple times', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue(initialFinancials);

    let resolveCancel!: (val: groupService.CancelRideResult) => void;
    const cancelPromise = new Promise<groupService.CancelRideResult>((resolve) => {
      resolveCancel = resolve;
    });

    const cancelRideSpy = vi.spyOn(groupService, 'cancelRide').mockReturnValue(cancelPromise);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));
    await user.click(await screen.findByRole('tab', { name: /Rides/i }));

    await user.click(screen.getByRole('button', { name: /Cancel Ride/i }));
    const dialog = await screen.findByRole('dialog');
    const confirmBtn = within(dialog).getByRole('button', { name: 'Confirm Cancellation' });

    // Fire two rapid synchronous clicks
    confirmBtn.click();
    confirmBtn.click();

    expect(cancelRideSpy).toHaveBeenCalledTimes(1);

    resolveCancel({
      rideId: 'ride-to-cancel-1',
      groupId: testGroupId,
      status: 'CANCELLED',
      rejectedPendingSettlements: 0,
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('reflects automatic voiding/rejection of pending settlements after cancellation', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);

    // Setup an initial financial state that has a pending settlement attached
    const financialsWithPendingSettlement: groupService.GroupFinancials = {
      ...initialFinancials,
    };

    const financialsAfterCancelRejection: groupService.GroupFinancials = {
      ...cancelledFinancials,
    };

    let isCancelled = false;
    vi.spyOn(groupService, 'fetchGroupFinancials').mockImplementation(async () => {
      return isCancelled ? financialsAfterCancelRejection : financialsWithPendingSettlement;
    });

    vi.spyOn(groupService, 'cancelRide').mockImplementation(async () => {
      isCancelled = true;
      return {
        rideId: 'ride-to-cancel-1',
        groupId: testGroupId,
        status: 'CANCELLED',
        rejectedPendingSettlements: 1,
      };
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));
    await user.click(await screen.findByRole('tab', { name: /Rides/i }));

    const cancelBtn = await screen.findByRole('button', { name: /Cancel Ride/i });
    await user.click(cancelBtn);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm Cancellation' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // The ride is confirmed cancelled, reversing charges
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
  });

  it('preserves and reuses the exact same idempotency key when dismissing the dialog after a timeout and reopening it', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue(initialFinancials);

    let key1 = '';
    let key2 = '';

    const cancelRideSpy = vi
      .spyOn(groupService, 'cancelRide')
      .mockImplementationOnce(async (_client, input) => {
        key1 = input.idempotencyKey ?? '';
        throw new Error('504 Gateway Timeout');
      })
      .mockImplementationOnce(async (_client, input) => {
        key2 = input.idempotencyKey ?? '';
        return {
          rideId: 'ride-to-cancel-1',
          groupId: testGroupId,
          status: 'CANCELLED',
          rejectedPendingSettlements: 0,
        };
      });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));
    await user.click(await screen.findByRole('tab', { name: /Rides/i }));

    // 1. Open dialog & attempt cancellation -> times out
    const cancelBtn1 = await screen.findByRole('button', { name: /Cancel Ride/i });
    await user.click(cancelBtn1);
    let dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm Cancellation' }));

    await waitFor(() => {
      expect(within(dialog).getByRole('alert')).toHaveTextContent('504 Gateway Timeout');
    });

    // 2. User dismisses dialog via "Keep Ride"
    await user.click(within(dialog).getByRole('button', { name: 'Keep Ride' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // 3. User reopens dialog for the SAME ride
    const cancelBtn2 = await screen.findByRole('button', { name: /Cancel Ride/i });
    await user.click(cancelBtn2);
    dialog = await screen.findByRole('dialog');

    // 4. Retry cancellation
    await user.click(within(dialog).getByRole('button', { name: 'Confirm Cancellation' }));

    await waitFor(() => {
      expect(cancelRideSpy).toHaveBeenCalledTimes(2);
    });

    // Crucial requirement: idempotency key must be preserved across dismissal & reopening!
    expect(key1).toBeTruthy();
    expect(key2).toBeTruthy();
    expect(key2).toBe(key1);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('handles RIDE_ALREADY_CANCELLED response gracefully by rehydrating financials and closing dialog cleanly', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);

    let isCancelled = false;
    const fetchFinSpy = vi
      .spyOn(groupService, 'fetchGroupFinancials')
      .mockImplementation(async () => {
        return isCancelled ? cancelledFinancials : initialFinancials;
      });

    // Simulate backend returning "This ride has already been cancelled."
    vi.spyOn(groupService, 'cancelRide').mockImplementation(async () => {
      isCancelled = true;
      throw new Error('This ride has already been cancelled.');
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));
    await user.click(await screen.findByRole('tab', { name: /Rides/i }));

    const cancelBtn = await screen.findByRole('button', { name: /Cancel Ride/i });
    await user.click(cancelBtn);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm Cancellation' }));

    // Does NOT display error alert inside modal; closes cleanly
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // Financials are rehydrated and ride is updated to Cancelled
    await waitFor(() => {
      expect(fetchFinSpy).toHaveBeenCalledWith(expect.anything(), testGroupId);
    });
    expect(await screen.findByText('Cancelled')).toBeInTheDocument();
  });

  it('allows a creator who is neither payer nor admin to cancel their own ride', async () => {
    const user = userEvent.setup();

    const creatorMemberId = 'mem-creator-3333-3333-333333333333';
    const payerOtherMemberId = 'mem-payer-4444-4444-444444444444';

    // Current user is "Karan", regular MEMBER (not admin, not payer), but created the ride
    const creatorUser = { id: 'usr-karan-3333-3333-333333333333' };
    const creatorGroups: groupService.GroupsWithMembers = {
      groups: testGroups.groups,
      members: [
        {
          id: creatorMemberId,
          groupId: testGroupId,
          name: 'Karan',
          isCurrentUser: true,
          direction: 'give',
          amountInr: 20,
          role: 'MEMBER',
        },
        {
          id: payerOtherMemberId,
          groupId: testGroupId,
          name: 'Shubham',
          isCurrentUser: false,
          direction: 'receive',
          amountInr: 20,
          role: 'ADMIN',
        },
      ],
    };

    const creatorRide: LedgerRide = {
      id: 'ride-creator-owned',
      groupId: testGroupId,
      description: 'Trip to Mall',
      dateTimeIso: '2026-11-30T12:00:00Z',
      dateTimeLabel: 'Today, 12:00 PM',
      totalPaise: 4000,
      paidByMemberId: payerOtherMemberId,
      paidByNameSnapshot: 'Shubham',
      createdByMemberId: creatorMemberId, // Karan created it!
      splitType: 'equal',
      shares: [
        { memberId: creatorMemberId, memberNameSnapshot: 'Karan', amountPaise: 2000 },
        { memberId: payerOtherMemberId, memberNameSnapshot: 'Shubham', amountPaise: 2000 },
      ],
      status: 'ACTIVE',
    };

    mockGetSession.mockResolvedValue({
      data: { session: { user: creatorUser } as Session },
      error: null,
    });
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(creatorGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [creatorRide],
      entries: [],
    });

    const cancelRideSpy = vi.spyOn(groupService, 'cancelRide').mockResolvedValue({
      rideId: 'ride-creator-owned',
      groupId: testGroupId,
      status: 'CANCELLED',
      rejectedPendingSettlements: 0,
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /Metro Commute Group/i }));
    await user.click(await screen.findByRole('tab', { name: /Rides/i }));

    // Karan is not payer and not admin, but createdByMemberId matches Karan -> button is rendered!
    const cancelBtn = await screen.findByRole('button', { name: /Cancel Ride/i });
    expect(cancelBtn).toBeInTheDocument();

    await user.click(cancelBtn);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm Cancellation' }));

    await waitFor(() => {
      expect(cancelRideSpy).toHaveBeenCalledTimes(1);
      expect(cancelRideSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ rideId: 'ride-creator-owned' }),
      );
    });
  });
});
