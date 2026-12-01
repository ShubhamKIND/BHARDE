/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.6.3 — Real Ride Creation Integration Tests
 */

import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@supabase/supabase-js';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import * as groupService from '../lib/groupService';

let authStateCallback: ((event: string, session: unknown) => void) | null = null;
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

describe('App — Phase 5.6.3 Real Ride Creation', () => {
  const testUser = { id: 'usr-11111111-1111-4111-8111-111111111111' };

  const testGroupId = 'grp-22222222-2222-4222-8222-222222222222';
  const group2Id = 'grp-33333333-3333-4333-8333-333333333333';
  const payerMemberId = 'mem-11111111-1111-4111-8111-111111111111';
  const passengerMemberId = 'mem-22222222-2222-4222-8222-222222222222';

  const testGroups: groupService.GroupsWithMembers = {
    groups: [
      {
        id: testGroupId,
        name: 'Metro Commute Group',
        memberCount: 2,
        direction: 'receive',
        amountInr: 0,
        lastRideLabel: '',
      },
      {
        id: group2Id,
        name: 'Weekend Travelers',
        memberCount: 2,
        direction: 'receive',
        amountInr: 0,
        lastRideLabel: '',
      },
    ],
    members: [
      {
        id: payerMemberId,
        groupId: testGroupId,
        name: 'Shubham',
        isCurrentUser: true,
        direction: 'settled',
        amountInr: 0,
        role: 'ADMIN',
      },
      {
        id: passengerMemberId,
        groupId: testGroupId,
        name: 'Meera',
        isCurrentUser: false,
        direction: 'settled',
        amountInr: 0,
        role: 'MEMBER',
      },
      {
        id: 'mem-33333333-3333-4333-8333-333333333333',
        groupId: group2Id,
        name: 'Shubham',
        isCurrentUser: true,
        direction: 'settled',
        amountInr: 0,
        role: 'ADMIN',
      },
      {
        id: 'mem-44444444-4444-4444-8444-444444444444',
        groupId: group2Id,
        name: 'Rahul',
        isCurrentUser: false,
        direction: 'settled',
        amountInr: 0,
        role: 'MEMBER',
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authStateCallback = null;
    // Clear localStorage between tests to prevent pending submission cross-contamination
    localStorage.clear();
    mockOnAuthStateChange.mockImplementation((callback) => {
      authStateCallback = callback;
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

  it('successfully creates an equal-split ride via Supabase RPC and hydrates financials', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);

    const initialFinancials: groupService.GroupFinancials = {
      groupId: testGroupId,
      rides: [],
      entries: [],
    };

    const hydratedFinancials: groupService.GroupFinancials = {
      groupId: testGroupId,
      rides: [
        {
          id: 'ride-created-1',
          groupId: testGroupId,
          description: 'Station to Metro Gate',
          dateTimeIso: '2026-11-29T10:00:00Z',
          dateTimeLabel: 'Today, 10:00 AM',
          totalPaise: 8000,
          paidByMemberId: payerMemberId,
          paidByNameSnapshot: 'Shubham',
          splitType: 'equal',
          shares: [
            { memberId: payerMemberId, memberNameSnapshot: 'Shubham', amountPaise: 4000 },
            { memberId: passengerMemberId, memberNameSnapshot: 'Meera', amountPaise: 4000 },
          ],
          status: 'ACTIVE',
        },
      ],
      entries: [
        {
          id: 'le-created-1',
          eventId: 'ride_charge:ride-created-1',
          groupId: testGroupId,
          type: 'RIDE_CHARGE',
          fromMemberId: passengerMemberId,
          fromMemberNameSnapshot: 'Meera',
          toMemberId: payerMemberId,
          toMemberNameSnapshot: 'Shubham',
          amountPaise: 4000,
          referenceId: 'ride-created-1',
          idempotencyKey: 'charge-key-1',
          createdAtIso: '2026-11-29T10:00:01Z',
        },
      ],
    };

    const fetchFinSpy = vi
      .spyOn(groupService, 'fetchGroupFinancials')
      .mockResolvedValueOnce(initialFinancials) // initial group 1
      .mockResolvedValueOnce(initialFinancials) // initial group 2
      .mockResolvedValueOnce(hydratedFinancials); // after creation refresh

    const createRideSpy = vi.spyOn(groupService, 'createRide').mockResolvedValue({
      rideId: 'ride-created-1',
      groupId: testGroupId,
      status: 'ACTIVE',
      totalPaise: 8000,
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // Wait for groups to render on Home
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    // Open Add Ride modal from header/desktop button
    const addRideBtn = screen.getAllByRole('button', { name: /Add Ride/i })[0];
    await user.click(addRideBtn);

    // Wait for Add Ride modal
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Select Group|Add Ride/i })).toBeInTheDocument();
    });

    // If on group selection step, choose Metro Commute Group inside modal
    const modalDialog = await screen.findByRole('dialog');
    const groupSelectBtn = within(modalDialog).queryByRole('button', { name: /Metro Commute Group/i });
    if (groupSelectBtn) {
      await user.click(groupSelectBtn);
    }

    // Fill form: total fare ₹80
    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.clear(fareInput);
    await user.type(fareInput, '80');

    // Fill optional description
    const descInput = screen.getByLabelText(/Description/i);
    await user.type(descInput, 'Station to Metro Gate');

    // Select passengers (both Shubham and Meera)
    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    const shubhamBtn = within(passengersFieldset).getByRole('button', { name: /Shubham/i });
    const meeraBtn = within(passengersFieldset).getByRole('button', { name: /Meera/i });
    await user.click(shubhamBtn);
    await user.click(meeraBtn);

    // Click Review Split
    const reviewBtn = screen.getByRole('button', { name: /Review Split/i });
    await user.click(reviewBtn);

    // Verify preview step is shown
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Review Split' })).toBeInTheDocument();
    });

    // Confirm Ride
    const confirmBtn = screen.getByRole('button', { name: /Confirm Ride/i });
    await user.click(confirmBtn);

    // Verify createRide was called with correct payload and shares
    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(1);
    });

    expect(createRideSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupId: testGroupId,
        paidByMemberId: payerMemberId,
        description: 'Station to Metro Gate',
        totalPaise: 8000,
        splitType: 'equal',
        shares: expect.arrayContaining([
          { memberId: payerMemberId, amountPaise: 4000 },
          { memberId: passengerMemberId, amountPaise: 4000 },
        ]),
        idempotencyKey: expect.any(String),
      }),
    );

    // Modal should close upon success
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Review Split' })).toBeNull();
    });

    // Financials should be refreshed
    expect(fetchFinSpy).toHaveBeenCalledWith(expect.anything(), testGroupId);
  });

  it('uses default description if left blank', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    const createRideSpy = vi.spyOn(groupService, 'createRide').mockResolvedValue({
      rideId: 'ride-desc-test',
      groupId: testGroupId,
      status: 'ACTIVE',
      totalPaise: 4000,
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    const addRideBtn = screen.getAllByRole('button', { name: /Add Ride/i })[0];
    await user.click(addRideBtn);

    const modal = await screen.findByRole('dialog');
    const groupSelectBtn = within(modal).getByRole('button', { name: /Metro Commute Group/i });
    await user.click(groupSelectBtn);

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.clear(fareInput);
    await user.type(fareInput, '40');

    // Leave description blank!
    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(1);
    });

    expect(createRideSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        description: 'Shared rickshaw ride',
      }),
    );
  });

  it('preserves form values and reuses the same idempotency key across retries on error', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    let firstKey = '';
    let secondKey = '';

    const createRideSpy = vi
      .spyOn(groupService, 'createRide')
      .mockImplementationOnce(async (_client, input) => {
        firstKey = input.idempotencyKey ?? '';
        throw new Error('Network request timed out');
      })
      .mockImplementationOnce(async (_client, input) => {
        secondKey = input.idempotencyKey ?? '';
        return {
          rideId: 'ride-retry-success',
          groupId: testGroupId,
          status: 'ACTIVE',
          totalPaise: 5000,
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

    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.clear(fareInput);
    await user.type(fareInput, '50');

    const descInput = screen.getByLabelText(/Description/i);
    await user.type(descInput, 'Late night rickshaw');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));

    // Attempt 1: Fails with network timeout
    const confirmBtn = await screen.findByRole('button', { name: /Confirm Ride/i });
    await user.click(confirmBtn);

    // Verify error is shown in modal
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Network request timed out');
    });

    // Form modal remains open and button is re-enabled
    expect(confirmBtn).toBeEnabled();

    // Attempt 2: Retry with same submission
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(2);
    });

    // Crucial requirement: idempotency key MUST be identical across retries!
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBeTruthy();
    expect(firstKey).toBe(secondKey);

    // Modal closes on success
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Review Split' })).toBeNull();
    });
  });

  it('prevents repeated submissions while in-flight', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    let resolveCreate!: (val: groupService.CreateRideResult) => void;
    const createPromise = new Promise<groupService.CreateRideResult>((resolve) => {
      resolveCreate = resolve;
    });

    const createRideSpy = vi
      .spyOn(groupService, 'createRide')
      .mockReturnValue(createPromise);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '50');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));

    const confirmBtn = await screen.findByRole('button', { name: /Confirm Ride/i });
    await user.click(confirmBtn);

    // While in flight, button is disabled / shows Saving...
    expect(confirmBtn).toBeDisabled();
    expect(confirmBtn).toHaveTextContent('Saving...');

    // Attempting a second click has no effect
    await user.click(confirmBtn);
    expect(createRideSpy).toHaveBeenCalledTimes(1);

    // Resolve in-flight request
    resolveCreate({
      rideId: 'ride-in-flight',
      groupId: testGroupId,
      status: 'ACTIVE',
      totalPaise: 5000,
    });

    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Review Split' })).toBeNull();
    });
  });

  it('does not insert ride locally before server confirmation and leaves state untouched on failure', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    vi.spyOn(groupService, 'createRide').mockRejectedValue(
      new Error('The payer is not an active member of this group.'),
    );

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '50');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'The payer is not an active member of this group.',
      );
    });

    // Close modal
    const closeBtn = screen.getByRole('button', { name: /Close modal/i });
    await user.click(closeBtn);

    // No ride should appear in Recent activity on Home screen
    expect(screen.queryByText('Ride added')).toBeNull();
  });

  it('supports custom split with explicit passenger allocations', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    const createRideSpy = vi.spyOn(groupService, 'createRide').mockResolvedValue({
      rideId: 'ride-custom-1',
      groupId: testGroupId,
      status: 'ACTIVE',
      totalPaise: 10000,
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.clear(fareInput);
    await user.type(fareInput, '100');

    // Select both passengers
    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Shubham/i }));
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    // Switch to Custom Split
    const customSplitRadio = screen.getByRole('radio', { name: /Custom Split/i });
    await user.click(customSplitRadio);

    // Enter custom amounts: ₹60 for Shubham, ₹40 for Meera
    // Labels are htmlFor="custom-share-{id}" with text = passenger name only
    const shubhamCustomInput = screen.getByLabelText('Shubham');
    const meeraCustomInput = screen.getByLabelText('Meera');

    await user.clear(shubhamCustomInput);
    await user.type(shubhamCustomInput, '60');
    await user.clear(meeraCustomInput);
    await user.type(meeraCustomInput, '40');

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(1);
    });

    expect(createRideSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupId: testGroupId,
        totalPaise: 10000,
        splitType: 'custom',
        shares: expect.arrayContaining([
          { memberId: payerMemberId, amountPaise: 6000 },
          { memberId: passengerMemberId, amountPaise: 4000 },
        ]),
      }),
    );
  });

  it('maintains cross-group isolation when creating a ride', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    const fetchFinSpy = vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    vi.spyOn(groupService, 'createRide').mockResolvedValue({
      rideId: 'ride-isolation-1',
      groupId: testGroupId,
      status: 'ACTIVE',
      totalPaise: 3000,
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    fetchFinSpy.mockClear();

    // Create ride in Metro Commute Group
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '30');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'Review Split' })).toBeNull();
    });

    // Verify only the target group's financials are refreshed
    expect(fetchFinSpy).toHaveBeenCalledWith(expect.anything(), testGroupId);
    expect(fetchFinSpy).not.toHaveBeenCalledWith(expect.anything(), group2Id);
  });

  it('preserves the same key and payload when closing and reopening after an uncertain failure, and retrying reuses the same key', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    let firstKey = '';
    let secondKey = '';

    const createRideSpy = vi
      .spyOn(groupService, 'createRide')
      .mockImplementationOnce(async (_client, input) => {
        firstKey = input.idempotencyKey ?? '';
        throw new Error('Network connection dropped');
      })
      .mockImplementationOnce(async (_client, input) => {
        secondKey = input.idempotencyKey ?? '';
        return {
          rideId: 'ride-recovered-1',
          groupId: testGroupId,
          status: 'ACTIVE',
          totalPaise: 7500,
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

    // 1. Open modal and fill ride
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.clear(fareInput);
    await user.type(fareInput, '75');

    const descInput = screen.getByLabelText(/Description/i);
    await user.type(descInput, 'Uncertain network ride');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));

    // Submit attempt 1 -> fails with network error
    const confirmBtn = await screen.findByRole('button', { name: /Confirm Ride/i });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Network connection dropped');
    });

    // 2. User closes modal without resolving the uncertain submission
    const closeBtn = screen.getByRole('button', { name: /Close modal/i });
    await user.click(closeBtn);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // 3. User reopens Add Ride modal -> MUST recover the pending submission!
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);

    const reopenedModal = await screen.findByRole('dialog');
    expect(reopenedModal).toBeInTheDocument();

    // Verify it opened directly to preview step with recovered details
    expect(within(reopenedModal).getByRole('heading', { name: 'Review Split' })).toBeInTheDocument();
    expect(within(reopenedModal).getByText(/Pending submission recovered/i)).toBeInTheDocument();
    expect(within(reopenedModal).getByText('Uncertain network ride')).toBeInTheDocument();

    // Verify payload is NOT editable directly ("Back / Edit" and "Abandon" not shown, only "Close")
    expect(within(reopenedModal).queryByRole('button', { name: 'Back / Edit' })).toBeNull();
    expect(within(reopenedModal).queryByRole('button', { name: /Abandon/i })).toBeNull();
    expect(within(reopenedModal).getByRole('button', { name: 'Close' })).toBeInTheDocument();

    // 4. Retry the recovered submission
    const retryBtn = within(reopenedModal).getByRole('button', { name: /Confirm Ride/i });
    await user.click(retryBtn);

    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(2);
    });

    // The key across closing and reopening MUST be identical!
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBeTruthy();
    expect(secondKey).toBe(firstKey);

    // After success, modal closes
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('survives browser refresh and process restart by recovering pending submission from storage', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    let submittedKey = '';
    const createRideSpy = vi
      .spyOn(groupService, 'createRide')
      .mockImplementationOnce(async (_client, input) => {
        submittedKey = input.idempotencyKey ?? '';
        throw new Error('Connection reset by peer');
      });

    // Mount 1 (initial session)
    const { unmount } = render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '85');

    const descInput = screen.getByLabelText(/Description/i);
    await user.type(descInput, 'Pre-reload ride');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Connection reset by peer');
    });

    // Simulate browser reload / process restart: unmount and remount fresh tree
    unmount();

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    // Reopen Add Ride in the new session -> MUST restore from durable storage!
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);

    const restoredModal = await screen.findByRole('dialog');
    expect(restoredModal).toBeInTheDocument();
    expect(within(restoredModal).getByText(/Pending submission recovered/i)).toBeInTheDocument();
    expect(within(restoredModal).getByText('Pre-reload ride')).toBeInTheDocument();

    // Retry after reload -> uses exact same idempotency key
    let retryKey = '';
    createRideSpy.mockImplementationOnce(async (_client, input) => {
      retryKey = input.idempotencyKey ?? '';
      return {
        rideId: 'ride-reload-resolved',
        groupId: testGroupId,
        status: 'ACTIVE',
        totalPaise: 8500,
      };
    });

    await user.click(within(restoredModal).getByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(2);
    });

    expect(submittedKey).toBeTruthy();
    expect(retryKey).toBe(submittedKey);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('prevents duplicate creation by replaying backend idempotency result when initial request committed', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    // Backend committed the ride on first attempt, but response dropped
    const backendCommittedRide: groupService.CreateRideResult = {
      rideId: 'ride-server-committed-1',
      groupId: testGroupId,
      status: 'ACTIVE',
      totalPaise: 5000,
    };

    let firstKey = '';
    let retryKey = '';

    const createRideSpy = vi
      .spyOn(groupService, 'createRide')
      .mockImplementationOnce(async (_client, input) => {
        firstKey = input.idempotencyKey ?? '';
        // Throws timeout error after server committed
        throw new Error('504 Gateway Timeout');
      })
      .mockImplementationOnce(async (_client, input) => {
        retryKey = input.idempotencyKey ?? '';
        // Backend recognizes idempotency key replay and returns cached committed ride without duplicating
        return backendCommittedRide;
      });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '50');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('504 Gateway Timeout');
    });

    // Close modal
    await user.click(screen.getByRole('button', { name: /Close modal/i }));

    // Reopen and retry
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const reopenedModal = await screen.findByRole('dialog');

    await user.click(within(reopenedModal).getByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(2);
    });

    // Both requests sent identical key
    expect(retryKey).toBe(firstKey);

    // Modal closes and pending state is purged
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('protects group isolation: blocks Group B creation when Group A has an unresolved submission and provides safe resolution', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    vi.spyOn(groupService, 'createRide').mockRejectedValueOnce(
      new Error('Temporary network partition'),
    );

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    // 1. Submit ride in Group A (Metro Commute Group) -> fails with network error
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '45');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Temporary network partition');
    });

    // Close modal
    await user.click(screen.getByRole('button', { name: /Close modal/i }));

    // 2. User navigates to Group B (Weekend Travelers)
    await user.click(screen.getByRole('button', { name: /Weekend Travelers/i }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Weekend Travelers' })).toBeInTheDocument();
    });

    // 3. User clicks "Add Ride" inside Group B
    // MUST NOT open as a ride form for Group B!
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);

    const conflictModal = await screen.findByRole('dialog');
    expect(conflictModal).toBeInTheDocument();

    // Displays clear, actionable conflict view identifying both groups
    expect(within(conflictModal).getByRole('heading', { name: 'Unresolved Submission in Another Group' })).toBeInTheDocument();
    expect(within(conflictModal).getByText(/Unresolved Ride in Metro Commute Group/i)).toBeInTheDocument();
    expect(within(conflictModal).getByText(/Weekend Travelers/i)).toBeInTheDocument();

    // Verify it provides a safe way to resolve the Group A submission
    const goToGroupABtn = within(conflictModal).getByRole('button', {
      name: /Go to Metro Commute Group Submission/i,
    });
    expect(goToGroupABtn).toBeInTheDocument();

    // 4. Click Go to Group A Submission
    await user.click(goToGroupABtn);

    // Switches safely to Group A preview without losing or overwriting Group A's pending data
    expect(within(conflictModal).getByRole('heading', { name: 'Review Split' })).toBeInTheDocument();
    expect(within(conflictModal).getByText(/Metro Commute Group/i)).toBeInTheDocument();
    expect(within(conflictModal).getAllByText(/₹45/i).length).toBeGreaterThan(0);
  });

  it('handles malformed or corrupt persisted data in storage safely without crashing', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    // Populate corrupt data in localStorage
    const storageKey = `bharde:pending_ride:${testUser.id}`;
    window.localStorage.setItem(storageKey, '{"corrupted": true, "version": 999}');

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    // App boots without crashing and clears corrupted item
    expect(window.localStorage.getItem(storageKey)).toBeNull();

    // Opening Add Ride opens normal form, not a corrupted preview
    const user = userEvent.setup();
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);

    const modal = await screen.findByRole('dialog');
    expect(modal).toBeInTheDocument();
    expect(within(modal).queryByText(/Pending submission recovered/i)).toBeNull();
  });

  it('clears the pending submission on confirmed success so reopening starts fresh', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    vi.spyOn(groupService, 'createRide').mockResolvedValue({
      rideId: 'ride-success-clears',
      groupId: testGroupId,
      status: 'ACTIVE',
      totalPaise: 5000,
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    // Create ride successfully
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '50');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // Reopen Add Ride -> MUST NOT recover anything, must start fresh!
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);

    const freshModal = await screen.findByRole('dialog');
    expect(freshModal).toBeInTheDocument();
    expect(within(freshModal).queryByText(/Pending submission recovered/i)).toBeNull();
    expect(within(freshModal).getByRole('heading', { name: /Select Group|Add Ride/i })).toBeInTheDocument();
  });

  it('synchronous submission lock prevents rapid simultaneous submissions from invoking createRide more than once', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    let resolveRide!: (val: groupService.CreateRideResult) => void;
    const pendingPromise = new Promise<groupService.CreateRideResult>((resolve) => {
      resolveRide = resolve;
    });

    const createRideSpy = vi.spyOn(groupService, 'createRide').mockReturnValue(pendingPromise);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '60');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));

    const confirmBtn = await screen.findByRole('button', { name: /Confirm Ride/i });

    // Fire two simultaneous clicks synchronously without waiting for event loop
    confirmBtn.click();
    confirmBtn.click();

    expect(createRideSpy).toHaveBeenCalledTimes(1);

    // Resolve promise
    resolveRide({
      rideId: 'ride-lock-1',
      groupId: testGroupId,
      status: 'ACTIVE',
      totalPaise: 6000,
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('releases synchronous submission lock after success and failure', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    const createRideSpy = vi
      .spyOn(groupService, 'createRide')
      .mockRejectedValueOnce(new Error('Server error'))
      .mockResolvedValueOnce({
        rideId: 'ride-lock-release-2',
        groupId: testGroupId,
        status: 'ACTIVE',
        totalPaise: 4000,
      });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '40');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));

    // Attempt 1 -> fails
    const confirmBtn = await screen.findByRole('button', { name: /Confirm Ride/i });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Server error');
    });

    // Lock was released in finally: Attempt 2 can proceed
    expect(confirmBtn).toBeEnabled();
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(2);
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('account transitions clear pending submissions and cannot reuse another users pending submission', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    vi.spyOn(groupService, 'createRide').mockRejectedValue(
      new Error('Temporary network drop'),
    );

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    // User A submits ride and it fails
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '90');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Temporary network drop');
    });

    // Close modal
    await user.click(screen.getByRole('button', { name: /Close modal/i }));

    // User switches to User B (e.g. auth session changes)
    const testUserB = { id: 'usr-99999999-9999-4999-8999-999999999999' };
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: testUserB.id, display_name: 'Rahul' },
            error: null,
          }),
        }),
      }),
    });

    act(() => {
      authStateCallback?.('SIGNED_IN', { user: testUserB });
    });

    // Let auth change process
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Metro Commute Group' })).toBeInTheDocument();
    });

    // User B opens Add Ride -> MUST NOT see User A's pending submission!
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);

    const newModal = await screen.findByRole('dialog');
    expect(newModal).toBeInTheDocument();
    expect(within(newModal).queryByText(/Pending submission recovered/i)).toBeNull();
  });

  it('recovered pending submission shows Close button (not Abandon), and retrying uses the same idempotency key', async () => {
    const user = userEvent.setup();
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue({
      groupId: testGroupId,
      rides: [],
      entries: [],
    });

    let key1 = '';
    let key2 = '';

    const createRideSpy = vi
      .spyOn(groupService, 'createRide')
      .mockImplementationOnce(async (_client, input) => {
        key1 = input.idempotencyKey ?? '';
        throw new Error('Timeout 504');
      })
      .mockImplementationOnce(async (_client, input) => {
        key2 = input.idempotencyKey ?? '';
        return {
          rideId: 'ride-fresh-no-abandon',
          groupId: testGroupId,
          status: 'ACTIVE',
          totalPaise: 5000,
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

    // 1. Submit ride -> uncertain failure
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const modal = await screen.findByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: /Metro Commute Group/i }));

    const fareInput = await screen.findByLabelText(/Total fare/i);
    await user.type(fareInput, '50');

    const passengersFieldset = screen.getByText('Passengers').closest('fieldset')!;
    await user.click(within(passengersFieldset).getByRole('button', { name: /Meera/i }));

    await user.click(screen.getByRole('button', { name: /Review Split/i }));
    await user.click(await screen.findByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Timeout 504');
    });

    // 2. Close modal - abandonment is NOT allowed; pending submission is preserved
    await user.click(screen.getByRole('button', { name: /Close modal/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // 3. Reopen -> recovered submission must be shown; Abandon Submission button must be absent
    await user.click(screen.getAllByRole('button', { name: /Add Ride/i })[0]);
    const recoveredModal = await screen.findByRole('dialog');
    expect(within(recoveredModal).getByText(/Pending submission recovered/i)).toBeInTheDocument();

    // Abandonment not permitted per design - no 'Abandon' button
    expect(within(recoveredModal).queryByRole('button', { name: /Abandon/i })).toBeNull();
    // Close is offered to dismiss without resolving
    expect(within(recoveredModal).getByRole('button', { name: 'Close' })).toBeInTheDocument();

    // 4. Retry: MUST use the exact same idempotency key
    await user.click(within(recoveredModal).getByRole('button', { name: /Confirm Ride/i }));

    await waitFor(() => {
      expect(createRideSpy).toHaveBeenCalledTimes(2);
    });

    expect(key1).toBeTruthy();
    expect(key2).toBeTruthy();
    expect(key2).toBe(key1);

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });
});
