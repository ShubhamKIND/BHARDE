/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.6.2 — App Financial State Hydration Tests
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@supabase/supabase-js';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';
import * as groupService from '../lib/groupService';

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

describe('App — Phase 5.6.2 Financial State Hydration', () => {
  const testUser = { id: 'usr-fin-test' };

  const testGroups: groupService.GroupsWithMembers = {
    groups: [
      {
        id: 'grp-fin-1',
        name: 'Daily Metro Commute',
        memberCount: 2,
        direction: 'receive',
        amountInr: 0,
        lastRideLabel: '',
      },
    ],
    members: [
      {
        id: 'mem-fin-1',
        groupId: 'grp-fin-1',
        name: 'Shubham',
        isCurrentUser: true,
        direction: 'settled',
        amountInr: 0,
        role: 'ADMIN',
      },
      {
        id: 'mem-fin-2',
        groupId: 'grp-fin-1',
        name: 'Meera',
        isCurrentUser: false,
        direction: 'settled',
        amountInr: 0,
        role: 'MEMBER',
      },
    ],
  };

  const testFinancials: groupService.GroupFinancials = {
    groupId: 'grp-fin-1',
    rides: [
      {
        id: 'ride-fin-1',
        groupId: 'grp-fin-1',
        description: 'Auto to Metro Station',
        dateTimeIso: '2026-11-29T08:30:00Z',
        dateTimeLabel: 'Today, 8:30 AM',
        totalPaise: 8000,
        paidByMemberId: 'mem-fin-1',
        paidByNameSnapshot: 'Shubham',
        splitType: 'equal',
        shares: [
          { memberId: 'mem-fin-1', memberNameSnapshot: 'Shubham', amountPaise: 4000 },
          { memberId: 'mem-fin-2', memberNameSnapshot: 'Meera', amountPaise: 4000 },
        ],
        status: 'ACTIVE',
      },
    ],
    entries: [
      {
        id: 'le-fin-1',
        eventId: 'ride_charge:ride-fin-1',
        groupId: 'grp-fin-1',
        type: 'RIDE_CHARGE',
        fromMemberId: 'mem-fin-2',
        fromMemberNameSnapshot: 'Meera',
        toMemberId: 'mem-fin-1',
        toMemberNameSnapshot: 'Shubham',
        amountPaise: 4000,
        referenceId: 'ride-fin-1',
        idempotencyKey: 'charge-fin-1',
        createdAtIso: '2026-11-29T08:30:01Z',
      },
    ],
  };

  let authStateCallback: ((event: string, session: unknown) => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    authStateCallback = null;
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

  it('hydrates financial data from Supabase and renders derived balance on Home screen', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    const fetchFinSpy = vi.spyOn(groupService, 'fetchGroupFinancials').mockResolvedValue(testFinancials);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // Wait for group to render
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Daily Metro Commute' })).toBeInTheDocument();
    });

    // fetchGroupFinancials was called for the group
    expect(fetchFinSpy).toHaveBeenCalledWith(expect.anything(), 'grp-fin-1');

    // Balance of ₹40 to receive is rendered on the Home dashboard card
    await waitFor(() => {
      expect(screen.getAllByText('You get').length).toBeGreaterThan(0);
      expect(screen.getAllByText('₹40').length).toBeGreaterThan(0);
    });
  });

  it('handles fetchGroupFinancials failure gracefully with explicit error state and no silent ₹0', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    vi.spyOn(groupService, 'fetchGroupFinancials').mockRejectedValue(new Error('Network failure'));

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // The app should render the group with explicit Sync error pill and no silent ₹0
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Daily Metro Commute' })).toBeInTheDocument();
      expect(screen.getByText('Sync error')).toBeInTheDocument();
      expect(screen.getAllByText('—').length).toBeGreaterThan(0);
      expect(screen.queryByText('₹0')).not.toBeInTheDocument();
    });
  });

  it('renders explicit loading state while financial records are in flight without showing silent ₹0', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);
    // Never resolves during this test
    vi.spyOn(groupService, 'fetchGroupFinancials').mockReturnValue(new Promise(() => {}));

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Daily Metro Commute' })).toBeInTheDocument();
    });

    // Should explicitly show Loading… and '—', not Settled or ₹0
    expect(screen.getAllByText('Loading…').length).toBeGreaterThan(0);
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    expect(screen.queryByText('Settled')).toBeNull();
    expect(screen.queryByText('₹0')).not.toBeInTheDocument();
  });

  it('discards older financial responses when overlapping requests resolve out of order', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);

    let resolveReq1!: (value: groupService.GroupFinancials) => void;
    const req1Promise = new Promise<groupService.GroupFinancials>((resolve) => {
      resolveReq1 = resolve;
    });

    let resolveReq2!: (value: groupService.GroupFinancials) => void;
    const req2Promise = new Promise<groupService.GroupFinancials>((resolve) => {
      resolveReq2 = resolve;
    });

    // Mock returns req1 for the first call (initial all-groups fetch), req2 for second call
    const fetchSpy = vi
      .spyOn(groupService, 'fetchGroupFinancials')
      .mockReturnValueOnce(req1Promise)
      .mockReturnValueOnce(req2Promise);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Daily Metro Commute' })).toBeInTheDocument();
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Click group to trigger second fetch (Effect 2: selected group)
    const groupCard = screen.getByRole('button', { name: /Daily Metro Commute/i });
    groupCard.click();

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    // Request 2 (newer) has ₹40 balance
    const newerFinancials: groupService.GroupFinancials = testFinancials;

    // Request 1 (older) has ₹20 balance
    const olderFinancials: groupService.GroupFinancials = {
      ...testFinancials,
      entries: [
        {
          ...testFinancials.entries[0],
          amountPaise: 2000,
        },
      ],
    };

    // Newer request (req2) resolves first!
    resolveReq2(newerFinancials);

    await waitFor(() => {
      expect(screen.getAllByText('₹40').length).toBeGreaterThan(0);
    });

    // Older delayed request (req1) resolves second!
    resolveReq1(olderFinancials);

    // Give microtasks time to run
    await new Promise((r) => setTimeout(r, 50));

    // The state must NOT be overwritten by the older ₹20 data
    expect(screen.getAllByText('₹40').length).toBeGreaterThan(0);
    expect(screen.queryByText('₹20')).toBeNull();
  });

  it('ignores in-flight financial responses from a previous account when switching accounts', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);

    let resolveReqUserA!: (value: groupService.GroupFinancials) => void;
    const reqPromiseUserA = new Promise<groupService.GroupFinancials>((resolve) => {
      resolveReqUserA = resolve;
    });

    vi.spyOn(groupService, 'fetchGroupFinancials').mockReturnValue(reqPromiseUserA);

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Daily Metro Commute' })).toBeInTheDocument();
    });

    // Account switches to user B
    const userB = { id: 'usr-fin-diff' };
    mockGetSession.mockResolvedValue({
      data: { session: { user: userB } as Session },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: userB.id, display_name: 'Meera' },
            error: null,
          }),
        }),
      }),
    });

    authStateCallback!('SIGNED_IN', { user: userB });

    // User A's slow request now resolves
    resolveReqUserA(testFinancials);

    // Verify User A's data was not applied to User B
    await waitFor(() => {
      expect(screen.queryByText('₹40')).toBeNull();
    });
  });

  it('protects against stale financial response when user logs out while fetch is in flight', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(testGroups);

    let resolveFin: (value: groupService.GroupFinancials) => void;
    const finPromise = new Promise<groupService.GroupFinancials>((resolve) => {
      resolveFin = resolve;
    });

    vi.spyOn(groupService, 'fetchGroupFinancials').mockReturnValue(finPromise);

    const { unmount } = render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Daily Metro Commute' })).toBeInTheDocument();
    });

    // User signs out / unmounts
    unmount();

    // Resolving financial promise after unmount does not crash or throw unhandled errors
    resolveFin!(testFinancials);
  });
});
