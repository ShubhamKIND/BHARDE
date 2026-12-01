/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.5.4 — Group Join & Refresh Isolation Regression Tests
 *
 * Verifies:
 * - When joinGroup succeeds, refreshGroups() is called and groups/members are synchronized.
 * - When joinGroup succeeds but the subsequent refreshGroups() call fails,
 *   the UI does NOT report group joining as failed.
 * - The modal shows the success confirmation ("Joined group successfully! You are now a member.").
 * - The background refresh error is surfaced via the home screen error banner with Retry,
 *   preserving the true server state (user joined the group).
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

describe('App Group Join — Refresh Failure Isolation (Regression)', () => {
  const testUser = { id: 'usr-join-test' };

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
            data: { id: testUser.id, display_name: 'Test Joiner' },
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

  it('triggers refresh and syncs groups when joinGroup succeeds', async () => {
    vi.spyOn(groupService, 'joinGroup').mockResolvedValue({
      groupId: 'grp-joined-777',
      memberId: 'mem-new-888',
      role: 'MEMBER',
      status: 'JOINED',
    });

    let callCount = 0;
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return { groups: [], members: [] };
      }
      return {
        groups: [
          {
            id: 'grp-joined-777',
            name: 'Campus Commuters',
            memberCount: 3,
            direction: 'receive',
            amountInr: 0,
            lastRideLabel: '',
          },
        ],
        members: [
          {
            id: 'mem-new-888',
            groupId: 'grp-joined-777',
            name: 'Test Joiner',
            isCurrentUser: true,
            direction: 'settled',
            amountInr: 0,
          },
        ],
      };
    });

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /join group/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /join group/i }));
    const dialog = screen.getByRole('dialog');

    await user.type(within(dialog).getByLabelText(/invite code/i), '4f8a3c1e2b0d9f8e7a6b5c4d3e2f1a0b');
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));

    await waitFor(() => {
      expect(within(dialog).getByRole('status')).toHaveTextContent(/joined group successfully/i);
    });

    expect(groupService.joinGroup).toHaveBeenCalledTimes(1);

    await user.click(within(dialog).getByRole('button', { name: /done/i }));

    await waitFor(() => {
      expect(screen.getByText('Campus Commuters')).toBeInTheDocument();
    });
  });

  it('reports join success in modal even when subsequent refreshGroups() fails', async () => {
    vi.spyOn(groupService, 'joinGroup').mockResolvedValue({
      groupId: 'grp-joined-999',
      memberId: 'mem-new-111',
      role: 'MEMBER',
      status: 'JOINED',
    });

    let callCount = 0;
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return { groups: [], members: [] };
      }
      throw new Error('Connection timed out during refresh');
    });

    const user = userEvent.setup();
    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /join group/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /join group/i }));
    const dialog = screen.getByRole('dialog');

    await user.type(within(dialog).getByLabelText(/invite code/i), '4f8a3c1e2b0d9f8e7a6b5c4d3e2f1a0b');
    await user.click(within(dialog).getByRole('button', { name: /join group/i }));

    await waitFor(() => {
      expect(within(dialog).getByRole('status')).toHaveTextContent(/joined group successfully/i);
    });
    expect(within(dialog).getByRole('status')).toHaveTextContent(/you are now a member/i);
    expect(within(dialog).queryByRole('alert')).toBeNull();

    expect(groupService.joinGroup).toHaveBeenCalledTimes(1);

    await user.click(within(dialog).getByRole('button', { name: /done/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Connection timed out during refresh/i);
      expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    });
  });
});
