/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.5.3 — Group Creation & Refresh Isolation Regression Tests
 *
 * Verifies:
 * - A created group is reported as complete only after the creator's membership loads.
 * - A failed member read does not create another group, and retry repeats only the read.
 * - Network, authentication, and RLS member-read failures stay distinct from creation success.
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

describe('App Group Creation — Refresh Failure Isolation (Regression)', () => {
  const testUser = { id: 'usr-create-test' };

  beforeEach(() => {
    vi.clearAllMocks();
    mockOnAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } });
    mockGetSession.mockResolvedValue({
      data: { session: { user: testUser } as Session },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: testUser.id, display_name: 'Test Creator' },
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

  const createdGroup = {
    groupId: 'grp-new-123',
    memberId: 'mem-new-456',
    role: 'ADMIN',
    status: 'CREATED',
  };

  const loadedCreatedGroup: groupService.GroupsWithMembers = {
    groups: [
      {
        id: createdGroup.groupId,
        name: 'Morning Express',
        memberCount: 1,
        direction: 'receive',
        amountInr: 0,
        lastRideLabel: '',
      },
    ],
    members: [
      {
        id: createdGroup.memberId,
        groupId: createdGroup.groupId,
        name: 'Test Creator',
        isCurrentUser: true,
        direction: 'settled',
        amountInr: 0,
        role: 'ADMIN',
      },
    ],
  };

  async function submitNewGroup(user: ReturnType<typeof userEvent.setup>) {
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /create group/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: /create group/i }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/group name/i), 'Morning Express');
    await user.click(within(dialog).getByRole('button', { name: /create group/i }));
    return dialog;
  }

  it('reports creation success only after the creator membership is loaded', async () => {
    const createSpy = vi.spyOn(groupService, 'createGroup').mockResolvedValue(createdGroup);
    let reads = 0;
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockImplementation(async () => {
      reads += 1;
      return reads === 1 ? { groups: [], members: [] } : loadedCreatedGroup;
    });

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    const dialog = await submitNewGroup(user);

    await waitFor(() => {
      expect(within(dialog).getByRole('status')).toHaveTextContent(/Group “Morning Express” created/i);
    });
    expect(within(dialog).getByRole('status')).toHaveTextContent(/you are an admin/i);
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(reads).toBe(2);
  });

  it.each([
    ['network', 'Failed to load group members: TypeError: Failed to fetch'],
    ['authentication', 'Failed to load group members: JWT expired'],
    ['RLS', 'Failed to load group members: permission denied for table group_members'],
  ])(
    'does not report complete success or create another group when the member read fails (%s)',
    async (_label, message) => {
      const createSpy = vi.spyOn(groupService, 'createGroup').mockResolvedValue(createdGroup);
      let reads = 0;
      vi.spyOn(groupService, 'fetchGroupsWithMembers').mockImplementation(async () => {
        reads += 1;
        if (reads === 1) return { groups: [], members: [] };
        if (reads === 2) throw new Error(message);
        return loadedCreatedGroup;
      });

      const user = userEvent.setup();
      render(
        <AuthProvider>
          <App />
        </AuthProvider>,
      );

      const dialog = await submitNewGroup(user);

      await waitFor(() => {
        expect(within(dialog).getByRole('alert')).toHaveTextContent(/members could not be loaded/i);
      });
      expect(within(dialog).getByRole('alert')).toHaveTextContent(message);
      expect(within(dialog).queryByRole('status')).toBeNull();
      expect(within(dialog).queryByText(/you are an admin/i)).toBeNull();
      expect(createSpy).toHaveBeenCalledTimes(1);
      const firstKey = createSpy.mock.calls[0]?.[1]?.idempotencyKey;

      await user.click(within(dialog).getByRole('button', { name: /retry loading members/i }));

      await waitFor(() => {
        expect(within(dialog).getByRole('status')).toHaveTextContent(/you are an admin/i);
      });
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0]?.[1]?.idempotencyKey).toBe(firstKey);
      expect(reads).toBe(3);
    },
  );
});
