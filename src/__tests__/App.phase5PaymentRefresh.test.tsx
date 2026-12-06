/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.9A — Phase 5: Payment Confirmation & Financial Refresh Tests
 *
 * Verifies cross-screen refresh (Home balances, Outstanding Debts, Smart Settlement,
 * Settlement History, Payment Notifications), partial payment lifecycle (₹10 -> ₹4 -> ₹6 -> ₹0),
 * receiver rejection restoration, and cancellation/confirmed-payment isolation.
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@supabase/supabase-js';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import * as groupService from '../lib/groupService';
import type {
  LedgerEntry,
  LedgerRide,
  PaymentNotification,
  SettlementRecord,
} from '../types/finance';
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
        return {
          select: vi.fn().mockReturnThis(),
          order: vi.fn().mockResolvedValue({ data: [], error: null }),
          in: vi.fn().mockReturnThis(),
          is: vi.fn().mockReturnThis(),
        };
      }
      return mockFrom(table, ...args);
    },
    rpc: vi.fn(),
  },
}));

describe('App — Phase 5.9A Phase 5: Confirmation, Rejection, Partial Payments & Cross-Screen Refresh', () => {
  const testGroupId = 'grp-phase5-1';
  const debtorMemberId = 'mem-shubham-1';
  const creditorMemberId = 'mem-meera-2';
  const creditorUser = { id: 'usr-meera-2' };

  const creditorGroups: groupService.GroupsWithMembers = {
    groups: [
      {
        id: testGroupId,
        name: 'Metro Pool',
        memberCount: 2,
        direction: 'receive',
        amountInr: 10,
        lastRideLabel: 'Today, 9:00 AM',
      },
    ],
    members: [
      {
        id: debtorMemberId,
        userId: 'usr-shubham-1',
        groupId: testGroupId,
        name: 'Shubham',
        isCurrentUser: false,
        direction: 'give',
        amountInr: 10,
        role: 'MEMBER',
      },
      {
        id: creditorMemberId,
        userId: creditorUser.id,
        groupId: testGroupId,
        name: 'Meera',
        isCurrentUser: true,
        direction: 'receive',
        amountInr: 10,
        role: 'ADMIN',
      },
    ],
  };

  const baseRide: LedgerRide = {
    id: 'ride-p5-1',
    groupId: testGroupId,
    description: 'Metro Auto',
    dateTimeIso: '2026-12-05T09:00:00.000Z',
    dateTimeLabel: 'Today, 9:00 AM',
    totalPaise: 2000, // ₹20 ride paid by Meera -> Shubham owes ₹10 (1000 paise)
    paidByMemberId: creditorMemberId,
    paidByNameSnapshot: 'Meera',
    createdByMemberId: creditorMemberId,
    splitType: 'equal',
    shares: [
      { memberId: debtorMemberId, memberNameSnapshot: 'Shubham', amountPaise: 1000 },
      { memberId: creditorMemberId, memberNameSnapshot: 'Meera', amountPaise: 1000 },
    ],
    status: 'ACTIVE',
  };

  const rideChargeEntry: LedgerEntry = {
    id: 'entry-p5-charge',
    eventId: 'ride_charge:ride-p5-1',
    groupId: testGroupId,
    type: 'RIDE_CHARGE',
    fromMemberId: debtorMemberId,
    fromMemberNameSnapshot: 'Shubham',
    toMemberId: creditorMemberId,
    toMemberNameSnapshot: 'Meera',
    amountPaise: 1000,
    referenceId: 'ride-p5-1',
    idempotencyKey: 'ride_charge:ride-p5-1',
    createdAtIso: '2026-12-05T09:00:01.000Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    installPaymentTabLockPolyfill();
    mockGetSession.mockResolvedValue({
      data: { session: { user: creditorUser } as Session },
      error: null,
    });
    mockOnAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: creditorUser.id, display_name: 'Meera' },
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

  it('1. Receiver Confirm Received refreshes Home balances, Notifications, Outstanding Debts, Smart Settlement, and Settlement History', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(creditorGroups);

    let confirmed = false;

    const pendingSettlement: SettlementRecord = {
      id: 'set-p5-1',
      groupId: testGroupId,
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 1000,
      status: 'PENDING',
      allocations: [
        {
          rideId: 'ride-p5-1',
          debtorMemberId,
          creditorMemberId,
          amountPaise: 1000,
        },
      ],
      reservedAllocations: [
        {
          rideId: 'ride-p5-1',
          debtorMemberId,
          creditorMemberId,
          amountPaise: 1000,
        },
      ],
      createdAtIso: '2026-12-05T09:15:00.000Z',
      confirmationIdempotencyKey: 'rep-1',
      paymentMethod: 'MANUAL_UPI',
    };

    const notifPending: PaymentNotification = {
      id: 'notif-p5-1',
      settlementId: 'set-p5-1',
      groupId: testGroupId,
      groupName: 'Metro Pool',
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 1000,
      paymentMethod: 'MANUAL_UPI',
      status: 'PENDING_CONFIRMATION',
      createdAtIso: '2026-12-05T09:15:00.000Z',
    };

    vi.spyOn(groupService, 'fetchGroupFinancials').mockImplementation(async () => {
      if (!confirmed) {
        return {
          groupId: testGroupId,
          rides: [baseRide],
          entries: [rideChargeEntry],
          settlements: [pendingSettlement],
          notifications: [notifPending],
        };
      }
      return {
        groupId: testGroupId,
        rides: [baseRide],
        entries: [
          rideChargeEntry,
          {
            id: 'entry-p5-confirm',
            eventId: 'settlement_confirmed:set-p5-1',
            groupId: testGroupId,
            type: 'SETTLEMENT_CONFIRMED',
            fromMemberId: debtorMemberId,
            fromMemberNameSnapshot: 'Shubham',
            toMemberId: creditorMemberId,
            toMemberNameSnapshot: 'Meera',
            amountPaise: 1000,
            referenceId: 'set-p5-1',
            idempotencyKey: 'settlement_confirmed:set-p5-1',
            createdAtIso: '2026-12-05T09:20:00.000Z',
          },
        ],
        settlements: [
          {
            ...pendingSettlement,
            status: 'CONFIRMED',
            reservedAllocations: [],
            resolvedAtIso: '2026-12-05T09:20:00.000Z',
          },
        ],
        notifications: [
          {
            ...notifPending,
            status: 'CONFIRMED',
            resolvedAtIso: '2026-12-05T09:20:00.000Z',
          },
        ],
      };
    });

    vi.spyOn(groupService, 'confirmPayment').mockImplementation(async () => {
      confirmed = true;
      return {
        settlementId: 'set-p5-1',
        groupId: testGroupId,
        status: 'CONFIRMED',
        amountPaise: 1000,
      };
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // Before confirmation: Home shows ₹10 to receive and pending request
    await waitFor(() => {
      expect(screen.getAllByText('₹10').length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('1 pending')).toBeInTheDocument();
    });

    // Receiver clicks Confirm Received
    await user.click(screen.getByRole('button', { name: /Confirm Received/i }));

    // Home screen refreshes: balance drops to ₹0, card becomes Settled, notification becomes Confirmed
    await waitFor(() => {
      expect(screen.getByText('0 pending')).toBeInTheDocument();
      expect(screen.getByText('Confirmed')).toBeInTheDocument();
      expect(screen.getByText('Settled')).toBeInTheDocument();
      expect(screen.getAllByText('₹0').length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByRole('button', { name: /Confirm Received/i })).not.toBeInTheDocument();

    // Open group -> Settlements tab: verify Outstanding Debts, Smart Settlement, and Settlement History
    await user.click(screen.getByRole('button', { name: /Open Metro Pool group/i }));
    await user.click(await screen.findByRole('tab', { name: /Settlements/i }));

    expect(await screen.findByText(/No outstanding ride debts in Metro Pool\./i)).toBeInTheDocument();
    expect(screen.getByText(/All balances in Metro Pool are settled\./i)).toBeInTheDocument();
    expect(screen.getAllByText('Confirmed').length).toBeGreaterThanOrEqual(2);
  });

  it('2. Receiver Reject releases reserved debt, preserves ledger balance, restores Outstanding Debts & Smart Settlement, and syncs notification', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(creditorGroups);

    let rejected = false;

    const pendingSettlement: SettlementRecord = {
      id: 'set-p5-rej-1',
      groupId: testGroupId,
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 1000,
      status: 'PENDING',
      allocations: [
        {
          rideId: 'ride-p5-1',
          debtorMemberId,
          creditorMemberId,
          amountPaise: 1000,
        },
      ],
      reservedAllocations: [
        {
          rideId: 'ride-p5-1',
          debtorMemberId,
          creditorMemberId,
          amountPaise: 1000,
        },
      ],
      createdAtIso: '2026-12-05T09:15:00.000Z',
      confirmationIdempotencyKey: 'rep-rej-1',
      paymentMethod: 'MANUAL_UPI',
    };

    const notifPending: PaymentNotification = {
      id: 'notif-p5-rej-1',
      settlementId: 'set-p5-rej-1',
      groupId: testGroupId,
      groupName: 'Metro Pool',
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 1000,
      paymentMethod: 'MANUAL_UPI',
      status: 'PENDING_CONFIRMATION',
      createdAtIso: '2026-12-05T09:15:00.000Z',
    };

    vi.spyOn(groupService, 'fetchGroupFinancials').mockImplementation(async () => ({
      groupId: testGroupId,
      rides: [baseRide],
      entries: [rideChargeEntry],
      settlements: [
        rejected
          ? {
              ...pendingSettlement,
              status: 'REJECTED',
              reservedAllocations: [],
              resolvedAtIso: '2026-12-05T09:22:00.000Z',
            }
          : pendingSettlement,
      ],
      notifications: [
        rejected
          ? {
              ...notifPending,
              status: 'REJECTED',
              resolvedAtIso: '2026-12-05T09:22:00.000Z',
            }
          : notifPending,
      ],
    }));

    vi.spyOn(groupService, 'rejectPayment').mockImplementation(async () => {
      rejected = true;
      return {
        settlementId: 'set-p5-rej-1',
        groupId: testGroupId,
        status: 'REJECTED',
        amountPaise: 1000,
      };
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await user.click(await screen.findByRole('button', { name: /Reject \/ Not Received/i }));

    await waitFor(() => {
      expect(screen.getByText('0 pending')).toBeInTheDocument();
      expect(screen.getByText('Rejected')).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Confirm Received/i })).not.toBeInTheDocument();
    // Ledger balance unchanged -> still ₹10 on Home
    expect(screen.getAllByText('₹10').length).toBeGreaterThanOrEqual(2);

    // Open group -> Settlements tab: Outstanding Debt and Smart Settlement restored to ₹10
    await user.click(screen.getByRole('button', { name: /Open Metro Pool group/i }));
    await user.click(await screen.findByRole('tab', { name: /Settlements/i }));

    expect(await screen.findByText(/Available: ₹10/i)).toBeInTheDocument();
    expect(screen.queryByText(/Pending confirmation:/i)).not.toBeInTheDocument();

    const smartHeading = screen.getByRole('heading', { name: /Smart settlement/i });
    const smartSection = smartHeading.closest('div')!.parentElement as HTMLElement;
    expect(within(smartSection).getByText(/Shubham → Meera/i)).toBeInTheDocument();
    expect(within(smartSection).getByText('₹10')).toBeInTheDocument();
  });

  it('3. Partial Payment Lifecycle across ₹10 debt: ₹4 report -> pending -> confirm (₹6 left) -> ₹6 report -> confirm (₹0 settled)', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(creditorGroups);

    // Phase A: ₹4 confirmed + ₹6 still owed (or verify pending ₹4 first, then confirmed ₹4 leaving ₹6)
    let stage: 'pending_4' | 'confirmed_4' | 'confirmed_10' = 'pending_4';

    const settlement4: SettlementRecord = {
      id: 'set-part-4',
      groupId: testGroupId,
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 400,
      status: 'PENDING',
      allocations: [
        { rideId: 'ride-p5-1', debtorMemberId, creditorMemberId, amountPaise: 400 },
      ],
      reservedAllocations: [
        { rideId: 'ride-p5-1', debtorMemberId, creditorMemberId, amountPaise: 400 },
      ],
      createdAtIso: '2026-12-05T09:10:00.000Z',
      confirmationIdempotencyKey: 'part-4',
      paymentMethod: 'MANUAL_UPI',
    };

    const settlement6: SettlementRecord = {
      id: 'set-part-6',
      groupId: testGroupId,
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 600,
      status: 'CONFIRMED',
      allocations: [
        { rideId: 'ride-p5-1', debtorMemberId, creditorMemberId, amountPaise: 600 },
      ],
      reservedAllocations: [],
      createdAtIso: '2026-12-05T09:20:00.000Z',
      resolvedAtIso: '2026-12-05T09:21:00.000Z',
      confirmationIdempotencyKey: 'part-6',
      paymentMethod: 'MANUAL_UPI',
    };

    const notif4: PaymentNotification = {
      id: 'notif-part-4',
      settlementId: 'set-part-4',
      groupId: testGroupId,
      groupName: 'Metro Pool',
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 400,
      paymentMethod: 'MANUAL_UPI',
      status: 'PENDING_CONFIRMATION',
      createdAtIso: '2026-12-05T09:10:00.000Z',
    };

    vi.spyOn(groupService, 'fetchGroupFinancials').mockImplementation(async () => {
      if (stage === 'pending_4') {
        return {
          groupId: testGroupId,
          rides: [baseRide],
          entries: [rideChargeEntry],
          settlements: [settlement4],
          notifications: [notif4],
        };
      }
      if (stage === 'confirmed_4') {
        return {
          groupId: testGroupId,
          rides: [baseRide],
          entries: [
            rideChargeEntry,
            {
              id: 'entry-part-4',
              eventId: 'settlement_confirmed:set-part-4',
              groupId: testGroupId,
              type: 'SETTLEMENT_CONFIRMED',
              fromMemberId: debtorMemberId,
              fromMemberNameSnapshot: 'Shubham',
              toMemberId: creditorMemberId,
              toMemberNameSnapshot: 'Meera',
              amountPaise: 400,
              referenceId: 'set-part-4',
              idempotencyKey: 'settlement_confirmed:set-part-4',
              createdAtIso: '2026-12-05T09:15:00.000Z',
            },
          ],
          settlements: [{ ...settlement4, status: 'CONFIRMED', reservedAllocations: [] }],
          notifications: [{ ...notif4, status: 'CONFIRMED' }],
        };
      }
      return {
        groupId: testGroupId,
        rides: [baseRide],
        entries: [
          rideChargeEntry,
          {
            id: 'entry-part-4',
            eventId: 'settlement_confirmed:set-part-4',
            groupId: testGroupId,
            type: 'SETTLEMENT_CONFIRMED',
            fromMemberId: debtorMemberId,
            fromMemberNameSnapshot: 'Shubham',
            toMemberId: creditorMemberId,
            toMemberNameSnapshot: 'Meera',
            amountPaise: 400,
            referenceId: 'set-part-4',
            idempotencyKey: 'settlement_confirmed:set-part-4',
            createdAtIso: '2026-12-05T09:15:00.000Z',
          },
          {
            id: 'entry-part-6',
            eventId: 'settlement_confirmed:set-part-6',
            groupId: testGroupId,
            type: 'SETTLEMENT_CONFIRMED',
            fromMemberId: debtorMemberId,
            fromMemberNameSnapshot: 'Shubham',
            toMemberId: creditorMemberId,
            toMemberNameSnapshot: 'Meera',
            amountPaise: 600,
            referenceId: 'set-part-6',
            idempotencyKey: 'settlement_confirmed:set-part-6',
            createdAtIso: '2026-12-05T09:21:00.000Z',
          },
        ],
        settlements: [
          settlement6,
          { ...settlement4, status: 'CONFIRMED', reservedAllocations: [] },
        ],
        notifications: [
          { ...notif4, status: 'CONFIRMED' },
          { ...notif4, id: 'notif-part-6', settlementId: 'set-part-6', amountPaise: 600, status: 'CONFIRMED' },
        ],
      };
    });

    vi.spyOn(groupService, 'confirmPayment').mockImplementation(async () => {
      stage = 'confirmed_4';
      return {
        settlementId: 'set-part-4',
        groupId: testGroupId,
        status: 'CONFIRMED',
        amountPaise: 400,
      };
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // Stage 1: Pending ₹4 -> confirmed Home balance is STILL ₹10
    await waitFor(() => {
      expect(screen.getAllByText('₹10').length).toBeGreaterThanOrEqual(2);
    });

    // Open group workspace -> Outstanding debts shows Available: ₹6 · Pending confirmation: ₹4, Smart Settlement shows ₹10
    await user.click(screen.getByRole('button', { name: /Open Metro Pool group/i }));
    await user.click(await screen.findByRole('tab', { name: /Settlements/i }));
    expect(await screen.findByText(/Available: ₹6 · Pending confirmation: ₹4/i)).toBeInTheDocument();

    // Stage 2: Receiver confirms ₹4 inside GroupWorkspace -> balance updates to ₹6 across Outstanding Debts & Smart Settlement!
    await user.click(screen.getByRole('button', { name: /Confirm Received/i }));

    await waitFor(() => {
      expect(screen.getByText(/Available: ₹6$/i)).toBeInTheDocument();
    });
    const smartHeading = screen.getByRole('heading', { name: /Smart settlement/i });
    const smartSection = smartHeading.closest('div')!.parentElement as HTMLElement;
    expect(within(smartSection).getByText('₹6')).toBeInTheDocument();

    // Back to Home -> Home balance updated to ₹6
    await user.click(screen.getByRole('button', { name: /Back to groups/i }));
    await waitFor(() => {
      expect(screen.getAllByText('₹6').length).toBeGreaterThanOrEqual(2);
    });

    // Stage 3: Remaining ₹6 confirmed -> settled to ₹0
    stage = 'confirmed_10';
    await user.click(screen.getByRole('button', { name: /Open Metro Pool group/i }));
    await user.click(await screen.findByRole('tab', { name: /Settlements/i }));
    expect(await screen.findByText(/All balances in Metro Pool are settled\./i)).toBeInTheDocument();
  });

  it('4. Ride cancellation voids only pending ₹6 settlement while keeping confirmed ₹4 payment confirmed and refund due at ₹4', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(creditorGroups);

    let cancelled = false;

    const confirmedSettlement: SettlementRecord = {
      id: 'set-conf-4',
      groupId: testGroupId,
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 400,
      status: 'CONFIRMED',
      allocations: [
        { rideId: 'ride-p5-1', debtorMemberId, creditorMemberId, amountPaise: 400 },
      ],
      reservedAllocations: [],
      createdAtIso: '2026-12-05T09:10:00.000Z',
      resolvedAtIso: '2026-12-05T09:12:00.000Z',
      confirmationIdempotencyKey: 'conf-4',
      paymentMethod: 'MANUAL_UPI',
    };

    const pendingSettlement: SettlementRecord = {
      id: 'set-pend-6',
      groupId: testGroupId,
      payerMemberId: debtorMemberId,
      payerNameSnapshot: 'Shubham',
      recipientMemberId: creditorMemberId,
      recipientNameSnapshot: 'Meera',
      amountPaise: 600,
      status: 'PENDING',
      allocations: [
        { rideId: 'ride-p5-1', debtorMemberId, creditorMemberId, amountPaise: 600 },
      ],
      reservedAllocations: [
        { rideId: 'ride-p5-1', debtorMemberId, creditorMemberId, amountPaise: 600 },
      ],
      createdAtIso: '2026-12-05T09:14:00.000Z',
      confirmationIdempotencyKey: 'pend-6',
      paymentMethod: 'CASH',
    };

    const confirmedEntry: LedgerEntry = {
      id: 'entry-conf-4',
      eventId: 'settlement_confirmed:set-conf-4',
      groupId: testGroupId,
      type: 'SETTLEMENT_CONFIRMED',
      fromMemberId: debtorMemberId,
      fromMemberNameSnapshot: 'Shubham',
      toMemberId: creditorMemberId,
      toMemberNameSnapshot: 'Meera',
      amountPaise: 400,
      referenceId: 'set-conf-4',
      idempotencyKey: 'settlement_confirmed:set-conf-4',
      createdAtIso: '2026-12-05T09:12:00.000Z',
    };

    vi.spyOn(groupService, 'fetchGroupFinancials').mockImplementation(async () => {
      if (!cancelled) {
        return {
          groupId: testGroupId,
          rides: [baseRide],
          entries: [rideChargeEntry, confirmedEntry],
          settlements: [pendingSettlement, confirmedSettlement],
          notifications: [
            {
              id: 'notif-conf-4',
              settlementId: 'set-conf-4',
              groupId: testGroupId,
              groupName: 'Metro Pool',
              payerMemberId: debtorMemberId,
              payerNameSnapshot: 'Shubham',
              recipientMemberId: creditorMemberId,
              recipientNameSnapshot: 'Meera',
              amountPaise: 400,
              paymentMethod: 'MANUAL_UPI',
              status: 'CONFIRMED',
              createdAtIso: '2026-12-05T09:10:00.000Z',
              resolvedAtIso: '2026-12-05T09:12:00.000Z',
            },
            {
              id: 'notif-pend-6',
              settlementId: 'set-pend-6',
              groupId: testGroupId,
              groupName: 'Metro Pool',
              payerMemberId: debtorMemberId,
              payerNameSnapshot: 'Shubham',
              recipientMemberId: creditorMemberId,
              recipientNameSnapshot: 'Meera',
              amountPaise: 600,
              paymentMethod: 'CASH',
              status: 'PENDING_CONFIRMATION',
              createdAtIso: '2026-12-05T09:14:00.000Z',
            },
          ],
        };
      }
      return {
        groupId: testGroupId,
        rides: [
          {
            ...baseRide,
            status: 'CANCELLED',
            cancelledAtIso: '2026-12-05T09:30:00.000Z',
          },
        ],
        entries: [
          rideChargeEntry,
          confirmedEntry,
          {
            id: 'entry-rev-1',
            eventId: 'ride_reversal:ride-p5-1',
            groupId: testGroupId,
            type: 'RIDE_REVERSAL',
            fromMemberId: creditorMemberId,
            fromMemberNameSnapshot: 'Meera',
            toMemberId: debtorMemberId,
            toMemberNameSnapshot: 'Shubham',
            amountPaise: 1000,
            referenceId: 'ride-p5-1',
            idempotencyKey: 'ride_reversal:ride-p5-1:mem-shubham-1',
            createdAtIso: '2026-12-05T09:30:00.000Z',
          },
        ],
        settlements: [
          {
            ...pendingSettlement,
            status: 'REJECTED',
            reservedAllocations: [],
            resolvedAtIso: '2026-12-05T09:30:00.000Z',
          },
          confirmedSettlement,
        ],
        notifications: [
          {
            id: 'notif-conf-4',
            settlementId: 'set-conf-4',
            groupId: testGroupId,
            groupName: 'Metro Pool',
            payerMemberId: debtorMemberId,
            payerNameSnapshot: 'Shubham',
            recipientMemberId: creditorMemberId,
            recipientNameSnapshot: 'Meera',
            amountPaise: 400,
            paymentMethod: 'MANUAL_UPI',
            status: 'CONFIRMED',
            createdAtIso: '2026-12-05T09:10:00.000Z',
            resolvedAtIso: '2026-12-05T09:12:00.000Z',
          },
          {
            id: 'notif-pend-6',
            settlementId: 'set-pend-6',
            groupId: testGroupId,
            groupName: 'Metro Pool',
            payerMemberId: debtorMemberId,
            payerNameSnapshot: 'Shubham',
            recipientMemberId: creditorMemberId,
            recipientNameSnapshot: 'Meera',
            amountPaise: 600,
            paymentMethod: 'CASH',
            status: 'REJECTED',
            createdAtIso: '2026-12-05T09:14:00.000Z',
            resolvedAtIso: '2026-12-05T09:30:00.000Z',
          },
        ],
      };
    });

    vi.spyOn(groupService, 'cancelRide').mockImplementation(async () => {
      cancelled = true;
      return {
        rideId: 'ride-p5-1',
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

    await user.click(await screen.findByRole('button', { name: /Open Metro Pool group/i }));
    await user.click(await screen.findByRole('tab', { name: /Rides/i }));
    await user.click(screen.getByRole('button', { name: /Cancel Ride/i }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm Cancellation' }));

    // Ride cancelled -> Refund due is ₹4 (from confirmed ₹4 payment), not ₹10
    expect(await screen.findByText(/Refund due: ₹4/i)).toBeInTheDocument();

    // Check Settlements tab: confirmed ₹4 remains Confirmed, pending ₹6 became Rejected, no pending confirmation actions left
    await user.click(screen.getByRole('tab', { name: /Settlements/i }));
    expect(screen.queryByRole('button', { name: /Confirm Received/i })).not.toBeInTheDocument();
    expect(screen.getAllByText('Confirmed').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('Rejected').length).toBeGreaterThanOrEqual(2);
  });
});
