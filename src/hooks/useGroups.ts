/**
 * BHARDE Phase 5.5.2 — useGroups Hook
 *
 * Fetches the authenticated user's groups and active members from Supabase
 * and surfaces loading, empty, and error states to the caller.
 *
 * Usage:
 *   const { status, groups, members, error, retry } = useGroups(user?.id ?? null);
 *
 * States:
 *   'idle'    — hook not yet triggered (user not ready)
 *   'loading' — fetch in flight
 *   'success' — data available (groups/members may still be empty arrays)
 *   'empty'   — fetch succeeded but user has no groups
 *   'error'   — fetch failed; `error` contains a user-readable message
 *
 * Re-fetches whenever currentUserId changes (sign-in / sign-out).
 * Does NOT set up realtime subscriptions (Phase 5.5.2 constraint).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';
import { fetchGroupsWithMembers, type GroupsWithMembers } from '../lib/groupService';
import type { GroupMember, GroupSummary } from '../data/mockData';

export type GroupsStatus = 'idle' | 'loading' | 'success' | 'empty' | 'error';

export interface UseGroupsResult {
  readonly status: GroupsStatus;
  readonly groups: ReadonlyArray<GroupSummary>;
  readonly members: ReadonlyArray<GroupMember>;
  readonly error: string | null;
  readonly retry: () => void;
  readonly refresh: () => Promise<GroupsWithMembers>;
}

export function useGroups(currentUserId: string | null): UseGroupsResult {
  const [status, setStatus] = useState<GroupsStatus>(currentUserId ? 'loading' : 'idle');
  const [groups, setGroups] = useState<ReadonlyArray<GroupSummary>>([]);
  const [members, setMembers] = useState<ReadonlyArray<GroupMember>>([]);
  const [error, setError] = useState<string | null>(null);
  const [prevUserId, setPrevUserId] = useState(currentUserId);
  const [retryKey, setRetryKey] = useState(0);
  const requestSeqRef = useRef(0);

  // Synchronously reset state when authenticated user changes or signs out
  if (prevUserId !== currentUserId) {
    setPrevUserId(currentUserId);
    setStatus(currentUserId ? 'loading' : 'idle');
    setGroups([]);
    setMembers([]);
    setError(null);
  }

  const retry = useCallback(() => setRetryKey((k) => k + 1), []);

  const refresh = useCallback(async (): Promise<GroupsWithMembers> => {
    if (!currentUserId) {
      return { groups: [], members: [] };
    }
    const seq = ++requestSeqRef.current;
    setStatus('loading');
    setError(null);
    try {
      const result = await fetchGroupsWithMembers(supabase, currentUserId);
      if (seq !== requestSeqRef.current) return result;

      if (result.groups.length === 0) {
        setStatus('empty');
        setGroups([]);
        setMembers([]);
      } else {
        setStatus('success');
        setGroups(result.groups);
        setMembers(result.members);
      }
      return result;
    } catch (err: unknown) {
      if (seq !== requestSeqRef.current) {
        return { groups: [], members: [] };
      }
      const message =
        err instanceof Error
          ? err.message
          : 'An unexpected error occurred while loading your groups.';
      setStatus('error');
      setError(message);
      throw err;
    }
  }, [currentUserId]);

  useEffect(() => {
    if (!currentUserId) {
      return;
    }

    const seq = ++requestSeqRef.current;
    let cancelled = false;

    async function load() {
      try {
        const result = await fetchGroupsWithMembers(supabase, currentUserId);
        if (cancelled || seq !== requestSeqRef.current) return;

        if (result.groups.length === 0) {
          setStatus('empty');
          setGroups([]);
          setMembers([]);
        } else {
          setStatus('success');
          setGroups(result.groups);
          setMembers(result.members);
        }
      } catch (err: unknown) {
        if (cancelled || seq !== requestSeqRef.current) return;
        const message =
          err instanceof Error
            ? err.message
            : 'An unexpected error occurred while loading your groups.';
        setStatus('error');
        setError(message);
      }
    }

    void load();

    return () => {
      cancelled = true;
    };
  }, [currentUserId, retryKey]);

  return { status, groups, members, error, retry, refresh };
}
