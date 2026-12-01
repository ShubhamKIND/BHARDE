/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.5.2 — useGroups Hook Tests
 *
 * Verifies:
 * - Starts empty without leaking mock data.
 * - Transitions to 'empty' when user has no groups.
 * - Transitions to 'success' with mapped groups & members.
 * - When user changes or signs out, immediately clears previous groups/members.
 * - Stale in-flight responses from User A never overwrite User B's state.
 */

import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { useGroups } from '../useGroups';
import * as groupService from '../../lib/groupService';

vi.mock('../../lib/supabase', () => ({
  supabase: {},
}));

describe('useGroups hook — user isolation and stale request protection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('starts idle with empty groups and members when userId is null', () => {
    const { result } = renderHook(() => useGroups(null));
    expect(result.current.status).toBe('idle');
    expect(result.current.groups).toEqual([]);
    expect(result.current.members).toEqual([]);
    expect(result.current.error).toBeNull();
  });

  it('transitions to empty when fetch returns no groups', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValueOnce({
      groups: [],
      members: [],
    });

    const { result } = renderHook(() => useGroups('user-empty'));

    await waitFor(() => {
      expect(result.current.status).toBe('empty');
    });
    expect(result.current.groups).toEqual([]);
    expect(result.current.members).toEqual([]);
  });

  it('transitions to success with real groups and members', async () => {
    const realGroup = {
      id: 'grp-real-1',
      name: 'Work Commute',
      memberCount: 1,
      direction: 'receive' as const,
      amountInr: 0,
      lastRideLabel: '',
    };
    const realMember = {
      id: 'mem-real-1',
      groupId: 'grp-real-1',
      name: 'Rohan',
      isCurrentUser: true,
      direction: 'settled' as const,
      amountInr: 0,
    };

    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValueOnce({
      groups: [realGroup],
      members: [realMember],
    });

    const { result } = renderHook(() => useGroups('user-active'));

    await waitFor(() => {
      expect(result.current.status).toBe('success');
    });
    expect(result.current.groups).toHaveLength(1);
    expect(result.current.groups[0]?.name).toBe('Work Commute');
    expect(result.current.members).toHaveLength(1);
  });

  it('immediately clears previous user data when switching users or signing out', async () => {
    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValueOnce({
      groups: [
        {
          id: 'grp-user-a',
          name: 'User A Group',
          memberCount: 1,
          direction: 'receive',
          amountInr: 0,
          lastRideLabel: '',
        },
      ],
      members: [],
    });

    let currentUserId: string | null = 'user-a';
    const { result, rerender } = renderHook(() => useGroups(currentUserId));

    await waitFor(() => {
      expect(result.current.status).toBe('success');
    });
    expect(result.current.groups).toHaveLength(1);

    // User signs out
    currentUserId = null;
    rerender();

    // Must immediately be reset to idle with empty arrays (no stale User A data)
    expect(result.current.status).toBe('idle');
    expect(result.current.groups).toEqual([]);
    expect(result.current.members).toEqual([]);
  });

  it('prevents stale slow responses from User A from overwriting User B', async () => {
    let resolveUserA!: (val: groupService.GroupsWithMembers) => void;
    const userAPromise = new Promise<groupService.GroupsWithMembers>((res) => {
      resolveUserA = res;
    });

    vi.spyOn(groupService, 'fetchGroupsWithMembers')
      .mockImplementationOnce(() => userAPromise) // Slow user-a fetch
      .mockResolvedValueOnce({
        groups: [
          {
            id: 'grp-user-b',
            name: 'User B Fast Group',
            memberCount: 1,
            direction: 'receive',
            amountInr: 0,
            lastRideLabel: '',
          },
        ],
        members: [],
      });

    let currentUserId: string | null = 'user-a';
    const { result, rerender } = renderHook(() => useGroups(currentUserId));

    // Fast switch to User B
    currentUserId = 'user-b';
    rerender();

    // User B should resolve
    await waitFor(() => {
      expect(result.current.status).toBe('success');
      expect(result.current.groups[0]?.id).toBe('grp-user-b');
    });

    // Now slow User A response finally arrives
    resolveUserA({
      groups: [
        {
          id: 'grp-user-a',
          name: 'User A Stale Group',
          memberCount: 1,
          direction: 'receive',
          amountInr: 0,
          lastRideLabel: '',
        },
      ],
      members: [],
    });

    // Result MUST remain User B, not overwritten by stale User A
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current.groups[0]?.id).toBe('grp-user-b');
  });
});
