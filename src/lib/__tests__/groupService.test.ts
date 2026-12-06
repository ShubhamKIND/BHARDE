/**
 * BHARDE Phase 5.5.2 / 5.5.3 — groupService unit tests
 *
 * Tests:
 *  1. mapDbGroupToSummary — field mapping, neutral financial stubs
 *  2. mapDbMemberToGroupMember — display_name_override precedence, isCurrentUser
 *  3. fetchGroupsWithMembers — success, empty groups, Supabase error propagation,
 *     member-count enrichment, active-only filtering contract
 *  4. createGroup — input validation, RPC payload, error mapping, idempotency key
 *  5. generateIdempotencyKey — produces distinct UUIDs
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  mapDbGroupToSummary,
  mapDbMemberToGroupMember,
  fetchGroupsWithMembers,
  createGroup,
  joinGroup,
  generateIdempotencyKey,
  deriveInviteStatus,
  fetchGroupInvites,
  createGroupInvite,
  revokeGroupInvite,
  leaveGroup,
  removeGroupMember,
  changeMemberRole,
  createRide,
  cancelRide,
  reportPayment,
  confirmPayment,
  rejectPayment,
  reportRefund,
  confirmRefund,
  rejectRefund,
  fetchGroupFinancials,
  formatRideDateTimeLabel,
} from '../../lib/groupService';
import type { Database } from '../../types/database.types';

// ---- fixture helpers -------------------------------------------------------

type DbGroupRow = Database['public']['Tables']['groups']['Row'];
type DbMemberRow = Database['public']['Tables']['group_members']['Row'];

function makeGroup(overrides: Partial<DbGroupRow> = {}): DbGroupRow {
  return {
    id: 'grp-1',
    name: 'College Friends',
    description: null,
    created_at: '2026-01-01T00:00:00Z',
    created_by: 'user-creator',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeMember(overrides: Partial<DbMemberRow> = {}): DbMemberRow {
  return {
    id: 'mem-1',
    group_id: 'grp-1',
    user_id: 'user-a',
    display_name: 'Shubham',
    display_name_override: null,
    role: 'MEMBER',
    joined_at: '2026-01-01T00:00:00Z',
    left_at: null,
    ...overrides,
  };
}

// ---- Supabase mock builder -------------------------------------------------

/**
 * Creates a minimal Supabase client stub for fetchGroupsWithMembers.
 * The first call to .from() returns groupRows, the second returns memberRows.
 */
function makeSupabaseStub({
  groupRows = [makeGroup()],
  memberRows = [makeMember()],
  groupsError = null,
  membersError = null,
}: {
  groupRows?: DbGroupRow[];
  memberRows?: DbMemberRow[];
  groupsError?: { message: string } | null;
  membersError?: { message: string; code?: string } | null;
}) {
  const memberQuery = {
    select: vi.fn().mockReturnThis(),
    in: vi.fn().mockReturnThis(),
    is: vi.fn().mockReturnThis(),
    order: vi.fn().mockResolvedValue({ data: memberRows, error: membersError }),
  };

  const groupQuery = {
    select: vi.fn().mockReturnThis(),
    order: vi.fn().mockResolvedValue({ data: groupRows, error: groupsError }),
  };

  const from = vi.fn((table: string) => {
    if (table === 'groups') return groupQuery;
    if (table === 'group_members') return memberQuery;
    throw new Error(`Unexpected table: ${table}`);
  });

  // Cast to unknown first so TypeScript doesn't complain about the incomplete stub
  return { from } as unknown as Parameters<typeof fetchGroupsWithMembers>[0];
}

// ===========================================================================
// 1. mapDbGroupToSummary
// ===========================================================================

describe('mapDbGroupToSummary', () => {
  it('maps id and name correctly', () => {
    const result = mapDbGroupToSummary(makeGroup({ id: 'grp-x', name: 'Test Group' }));
    expect(result.id).toBe('grp-x');
    expect(result.name).toBe('Test Group');
  });

  it('maps description when present', () => {
    const result = mapDbGroupToSummary(makeGroup({ description: 'Morning rides' }));
    expect(result.description).toBe('Morning rides');
  });

  it('omits description when null', () => {
    const result = mapDbGroupToSummary(makeGroup({ description: null }));
    expect(result.description).toBeUndefined();
  });

  it('stubs financial fields to neutral defaults', () => {
    const result = mapDbGroupToSummary(makeGroup());
    expect(result.direction).toBe('receive');
    expect(result.amountInr).toBe(0);
    expect(result.lastRideLabel).toBe('');
  });

  it('stubs memberCount to 0 (enriched later by fetchGroupsWithMembers)', () => {
    const result = mapDbGroupToSummary(makeGroup());
    expect(result.memberCount).toBe(0);
  });
});

// ===========================================================================
// 2. mapDbMemberToGroupMember
// ===========================================================================

describe('mapDbMemberToGroupMember', () => {
  it('maps id, groupId correctly', () => {
    const result = mapDbMemberToGroupMember(
      makeMember({ id: 'mem-99', group_id: 'grp-2' }),
      null,
    );
    expect(result.id).toBe('mem-99');
    expect(result.groupId).toBe('grp-2');
  });

  it('uses display_name when display_name_override is null', () => {
    const result = mapDbMemberToGroupMember(
      makeMember({ display_name: 'Priya', display_name_override: null }),
      null,
    );
    expect(result.name).toBe('Priya');
  });

  it('uses display_name_override when non-empty (COALESCE precedence)', () => {
    const result = mapDbMemberToGroupMember(
      makeMember({ display_name: 'Priya', display_name_override: 'Priya Sharma' }),
      null,
    );
    expect(result.name).toBe('Priya Sharma');
  });

  it('falls back to display_name when override is an empty/whitespace string', () => {
    const result = mapDbMemberToGroupMember(
      makeMember({ display_name: 'Priya', display_name_override: '   ' }),
      null,
    );
    expect(result.name).toBe('Priya');
  });

  it('marks isCurrentUser true when user_id matches currentUserId', () => {
    const result = mapDbMemberToGroupMember(
      makeMember({ user_id: 'user-current' }),
      'user-current',
    );
    expect(result.isCurrentUser).toBe(true);
  });

  it('marks isCurrentUser false when user_id differs from currentUserId', () => {
    const result = mapDbMemberToGroupMember(
      makeMember({ user_id: 'user-other' }),
      'user-current',
    );
    expect(result.isCurrentUser).toBe(false);
  });

  it('marks isCurrentUser false when currentUserId is null', () => {
    const result = mapDbMemberToGroupMember(makeMember({ user_id: 'user-a' }), null);
    expect(result.isCurrentUser).toBe(false);
  });

  it('maps userId from row.user_id correctly', () => {
    const result = mapDbMemberToGroupMember(
      makeMember({ user_id: 'user-xyz-123' }),
      null,
    );
    expect(result.userId).toBe('user-xyz-123');
  });

  it('stubs financial fields to neutral defaults', () => {
    const result = mapDbMemberToGroupMember(makeMember(), null);
    expect(result.direction).toBe('settled');
    expect(result.amountInr).toBe(0);
  });
});

// ===========================================================================
// 3. fetchGroupsWithMembers
// ===========================================================================

describe('fetchGroupsWithMembers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns groups and members on success', async () => {
    const client = makeSupabaseStub({
      groupRows: [makeGroup({ id: 'g1' }), makeGroup({ id: 'g2', name: 'Daily Commute' })],
      memberRows: [
        makeMember({ id: 'm1', group_id: 'g1', user_id: 'u-me' }),
        makeMember({ id: 'm2', group_id: 'g1', user_id: 'u-other' }),
        makeMember({ id: 'm3', group_id: 'g2', user_id: 'u-me' }),
      ],
    });

    const result = await fetchGroupsWithMembers(client, 'u-me');

    expect(result.groups).toHaveLength(2);
    expect(result.members).toHaveLength(3);
  });

  it('enriches each group with real member count', async () => {
    const client = makeSupabaseStub({
      groupRows: [makeGroup({ id: 'g1' })],
      memberRows: [
        makeMember({ id: 'm1', group_id: 'g1' }),
        makeMember({ id: 'm2', group_id: 'g1' }),
        makeMember({ id: 'm3', group_id: 'g1' }),
      ],
    });

    const { groups } = await fetchGroupsWithMembers(client, 'u-me');
    expect(groups[0]?.memberCount).toBe(3);
  });

  it('sets isCurrentUser correctly based on currentUserId', async () => {
    const client = makeSupabaseStub({
      groupRows: [makeGroup({ id: 'g1' })],
      memberRows: [
        makeMember({ id: 'm1', group_id: 'g1', user_id: 'u-me' }),
        makeMember({ id: 'm2', group_id: 'g1', user_id: 'u-other' }),
      ],
    });

    const { members } = await fetchGroupsWithMembers(client, 'u-me');
    const me = members.find((m) => m.id === 'm1');
    const other = members.find((m) => m.id === 'm2');
    expect(me?.isCurrentUser).toBe(true);
    expect(other?.isCurrentUser).toBe(false);
  });

  it('returns empty arrays and does not query members when no groups exist', async () => {
    const client = makeSupabaseStub({ groupRows: [] });
    const result = await fetchGroupsWithMembers(client, 'u-me');
    expect(result.groups).toHaveLength(0);
    expect(result.members).toHaveLength(0);
    // The from() should have been called only for groups (empty → early return)
    expect((client.from as ReturnType<typeof vi.fn>).mock.calls.map((c: string[]) => c[0])).toEqual(['groups']);
  });

  it('returns empty arrays when groupRows is null', async () => {
    const client = makeSupabaseStub({ groupRows: [] });
    const result = await fetchGroupsWithMembers(client, 'u-me');
    expect(result.groups).toHaveLength(0);
    expect(result.members).toHaveLength(0);
  });

  it('throws with descriptive message when groups query fails', async () => {
    const client = makeSupabaseStub({
      groupsError: { message: 'JWT expired' },
      groupRows: [],
    });

    await expect(fetchGroupsWithMembers(client, 'u-me')).rejects.toThrow(
      'Failed to load your groups: JWT expired',
    );
  });

  it('throws with descriptive message when members query fails', async () => {
    const client = makeSupabaseStub({
      membersError: { message: 'RLS denied' },
    });

    await expect(fetchGroupsWithMembers(client, 'u-me')).rejects.toMatchObject({
      message: 'Failed to load group members: RLS denied',
      request: 'group_members',
      kind: 'rls',
    });
  });

  it('does not place every group id in the member request', async () => {
    const groupRows = Array.from({ length: 200 }, (_, index) =>
      makeGroup({ id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}` }),
    );
    const client = makeSupabaseStub({
      groupRows,
      memberRows: [makeMember({ id: 'm-visible', group_id: groupRows[0]!.id, user_id: 'u-me' })],
    });

    const result = await fetchGroupsWithMembers(client, 'u-me');
    const memberQuery = (client.from as unknown as ReturnType<typeof vi.fn>).mock.results[1]
  ?.value as { in: ReturnType<typeof vi.fn> };

    expect(memberQuery.in).not.toHaveBeenCalled();
    expect(result.members.map((member) => member.id)).toEqual(['m-visible']);
    expect(result.groups).toHaveLength(200);
    expect(result.groups[0]?.memberCount).toBe(1);
    expect(result.groups[1]?.memberCount).toBe(0);
  });

  it('classifies TypeError: Failed to fetch on the member read as a network failure', async () => {
    const client = makeSupabaseStub({
      membersError: { message: 'TypeError: Failed to fetch' },
    });
    await expect(fetchGroupsWithMembers(client, 'u-me')).rejects.toMatchObject({
      request: 'group_members',
      kind: 'network',
      message: 'Failed to load group members: TypeError: Failed to fetch',
    });
  });

  it('classifies JWT failures as authentication', async () => {
    const client = makeSupabaseStub({
      membersError: { message: 'JWT expired', code: 'PGRST301' },
    });
    await expect(fetchGroupsWithMembers(client, 'u-me')).rejects.toMatchObject({
      request: 'group_members',
      kind: 'authentication',
    });
  });

  it('classifies permission denied as RLS', async () => {
    const client = makeSupabaseStub({
      membersError: {
        message: 'permission denied for table group_members',
        code: '42501',
      },
    });
    await expect(fetchGroupsWithMembers(client, 'u-me')).rejects.toMatchObject({
      request: 'group_members',
      kind: 'rls',
    });
  });

  it('classifies missing-column failures as database errors', async () => {
    const client = makeSupabaseStub({
      membersError: {
        message: 'column group_members.display_name does not exist',
        code: '42703',
      },
    });
    await expect(fetchGroupsWithMembers(client, 'u-me')).rejects.toMatchObject({
      request: 'group_members',
      kind: 'database',
    });
  });

  it('classifies a gateway URI rejection as a network failure on the member read', async () => {
    const client = makeSupabaseStub({
      membersError: { message: 'URI too long\n', code: '' },
    });
    await expect(fetchGroupsWithMembers(client, 'u-me')).rejects.toMatchObject({
      request: 'group_members',
      kind: 'network',
      message: 'Failed to load group members: URI too long\n',
    });
  });

  it('applies active-only filter: passes null to the .is() filter', async () => {
    const client = makeSupabaseStub({});
    await fetchGroupsWithMembers(client, 'u-me');

    // Verify the is() was called with 'left_at', null (active members only)
    const fromFn = client.from as unknown as (table: string) => { is: { mock: { calls: unknown[][] } } };
    const memberQuery = fromFn('group_members');
    const isCalls = memberQuery.is.mock.calls;
    expect(isCalls.some((args: unknown[]) => args[0] === 'left_at' && args[1] === null)).toBe(true);
  });
});

// ===========================================================================
// 4. SET_GROUPS / SET_MEMBERS reducer actions
// ===========================================================================

import { appFinancialReducer, createInitialAppState, createEmptyAppState } from '../../utils/appReducer';
import type { GroupSummary, GroupMember } from '../../data/mockData';

describe('appFinancialReducer — Phase 5.5.2 actions', () => {
  it('createEmptyAppState initializes with strictly empty groups and members', () => {
    const empty = createEmptyAppState();
    expect(empty.groups).toHaveLength(0);
    expect(empty.members).toHaveLength(0);
    expect(empty.activities).toHaveLength(0);
    expect(Object.keys(empty.financialStates)).toHaveLength(0);
  });

  it('CLEAR_USER_DATA resets groups, members, activities, and financial states', () => {
    const seeded = createInitialAppState();
    expect(seeded.groups.length).toBeGreaterThan(0);
    expect(seeded.members.length).toBeGreaterThan(0);

    const cleared = appFinancialReducer(seeded, { type: 'CLEAR_USER_DATA' });
    expect(cleared.groups).toHaveLength(0);
    expect(cleared.members).toHaveLength(0);
    expect(cleared.activities).toHaveLength(0);
    expect(Object.keys(cleared.financialStates)).toHaveLength(0);
    expect(cleared.selectedGroupId).toBeNull();
  });
  it('SET_GROUPS replaces the groups array', () => {
    const initial = createInitialAppState();
    const realGroups: GroupSummary[] = [
      {
        id: 'db-grp-1',
        name: 'Real Group',
        memberCount: 2,
        direction: 'receive',
        amountInr: 0,
        lastRideLabel: '',
      },
    ];
    const next = appFinancialReducer(initial, { type: 'SET_GROUPS', groups: realGroups });
    expect(next.groups).toHaveLength(1);
    expect(next.groups[0]?.id).toBe('db-grp-1');
  });

  it('SET_MEMBERS replaces the members array', () => {
    const initial = createInitialAppState();
    const realMembers: GroupMember[] = [
      {
        id: 'db-mem-1',
        groupId: 'db-grp-1',
        name: 'Alice',
        isCurrentUser: true,
        direction: 'settled',
        amountInr: 0,
      },
    ];
    const next = appFinancialReducer(initial, { type: 'SET_MEMBERS', members: realMembers });
    expect(next.members).toHaveLength(1);
    expect(next.members[0]?.name).toBe('Alice');
    expect(next.members[0]?.isCurrentUser).toBe(true);
  });

  it('SET_MEMBERS does not affect other state slices', () => {
    const initial = createInitialAppState();
    const realMembers: GroupMember[] = [];
    const next = appFinancialReducer(initial, { type: 'SET_MEMBERS', members: realMembers });
    expect(next.groups).toBe(initial.groups);
    expect(next.financialStates).toBe(initial.financialStates);
    expect(next.activeSection).toBe(initial.activeSection);
  });

  it('SET_GROUPS does not affect other state slices', () => {
    const initial = createInitialAppState();
    const next = appFinancialReducer(initial, { type: 'SET_GROUPS', groups: [] });
    expect(next.members).toBe(initial.members);
    expect(next.financialStates).toBe(initial.financialStates);
  });
});

// ===========================================================================
// 5. generateIdempotencyKey
// ===========================================================================

describe('generateIdempotencyKey', () => {
  it('returns a non-empty string', () => {
    expect(generateIdempotencyKey()).toBeTruthy();
  });

  it('returns distinct values on successive calls', () => {
    const a = generateIdempotencyKey();
    const b = generateIdempotencyKey();
    expect(a).not.toBe(b);
  });

  it('returns a UUID-shaped string (8-4-4-4-12 hex groups)', () => {
    const key = generateIdempotencyKey();
    expect(key).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });
});

// ===========================================================================
// 6. createGroup
// ===========================================================================

/** Builds a minimal Supabase client stub for createGroup (rpc). */
function makeRpcStub({
  data = { group_id: 'new-grp', member_id: 'new-mem', role: 'ADMIN', status: 'CREATED' },
  error = null,
}: {
  data?: Record<string, unknown> | null;
  error?: { message: string } | null;
}) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  return { rpc } as unknown as Parameters<typeof createGroup>[0];
}

describe('createGroup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws immediately when name is shorter than 2 chars (client-side guard)', async () => {
    const client = makeRpcStub({});
    await expect(createGroup(client, { name: 'A' })).rejects.toThrow(
      'Group name must be between 2 and 80 characters.',
    );
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('throws immediately when name exceeds 80 chars (client-side guard)', async () => {
    const client = makeRpcStub({});
    await expect(createGroup(client, { name: 'x'.repeat(81) })).rejects.toThrow(
      'Group name must be between 2 and 80 characters.',
    );
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('throws immediately when description exceeds 280 chars (client-side guard)', async () => {
    const client = makeRpcStub({});
    await expect(
      createGroup(client, { name: 'Valid Name', description: 'y'.repeat(281) }),
    ).rejects.toThrow('Group description must be 280 characters or less.');
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('calls rpc_create_group with the correct payload', async () => {
    const client = makeRpcStub({});
    await createGroup(client, {
      name: '  Morning Metro  ',
      description: 'Station to Campus',
      idempotencyKey: 'key-abc',
    });
    expect(client.rpc).toHaveBeenCalledWith('rpc_create_group', {
      p_name: 'Morning Metro',
      p_description: 'Station to Campus',
      p_idempotency_key: 'key-abc',
    });
  });

  it('omits p_description when description is blank', async () => {
    const client = makeRpcStub({});
    await createGroup(client, { name: 'My Group', description: '   ', idempotencyKey: 'k' });
    expect(client.rpc).toHaveBeenCalledWith('rpc_create_group', {
      p_name: 'My Group',
      p_description: undefined,
      p_idempotency_key: 'k',
    });
  });

  it('generates an idempotency key when none is provided', async () => {
    const client = makeRpcStub({});
    await createGroup(client, { name: 'My Group' });
    const call = (client.rpc as ReturnType<typeof vi.fn>).mock.calls[0] as [string, Record<string, unknown>];
    expect(call[1]['p_idempotency_key']).toBeTruthy();
    expect(typeof call[1]['p_idempotency_key']).toBe('string');
  });

  it('maps successful RPC response to CreateGroupResult', async () => {
    const client = makeRpcStub({
      data: { group_id: 'g-1', member_id: 'm-1', role: 'ADMIN', status: 'CREATED' },
    });
    const result = await createGroup(client, { name: 'Test', idempotencyKey: 'k' });
    expect(result).toEqual({
      groupId: 'g-1',
      memberId: 'm-1',
      role: 'ADMIN',
      status: 'CREATED',
    });
  });

  it('maps INVALID_GROUP_NAME backend error', async () => {
    const client = makeRpcStub({ data: null, error: { message: 'P0400: INVALID_GROUP_NAME' } });
    await expect(createGroup(client, { name: 'Ok', idempotencyKey: 'k' })).rejects.toThrow(
      'Group name must be between 2 and 80 characters.',
    );
  });

  it('maps INVALID_GROUP_DESCRIPTION backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0400: INVALID_GROUP_DESCRIPTION' },
    });
    await expect(createGroup(client, { name: 'Ok', idempotencyKey: 'k' })).rejects.toThrow(
      'Group description must be 280 characters or less.',
    );
  });

  it('maps PROFILE_NOT_FOUND backend error', async () => {
    const client = makeRpcStub({ data: null, error: { message: 'P0404: PROFILE_NOT_FOUND' } });
    await expect(createGroup(client, { name: 'Ok', idempotencyKey: 'k' })).rejects.toThrow(
      'User profile not found. Please complete profile onboarding.',
    );
  });

  it('maps IDEMPOTENCY_KEY_REUSED backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: IDEMPOTENCY_KEY_REUSED' },
    });
    await expect(createGroup(client, { name: 'Ok', idempotencyKey: 'k' })).rejects.toThrow(
      'Idempotency key reused with different parameters.',
    );
  });

  it('throws raw message for unrecognised backend errors', async () => {
    const client = makeRpcStub({ data: null, error: { message: 'Internal server error' } });
    await expect(createGroup(client, { name: 'Ok', idempotencyKey: 'k' })).rejects.toThrow(
      'Internal server error',
    );
  });

  it('throws when RPC returns null data with no error', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(createGroup(client, { name: 'Ok', idempotencyKey: 'k' })).rejects.toThrow(
      'Failed to create group: no data returned from server.',
    );
  });
});

// ===========================================================================
// 7. joinGroup
// ===========================================================================

describe('joinGroup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws immediately when invite code is empty', async () => {
    const client = makeRpcStub({});
    await expect(joinGroup(client, { inviteCode: '' })).rejects.toThrow(
      'Enter a valid invite code.',
    );
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('throws immediately when invite code is only whitespace', async () => {
    const client = makeRpcStub({});
    await expect(joinGroup(client, { inviteCode: '   ' })).rejects.toThrow(
      'Enter a valid invite code.',
    );
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('throws immediately when display name override exceeds 80 chars', async () => {
    const client = makeRpcStub({});
    await expect(
      joinGroup(client, { inviteCode: 'code123', displayNameOverride: 'x'.repeat(81) }),
    ).rejects.toThrow('Display name override must be 80 characters or less.');
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('calls rpc_join_group_with_invite with trimmed invite code without altering casing', async () => {
    const client = makeRpcStub({
      data: { group_id: 'grp-1', member_id: 'mem-1', role: 'MEMBER', status: 'JOINED' },
    });
    const result = await joinGroup(client, {
      inviteCode: '  4f8a3c1e2b0d9f8e7a6b5c4d3e2f1a0b  ',
      idempotencyKey: 'key-join-1',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_join_group_with_invite', {
      p_invite_code: '4f8a3c1e2b0d9f8e7a6b5c4d3e2f1a0b',
      p_display_name_override: undefined,
      p_idempotency_key: 'key-join-1',
    });
    expect(result).toEqual({
      groupId: 'grp-1',
      memberId: 'mem-1',
      role: 'MEMBER',
      status: 'JOINED',
    });
  });

  it('forwards display_name_override when provided', async () => {
    const client = makeRpcStub({
      data: { group_id: 'grp-1', member_id: 'mem-1', role: 'MEMBER', status: 'JOINED' },
    });
    await joinGroup(client, {
      inviteCode: 'code123',
      displayNameOverride: '  Rider Nick  ',
      idempotencyKey: 'key-2',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_join_group_with_invite', {
      p_invite_code: 'code123',
      p_display_name_override: 'Rider Nick',
      p_idempotency_key: 'key-2',
    });
  });

  it('generates an idempotency key when none is provided', async () => {
    const client = makeRpcStub({
      data: { group_id: 'grp-1', member_id: 'mem-1', role: 'MEMBER', status: 'JOINED' },
    });
    await joinGroup(client, { inviteCode: 'code123' });
    const call = (client.rpc as ReturnType<typeof vi.fn>).mock.calls[0] as [string, Record<string, unknown>];
    expect(call[1]['p_idempotency_key']).toBeTruthy();
    expect(typeof call[1]['p_idempotency_key']).toBe('string');
  });

  it('maps INVALID_INVITE_CODE backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0404: INVALID_INVITE_CODE' },
    });
    await expect(joinGroup(client, { inviteCode: 'badcode' })).rejects.toThrow(
      'Invalid invite code. Check the code and try again.',
    );
  });

  it('maps INVITE_CODE_REQUIRED backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0400: INVITE_CODE_REQUIRED' },
    });
    await expect(joinGroup(client, { inviteCode: 'badcode' })).rejects.toThrow(
      'Invalid invite code. Check the code and try again.',
    );
  });

  it('maps INVITE_EXPIRED backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: INVITE_EXPIRED' },
    });
    await expect(joinGroup(client, { inviteCode: 'expired' })).rejects.toThrow(
      'This invite code has expired.',
    );
  });

  it('maps INVITE_REVOKED backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: INVITE_REVOKED' },
    });
    await expect(joinGroup(client, { inviteCode: 'revoked' })).rejects.toThrow(
      'This invite code has been revoked by a group admin.',
    );
  });

  it('maps INVITE_MAX_USES_REACHED backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: INVITE_MAX_USES_REACHED' },
    });
    await expect(joinGroup(client, { inviteCode: 'exhausted' })).rejects.toThrow(
      'This invite code has reached its maximum number of uses.',
    );
  });

  it('maps ALREADY_ACTIVE_GROUP_MEMBER backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: ALREADY_ACTIVE_GROUP_MEMBER' },
    });
    await expect(joinGroup(client, { inviteCode: 'code' })).rejects.toThrow(
      'You are already an active member of this group.',
    );
  });

  it('maps PROFILE_NOT_FOUND backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0404: PROFILE_NOT_FOUND' },
    });
    await expect(joinGroup(client, { inviteCode: 'code' })).rejects.toThrow(
      'User profile not found. Please complete profile onboarding.',
    );
  });

  it('maps IDEMPOTENCY_KEY_REUSED backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: IDEMPOTENCY_KEY_REUSED' },
    });
    await expect(joinGroup(client, { inviteCode: 'code' })).rejects.toThrow(
      'Idempotency key reused with different parameters.',
    );
  });

  it('maps INVALID_DISPLAY_NAME_OVERRIDE backend error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0400: INVALID_DISPLAY_NAME_OVERRIDE' },
    });
    await expect(joinGroup(client, { inviteCode: 'code' })).rejects.toThrow(
      'Display name override must be 80 characters or less.',
    );
  });

  it('throws raw message for unrecognized backend errors', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'Database connection failed' },
    });
    await expect(joinGroup(client, { inviteCode: 'code' })).rejects.toThrow(
      'Database connection failed',
    );
  });

  it('throws when RPC returns null data with no error', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(joinGroup(client, { inviteCode: 'code' })).rejects.toThrow(
      'Failed to join group: no data returned from server.',
    );
  });
});

// ===========================================================================
// 7. deriveInviteStatus
// ===========================================================================

describe('deriveInviteStatus', () => {
  const baseTime = new Date('2026-06-01T12:00:00Z');

  it('returns REVOKED when revokedAt is set regardless of expiresAt or maxUses', () => {
    expect(
      deriveInviteStatus(
        {
          revokedAt: '2026-05-01T00:00:00Z',
          expiresAt: '2026-07-01T00:00:00Z',
          maxUses: 10,
          useCount: 1,
        },
        baseTime,
      ),
    ).toBe('REVOKED');
  });

  it('returns EXPIRED when expiresAt is in the past and not revoked', () => {
    expect(
      deriveInviteStatus(
        {
          revokedAt: null,
          expiresAt: '2026-05-01T00:00:00Z',
          maxUses: 10,
          useCount: 1,
        },
        baseTime,
      ),
    ).toBe('EXPIRED');
  });

  it('returns EXPIRED exactly at expiry boundary', () => {
    expect(
      deriveInviteStatus(
        {
          revokedAt: null,
          expiresAt: baseTime.toISOString(),
          maxUses: 10,
          useCount: 1,
        },
        baseTime,
      ),
    ).toBe('EXPIRED');
  });

  it('returns EXHAUSTED when useCount >= maxUses and not revoked or expired', () => {
    expect(
      deriveInviteStatus(
        {
          revokedAt: null,
          expiresAt: '2026-07-01T00:00:00Z',
          maxUses: 5,
          useCount: 5,
        },
        baseTime,
      ),
    ).toBe('EXHAUSTED');

    expect(
      deriveInviteStatus(
        {
          revokedAt: null,
          expiresAt: null,
          maxUses: 5,
          useCount: 6,
        },
        baseTime,
      ),
    ).toBe('EXHAUSTED');
  });

  it('returns ACTIVE when none of the terminal conditions are met', () => {
    expect(
      deriveInviteStatus(
        {
          revokedAt: null,
          expiresAt: '2026-07-01T00:00:00Z',
          maxUses: 5,
          useCount: 4,
        },
        baseTime,
      ),
    ).toBe('ACTIVE');

    expect(
      deriveInviteStatus(
        {
          revokedAt: null,
          expiresAt: null,
          maxUses: null,
          useCount: 100,
        },
        baseTime,
      ),
    ).toBe('ACTIVE');
  });
});

// ===========================================================================
// 8. fetchGroupInvites
// ===========================================================================

describe('fetchGroupInvites', () => {
  it('returns mapped invitations and derives status', async () => {
    const mockRows = [
      {
        id: 'inv-1',
        group_id: 'grp-1',
        created_by_member_id: 'mem-1',
        expires_at: '2099-01-01T00:00:00Z',
        revoked_at: null,
        max_uses: 10,
        use_count: 2,
        created_at: '2026-01-01T00:00:00Z',
      },
    ];

    const queryMock = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: mockRows, error: null }),
    };

    const client = {
      from: vi.fn().mockReturnValue(queryMock),
    } as unknown as Parameters<typeof fetchGroupInvites>[0];

    const result = await fetchGroupInvites(client, 'grp-1');
    expect(client.from).toHaveBeenCalledWith('group_invites');
    expect(queryMock.select).toHaveBeenCalledWith(
      'id, group_id, created_by_member_id, expires_at, revoked_at, max_uses, use_count, created_at',
    );
    expect(queryMock.eq).toHaveBeenCalledWith('group_id', 'grp-1');
    expect(queryMock.order).toHaveBeenCalledWith('created_at', { ascending: false });

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      id: 'inv-1',
      groupId: 'grp-1',
      createdByMemberId: 'mem-1',
      expiresAt: '2099-01-01T00:00:00Z',
      revokedAt: null,
      maxUses: 10,
      useCount: 2,
      createdAt: '2026-01-01T00:00:00Z',
      status: 'ACTIVE',
    });
  });

  it('returns empty array when data is null or empty', async () => {
    const queryMock = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: [], error: null }),
    };
    const client = {
      from: vi.fn().mockReturnValue(queryMock),
    } as unknown as Parameters<typeof fetchGroupInvites>[0];

    const result = await fetchGroupInvites(client, 'grp-1');
    expect(result).toEqual([]);
  });

  it('throws when Supabase returns an error', async () => {
    const queryMock = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: null, error: { message: 'RLS denied' } }),
    };
    const client = {
      from: vi.fn().mockReturnValue(queryMock),
    } as unknown as Parameters<typeof fetchGroupInvites>[0];

    await expect(fetchGroupInvites(client, 'grp-1')).rejects.toThrow('RLS denied');
  });
});

// ===========================================================================
// 9. createGroupInvite
// ===========================================================================

describe('createGroupInvite', () => {
  it('throws when groupId is missing', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(createGroupInvite(client, { groupId: '' })).rejects.toThrow(
      'Group ID is required.',
    );
  });

  it('throws when expiresInHours is invalid', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      createGroupInvite(client, { groupId: 'grp-1', expiresInHours: 0 }),
    ).rejects.toThrow('Expiry must be between 1 and 8760 hours.');
    await expect(
      createGroupInvite(client, { groupId: 'grp-1', expiresInHours: 9000 }),
    ).rejects.toThrow('Expiry must be between 1 and 8760 hours.');
  });

  it('throws when maxUses is invalid', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      createGroupInvite(client, { groupId: 'grp-1', maxUses: 0 }),
    ).rejects.toThrow('Maximum uses must be between 1 and 1000.');
    await expect(
      createGroupInvite(client, { groupId: 'grp-1', maxUses: 1500 }),
    ).rejects.toThrow('Maximum uses must be between 1 and 1000.');
  });

  it('calls rpc_create_group_invite with correct arguments and returns CREATED result', async () => {
    const client = makeRpcStub({
      data: {
        invite_id: 'inv-123',
        group_id: 'grp-1',
        expires_at: '2026-06-04T00:00:00Z',
        max_uses: 5,
        status: 'CREATED',
        invite_code: 'abcdef1234567890abcdef1234567890',
      },
      error: null,
    });

    const result = await createGroupInvite(client, {
      groupId: 'grp-1',
      expiresInHours: 72,
      maxUses: 5,
      idempotencyKey: 'custom-key',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_create_group_invite', {
      p_group_id: 'grp-1',
      p_idempotency_key: 'custom-key',
      p_expires_in_hours: 72,
      p_max_uses: 5,
    });

    expect(result).toEqual({
      inviteId: 'inv-123',
      groupId: 'grp-1',
      expiresAt: '2026-06-04T00:00:00Z',
      maxUses: 5,
      status: 'CREATED',
      inviteCode: 'abcdef1234567890abcdef1234567890',
    });
  });

  it('handles ALREADY_CREATED replay without plaintext code', async () => {
    const client = makeRpcStub({
      data: {
        invite_id: 'inv-123',
        group_id: 'grp-1',
        expires_at: '2026-06-04T00:00:00Z',
        max_uses: 5,
        status: 'ALREADY_CREATED',
      },
      error: null,
    });

    const result = await createGroupInvite(client, {
      groupId: 'grp-1',
    });

    expect(result.status).toBe('ALREADY_CREATED');
    expect(result.inviteCode).toBeUndefined();
  });

  it('maps NOT_ADMIN / NOT_GROUP_MEMBER error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0403: NOT_ADMIN' },
    });
    await expect(createGroupInvite(client, { groupId: 'grp-1' })).rejects.toThrow(
      'You must be a group admin to create invitations.',
    );
  });

  it('maps IDEMPOTENCY_KEY_REUSED error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: IDEMPOTENCY_KEY_REUSED' },
    });
    await expect(createGroupInvite(client, { groupId: 'grp-1' })).rejects.toThrow(
      'Idempotency key reused with different parameters.',
    );
  });

  it('throws when server returns null data', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(createGroupInvite(client, { groupId: 'grp-1' })).rejects.toThrow(
      'Failed to create invitation: no data returned from server.',
    );
  });
});

// ===========================================================================
// 10. revokeGroupInvite
// ===========================================================================

describe('revokeGroupInvite', () => {
  it('calls rpc_revoke_group_invite and returns REVOKED status', async () => {
    const client = makeRpcStub({
      data: {
        invite_id: 'inv-123',
        group_id: 'grp-1',
        status: 'REVOKED',
      },
      error: null,
    });

    const result = await revokeGroupInvite(client, {
      groupId: 'grp-1',
      inviteId: 'inv-123',
      idempotencyKey: 'revoke-key',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_revoke_group_invite', {
      p_group_id: 'grp-1',
      p_invite_id: 'inv-123',
      p_idempotency_key: 'revoke-key',
    });

    expect(result).toEqual({
      inviteId: 'inv-123',
      groupId: 'grp-1',
      status: 'REVOKED',
    });
  });

  it('maps NOT_ADMIN error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0403: NOT_ADMIN' },
    });
    await expect(
      revokeGroupInvite(client, {
        groupId: 'grp-1',
        inviteId: 'inv-123',
        idempotencyKey: 'key',
      }),
    ).rejects.toThrow('You must be a group admin to revoke invitations.');
  });

  it('maps INVITE_NOT_FOUND error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0404: INVITE_NOT_FOUND' },
    });
    await expect(
      revokeGroupInvite(client, {
        groupId: 'grp-1',
        inviteId: 'inv-123',
        idempotencyKey: 'key',
      }),
    ).rejects.toThrow('Invitation not found or does not belong to this group.');
  });

  it('maps IDEMPOTENCY_KEY_REUSED error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: IDEMPOTENCY_KEY_REUSED' },
    });
    await expect(
      revokeGroupInvite(client, {
        groupId: 'grp-1',
        inviteId: 'inv-123',
        idempotencyKey: 'key',
      }),
    ).rejects.toThrow('Idempotency key reused with different parameters.');
  });

  it('throws when server returns null data', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      revokeGroupInvite(client, {
        groupId: 'grp-1',
        inviteId: 'inv-123',
        idempotencyKey: 'key',
      }),
    ).rejects.toThrow('Failed to revoke invitation: no data returned.');
  });
});

// ===========================================================================
// 11. leaveGroup
// ===========================================================================

describe('leaveGroup', () => {
  it('throws when groupId is missing', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(leaveGroup(client, { groupId: '   ' })).rejects.toThrow(
      'Group ID is required.',
    );
  });

  it('calls rpc_leave_group with correct arguments and returns LEFT result', async () => {
    const client = makeRpcStub({
      data: {
        group_id: 'grp-1',
        member_id: 'mem-1',
        status: 'LEFT',
      },
      error: null,
    });

    const result = await leaveGroup(client, {
      groupId: 'grp-1',
      idempotencyKey: 'custom-key',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_leave_group', {
      p_group_id: 'grp-1',
      p_idempotency_key: 'custom-key',
    });

    expect(result).toEqual({
      groupId: 'grp-1',
      memberId: 'mem-1',
      status: 'LEFT',
    });
  });

  it('maps NOT_GROUP_MEMBER error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0403: NOT_GROUP_MEMBER' },
    });
    await expect(leaveGroup(client, { groupId: 'grp-1' })).rejects.toThrow(
      'You are not an active member of this group.',
    );
  });

  it('maps LAST_ADMIN_CANNOT_LEAVE error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: LAST_ADMIN_CANNOT_LEAVE' },
    });
    await expect(leaveGroup(client, { groupId: 'grp-1' })).rejects.toThrow(
      'You are the last admin of this group. Promote another member to admin before leaving.',
    );
  });

  it('maps IDEMPOTENCY_KEY_REUSED error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: IDEMPOTENCY_KEY_REUSED' },
    });
    await expect(leaveGroup(client, { groupId: 'grp-1' })).rejects.toThrow(
      'Idempotency key reused with different parameters.',
    );
  });

  it('throws when server returns null data', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(leaveGroup(client, { groupId: 'grp-1' })).rejects.toThrow(
      'Failed to leave group: no data returned from server.',
    );
  });
});

// ===========================================================================
// 12. removeGroupMember
// ===========================================================================

describe('removeGroupMember', () => {
  it('throws when groupId or targetMemberId is missing', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      removeGroupMember(client, { groupId: '', targetMemberId: 'mem-2' }),
    ).rejects.toThrow('Group ID is required.');
    await expect(
      removeGroupMember(client, { groupId: 'grp-1', targetMemberId: '' }),
    ).rejects.toThrow('Target member ID is required.');
  });

  it('calls rpc_remove_group_member with correct arguments and returns REMOVED result', async () => {
    const client = makeRpcStub({
      data: {
        group_id: 'grp-1',
        member_id: 'mem-2',
        status: 'REMOVED',
      },
      error: null,
    });

    const result = await removeGroupMember(client, {
      groupId: 'grp-1',
      targetMemberId: 'mem-2',
      idempotencyKey: 'remove-key',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_remove_group_member', {
      p_group_id: 'grp-1',
      p_target_member_id: 'mem-2',
      p_idempotency_key: 'remove-key',
    });

    expect(result).toEqual({
      groupId: 'grp-1',
      memberId: 'mem-2',
      status: 'REMOVED',
    });
  });

  it('maps NOT_ADMIN / NOT_GROUP_MEMBER error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0403: NOT_ADMIN' },
    });
    await expect(
      removeGroupMember(client, { groupId: 'grp-1', targetMemberId: 'mem-2' }),
    ).rejects.toThrow('You must be a group admin to remove members.');
  });

  it('maps CANNOT_REMOVE_SELF error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0400: CANNOT_REMOVE_SELF' },
    });
    await expect(
      removeGroupMember(client, { groupId: 'grp-1', targetMemberId: 'mem-1' }),
    ).rejects.toThrow('You cannot remove yourself. Use Leave Group instead.');
  });

  it('maps TARGET_MEMBER_NOT_ACTIVE error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0404: TARGET_MEMBER_NOT_ACTIVE' },
    });
    await expect(
      removeGroupMember(client, { groupId: 'grp-1', targetMemberId: 'mem-2' }),
    ).rejects.toThrow('The target member is not an active member of this group.');
  });

  it('maps IDEMPOTENCY_KEY_REUSED error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: IDEMPOTENCY_KEY_REUSED' },
    });
    await expect(
      removeGroupMember(client, { groupId: 'grp-1', targetMemberId: 'mem-2' }),
    ).rejects.toThrow('Idempotency key reused with different parameters.');
  });

  it('throws when server returns null data', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      removeGroupMember(client, { groupId: 'grp-1', targetMemberId: 'mem-2' }),
    ).rejects.toThrow('Failed to remove member: no data returned from server.');
  });
});

// ===========================================================================
// 13. changeMemberRole
// ===========================================================================

describe('changeMemberRole', () => {
  it('throws when parameters are missing or invalid', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      changeMemberRole(client, {
        groupId: '',
        targetMemberId: 'mem-2',
        newRole: 'ADMIN',
      }),
    ).rejects.toThrow('Group ID is required.');

    await expect(
      changeMemberRole(client, {
        groupId: 'grp-1',
        targetMemberId: '',
        newRole: 'ADMIN',
      }),
    ).rejects.toThrow('Target member ID is required.');

    await expect(
      changeMemberRole(client, {
        groupId: 'grp-1',
        targetMemberId: 'mem-2',
        newRole: 'SUPERUSER' as unknown as 'ADMIN',
      }),
    ).rejects.toThrow("Role must be 'ADMIN' or 'MEMBER'.");
  });

  it('calls rpc_change_member_role with correct arguments and returns ROLE_UPDATED result', async () => {
    const client = makeRpcStub({
      data: {
        group_id: 'grp-1',
        member_id: 'mem-2',
        role: 'ADMIN',
        status: 'ROLE_UPDATED',
      },
      error: null,
    });

    const result = await changeMemberRole(client, {
      groupId: 'grp-1',
      targetMemberId: 'mem-2',
      newRole: 'ADMIN',
      idempotencyKey: 'role-key',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_change_member_role', {
      p_group_id: 'grp-1',
      p_target_member_id: 'mem-2',
      p_new_role: 'ADMIN',
      p_idempotency_key: 'role-key',
    });

    expect(result).toEqual({
      groupId: 'grp-1',
      memberId: 'mem-2',
      role: 'ADMIN',
      status: 'ROLE_UPDATED',
    });
  });

  it('maps NOT_ADMIN / NOT_GROUP_MEMBER error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0403: NOT_ADMIN' },
    });
    await expect(
      changeMemberRole(client, {
        groupId: 'grp-1',
        targetMemberId: 'mem-2',
        newRole: 'ADMIN',
      }),
    ).rejects.toThrow('You must be a group admin to change member roles.');
  });

  it('maps TARGET_MEMBER_NOT_ACTIVE error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0404: TARGET_MEMBER_NOT_ACTIVE' },
    });
    await expect(
      changeMemberRole(client, {
        groupId: 'grp-1',
        targetMemberId: 'mem-2',
        newRole: 'ADMIN',
      }),
    ).rejects.toThrow('The target member is not an active member of this group.');
  });

  it('maps CANNOT_DEMOTE_LAST_ADMIN error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: CANNOT_DEMOTE_LAST_ADMIN' },
    });
    await expect(
      changeMemberRole(client, {
        groupId: 'grp-1',
        targetMemberId: 'mem-1',
        newRole: 'MEMBER',
      }),
    ).rejects.toThrow(
      'Cannot demote the last admin of the group. Promote another member first.',
    );
  });

  it('maps IDEMPOTENCY_KEY_REUSED error', async () => {
    const client = makeRpcStub({
      data: null,
      error: { message: 'P0409: IDEMPOTENCY_KEY_REUSED' },
    });
    await expect(
      changeMemberRole(client, {
        groupId: 'grp-1',
        targetMemberId: 'mem-2',
        newRole: 'ADMIN',
      }),
    ).rejects.toThrow('Idempotency key reused with different parameters.');
  });

  it('throws when server returns null data', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      changeMemberRole(client, {
        groupId: 'grp-1',
        targetMemberId: 'mem-2',
        newRole: 'ADMIN',
      }),
    ).rejects.toThrow('Failed to change member role: no data returned from server.');
  });
});

// ===========================================================================
// 14. createRide
// ===========================================================================

describe('createRide', () => {
  const validShares = [
    { memberId: 'mem-2', amountPaise: 5000 },
    { memberId: 'mem-1', amountPaise: 5000 },
  ];

  it('validates required inputs before calling RPC', async () => {
    const client = makeRpcStub({ data: null, error: null });

    await expect(
      createRide(client, {
        groupId: '  ',
        paidByMemberId: 'mem-1',
        description: 'Auto to Metro',
        totalPaise: 10000,
        splitType: 'equal',
        shares: validShares,
      }),
    ).rejects.toThrow('Group ID is required.');

    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: '  ',
        description: 'Auto to Metro',
        totalPaise: 10000,
        splitType: 'equal',
        shares: validShares,
      }),
    ).rejects.toThrow('Payer member ID is required.');

    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: 'mem-1',
        description: '  ',
        totalPaise: 10000,
        splitType: 'equal',
        shares: validShares,
      }),
    ).rejects.toThrow('Ride description is required.');

    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: 'mem-1',
        description: 'a'.repeat(201),
        totalPaise: 10000,
        splitType: 'equal',
        shares: validShares,
      }),
    ).rejects.toThrow('Ride description must be 200 characters or less.');

    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: 'mem-1',
        description: 'Auto to Metro',
        totalPaise: 0,
        splitType: 'equal',
        shares: validShares,
      }),
    ).rejects.toThrow('Total fare must be a positive integer in paise');

    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: 'mem-1',
        description: 'Auto to Metro',
        totalPaise: 10000,
        splitType: 'invalid' as unknown as 'equal',
        shares: validShares,
      }),
    ).rejects.toThrow("Split type must be 'equal' or 'custom'.");

    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: 'mem-1',
        description: 'Auto to Metro',
        totalPaise: 10000,
        splitType: 'equal',
        shares: [],
      }),
    ).rejects.toThrow('At least one passenger share is required.');

    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: 'mem-1',
        description: 'Auto to Metro',
        totalPaise: 10000,
        splitType: 'equal',
        shares: [
          { memberId: 'mem-1', amountPaise: 5000 },
          { memberId: 'mem-1', amountPaise: 5000 },
        ],
      }),
    ).rejects.toThrow('Each passenger can only appear once in shares.');

    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: 'mem-1',
        description: 'Auto to Metro',
        totalPaise: 10000,
        splitType: 'equal',
        shares: [
          { memberId: 'mem-1', amountPaise: 6000 },
          { memberId: 'mem-2', amountPaise: 5000 },
        ],
      }),
    ).rejects.toThrow('The sum of passenger shares must equal the total fare.');
  });

  it('calls rpc_create_ride with sorted shares and returns success result', async () => {
    const client = makeRpcStub({
      data: {
        ride_id: 'ride-123',
        group_id: 'grp-1',
        status: 'ACTIVE',
        total_paise: 10000,
      },
      error: null,
    });

    const result = await createRide(client, {
      groupId: 'grp-1',
      paidByMemberId: 'mem-1',
      description: 'Auto to Metro',
      rideAt: '2026-11-29T10:00:00.000Z',
      totalPaise: 10000,
      splitType: 'equal',
      shares: [
        { memberId: 'mem-z', amountPaise: 5000 },
        { memberId: 'mem-a', amountPaise: 5000 },
      ],
      idempotencyKey: 'test-key-123',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_create_ride', {
      p_group_id: 'grp-1',
      p_paid_by_member_id: 'mem-1',
      p_description: 'Auto to Metro',
      p_ride_at: '2026-11-29T10:00:00.000Z',
      p_total_paise: 10000,
      p_split_type: 'equal',
      p_shares: [
        { member_id: 'mem-a', amount_paise: 5000 },
        { member_id: 'mem-z', amount_paise: 5000 },
      ],
      p_idempotency_key: 'test-key-123',
    });

    expect(result).toEqual({
      rideId: 'ride-123',
      groupId: 'grp-1',
      status: 'ACTIVE',
      totalPaise: 10000,
    });
  });

  it('maps backend errors accurately', async () => {
    const errorMap = [
      ['NOT_GROUP_MEMBER', 'You are not an active member of this group.'],
      ['PAYER_NOT_IN_GROUP', 'The payer is not an active member of this group.'],
      ['SHARE_MEMBER_NOT_ACTIVE', 'One or more passengers are not active members of this group.'],
      ['EQUAL_SPLIT_MISMATCH', 'Equal split calculation mismatch.'],
      ['SHARE_SUM_MISMATCH', 'The sum of passenger shares must equal the total fare.'],
      ['INVALID_RIDE_DESCRIPTION', 'Ride description must be between 1 and 200 characters.'],
      ['INVALID_TOTAL_PAISE', 'Total fare must be a positive integer in paise.'],
      ['IDEMPOTENCY_KEY_REUSED', 'Idempotency key reused with different parameters.'],
    ];

    for (const [code, expectedMessage] of errorMap) {
      const client = makeRpcStub({
        data: null,
        error: { message: `P0400: ${code}` },
      });
      await expect(
        createRide(client, {
          groupId: 'grp-1',
          paidByMemberId: 'mem-1',
          description: 'Auto to Metro',
          totalPaise: 10000,
          splitType: 'equal',
          shares: validShares,
        }),
      ).rejects.toThrow(expectedMessage);
    }
  });

  it('throws when server returns null data', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      createRide(client, {
        groupId: 'grp-1',
        paidByMemberId: 'mem-1',
        description: 'Auto to Metro',
        totalPaise: 10000,
        splitType: 'equal',
        shares: validShares,
      }),
    ).rejects.toThrow('Failed to create ride: no data returned from server.');
  });
});

// ===========================================================================
// 15. cancelRide
// ===========================================================================

describe('cancelRide', () => {
  it('throws when rideId is missing', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(cancelRide(client, { rideId: '  ' })).rejects.toThrow(
      'Ride ID is required.',
    );
  });

  it('calls rpc_cancel_ride and parses response', async () => {
    const client = makeRpcStub({
      data: {
        ride_id: 'ride-1',
        group_id: 'grp-1',
        status: 'CANCELLED',
        rejected_pending_settlements: 2,
      },
      error: null,
    });

    const result = await cancelRide(client, {
      rideId: 'ride-1',
      idempotencyKey: 'cancel-key',
    });

    expect(client.rpc).toHaveBeenCalledWith('rpc_cancel_ride', {
      p_ride_id: 'ride-1',
      p_idempotency_key: 'cancel-key',
    });

    expect(result).toEqual({
      rideId: 'ride-1',
      groupId: 'grp-1',
      status: 'CANCELLED',
      rejectedPendingSettlements: 2,
    });
  });

  it('maps backend cancellation errors accurately', async () => {
    const errorMap = [
      ['RIDE_NOT_FOUND', 'Ride not found.'],
      ['NOT_GROUP_MEMBER', 'You are not an active member of this group.'],
      ['RIDE_ALREADY_CANCELLED', 'This ride has already been cancelled.'],
      [
        'NOT_AUTHORIZED_TO_CANCEL_RIDE',
        'You are not authorized to cancel this ride. Only the creator, payer, or a group admin can cancel it.',
      ],
      ['IDEMPOTENCY_KEY_REUSED', 'Idempotency key reused with different parameters.'],
    ];

    for (const [code, expectedMessage] of errorMap) {
      const client = makeRpcStub({
        data: null,
        error: { message: `P0403: ${code}` },
      });
      await expect(cancelRide(client, { rideId: 'ride-1' })).rejects.toThrow(
        expectedMessage,
      );
    }
  });

  it('throws when server returns null data', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(cancelRide(client, { rideId: 'ride-1' })).rejects.toThrow(
      'Failed to cancel ride: no data returned from server.',
    );
  });
});

// ===========================================================================
// 16. formatRideDateTimeLabel
// ===========================================================================

describe('formatRideDateTimeLabel', () => {
  it('formats same-day ISO datetime with time', () => {
    const now = new Date();
    const label = formatRideDateTimeLabel(now.toISOString());
    expect(label).toMatch(/^Today, \d{1,2}:\d{2}\s[ap]m$/i);
  });

  it('formats past date with month and day', () => {
    const label = formatRideDateTimeLabel('2026-01-15T09:30:00.000Z');
    expect(label).toContain('15 Jan');
  });

  it('returns raw string if unparseable', () => {
    expect(formatRideDateTimeLabel('invalid-date')).toBe('invalid-date');
  });
});

// ===========================================================================
// 17. fetchGroupFinancials
// ===========================================================================

describe('fetchGroupFinancials', () => {
  function makeFinancialsClient({
    rides = [],
    shares = [],
    ledger = [],
    settlements = [],
    allocations = [],
    notifications = [],
    ridesError = null,
    sharesError = null,
    ledgerError = null,
    settlementsError = null,
    allocationsError = null,
    refunds = [],
    refundAllocations = [],
    refundsError = null,
    refundAllocationsError = null,
    notificationsError = null,
  }: {
    rides?: Record<string, unknown>[];
    shares?: Record<string, unknown>[];
    ledger?: Record<string, unknown>[];
    settlements?: Record<string, unknown>[];
    allocations?: Record<string, unknown>[];
    refunds?: Record<string, unknown>[];
    refundAllocations?: Record<string, unknown>[];
    notifications?: Record<string, unknown>[];
    ridesError?: { message: string } | null;
    sharesError?: { message: string } | null;
    ledgerError?: { message: string } | null;
    settlementsError?: { message: string } | null;
    allocationsError?: { message: string } | null;
    refundsError?: { message: string } | null;
    refundAllocationsError?: { message: string } | null;
    notificationsError?: { message: string } | null;
  }) {
    const ridesQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: rides, error: ridesError }),
    };

    const sharesQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockResolvedValue({ data: shares, error: sharesError }),
    };

    const ledgerQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: ledger, error: ledgerError }),
    };

    const settlementsQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: settlements, error: settlementsError }),
    };

    const allocationsQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockResolvedValue({ data: allocations, error: allocationsError }),
    };

    const refundsQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: refunds, error: refundsError }),
    };

    const refundAllocationsQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockResolvedValue({ data: refundAllocations, error: refundAllocationsError }),
    };

    const notificationsQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: notifications, error: notificationsError }),
    };

    const from = vi.fn((table: string) => {
      if (table === 'rides') return ridesQuery;
      if (table === 'ride_shares') return sharesQuery;
      if (table === 'ledger_entries') return ledgerQuery;
      if (table === 'settlements') return settlementsQuery;
      if (table === 'settlement_allocations') return allocationsQuery;
      if (table === 'refunds') return refundsQuery;
      if (table === 'refund_allocations') return refundAllocationsQuery;
      if (table === 'notifications') return notificationsQuery;
      throw new Error(`Unexpected table: ${table}`);
    });

    return { from } as unknown as Parameters<typeof createRide>[0];
  }

  it('throws when groupId is missing', async () => {
    const client = makeFinancialsClient({});
    await expect(fetchGroupFinancials(client, '  ')).rejects.toThrow(
      'Group ID is required.',
    );
  });

  it('fetches rides, shares, and ledger entries and maps them correctly', async () => {
    const mockRides = [
      {
        id: 'r-1',
        group_id: 'grp-1',
        description: 'Auto fare',
        ride_at: '2026-11-28T10:00:00Z',
        total_paise: 6000,
        paid_by_member_id: 'mem-1',
        paid_by_name_snapshot: 'Shubham',
        split_type: 'equal',
        status: 'ACTIVE',
        cancelled_at: null,
      },
    ];

    const mockShares = [
      {
        id: 'rs-1',
        ride_id: 'r-1',
        group_id: 'grp-1',
        member_id: 'mem-1',
        member_name_snapshot: 'Shubham',
        amount_paise: 3000,
      },
      {
        id: 'rs-2',
        ride_id: 'r-1',
        group_id: 'grp-1',
        member_id: 'mem-2',
        member_name_snapshot: 'Meera',
        amount_paise: 3000,
      },
    ];

    const mockLedger = [
      {
        id: 'le-1',
        event_id: 'ride_charge:r-1',
        group_id: 'grp-1',
        type: 'RIDE_CHARGE',
        from_member_id: 'mem-2',
        from_member_name_snapshot: 'Meera',
        to_member_id: 'mem-1',
        to_member_name_snapshot: 'Shubham',
        amount_paise: 3000,
        ride_id: 'r-1',
        settlement_id: null,
        refund_id: null,
        idempotency_key: 'charge-1',
        created_at: '2026-11-28T10:00:01Z',
      },
    ];

    const client = makeFinancialsClient({
      rides: mockRides,
      shares: mockShares,
      ledger: mockLedger,
    });

    const result = await fetchGroupFinancials(client, 'grp-1');

    expect(result.groupId).toBe('grp-1');
    expect(result.rides).toHaveLength(1);
    expect(result.rides[0].id).toBe('r-1');
    expect(result.rides[0].totalPaise).toBe(6000);
    expect(result.rides[0].paidByNameSnapshot).toBe('Shubham');
    expect(result.rides[0].shares).toHaveLength(2);
    expect(result.rides[0].shares[1].memberNameSnapshot).toBe('Meera');

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].id).toBe('le-1');
    expect(result.entries[0].referenceId).toBe('r-1');
    expect(result.entries[0].fromMemberNameSnapshot).toBe('Meera');
    expect(result.entries[0].amountPaise).toBe(3000);
  });

  it('propagates database read errors', async () => {
    const client1 = makeFinancialsClient({ ridesError: { message: 'Network error' } });
    await expect(fetchGroupFinancials(client1, 'grp-1')).rejects.toThrow(
      'Failed to fetch group rides: Network error',
    );

    const client2 = makeFinancialsClient({ sharesError: { message: 'Permission denied' } });
    await expect(fetchGroupFinancials(client2, 'grp-1')).rejects.toThrow(
      'Failed to fetch ride shares: Permission denied',
    );

    const client3 = makeFinancialsClient({ ledgerError: { message: 'Timeout' } });
    await expect(fetchGroupFinancials(client3, 'grp-1')).rejects.toThrow(
      'Failed to fetch ledger entries: Timeout',
    );
  });

  describe('Phase 5.10A — Notification status reconciliation against linked settlements', () => {
    it('reconciles PENDING_CONFIRMATION notification to CONFIRMED when settlement is CONFIRMED while preserving unrelated fields', async () => {
      const mockSettlements = [
        {
          id: 'set-1',
          group_id: 'grp-1',
          payer_member_id: 'mem-1',
          payer_name_snapshot: 'Payer',
          recipient_member_id: 'mem-2',
          recipient_name_snapshot: 'Recipient',
          amount_paise: 5000,
          status: 'CONFIRMED',
          created_at: '2026-12-01T10:00:00Z',
          resolved_at: '2026-12-01T10:05:00Z',
          confirmation_idempotency_key: 'conf-1',
          payment_method: 'CASH',
        },
      ];
      const mockNotifications = [
        {
          id: 'notif-1',
          settlement_id: 'set-1',
          group_id: 'grp-1',
          initiator_member_id: 'mem-1',
          initiator_name_snapshot: 'Payer',
          notification_recipient_member_id: 'mem-2',
          counterparty_name_snapshot: 'Recipient',
          amount_paise: 5000,
          payment_method: 'CASH',
          note: 'Paid at gate',
          status: 'PENDING_CONFIRMATION',
          created_at: '2026-12-01T10:00:00Z',
          resolved_at: null,
        },
      ];

      const client = makeFinancialsClient({
        settlements: mockSettlements,
        notifications: mockNotifications,
      });

      const result = await fetchGroupFinancials(client, 'grp-1');
      expect(result.notifications).toHaveLength(1);
      expect(result.notifications[0]).toEqual({
        id: 'notif-1',
        settlementId: 'set-1',
        groupId: 'grp-1',
        groupName: '',
        payerMemberId: 'mem-1',
        payerNameSnapshot: 'Payer',
        recipientMemberId: 'mem-2',
        recipientNameSnapshot: 'Recipient',
        amountPaise: 5000,
        paymentMethod: 'CASH',
        note: 'Paid at gate',
        status: 'CONFIRMED',
        createdAtIso: '2026-12-01T10:00:00Z',
        resolvedAtIso: undefined,
      });
    });

    it('reconciles PENDING_CONFIRMATION notification to REJECTED when settlement is REJECTED while preserving unrelated fields', async () => {
      const mockSettlements = [
        {
          id: 'set-2',
          group_id: 'grp-1',
          payer_member_id: 'mem-1',
          payer_name_snapshot: 'Payer',
          recipient_member_id: 'mem-2',
          recipient_name_snapshot: 'Recipient',
          amount_paise: 3000,
          status: 'REJECTED',
          created_at: '2026-12-01T10:00:00Z',
          resolved_at: '2026-12-01T10:02:00Z',
          confirmation_idempotency_key: 'rej-1',
          payment_method: 'MANUAL_UPI',
        },
      ];
      const mockNotifications = [
        {
          id: 'notif-2',
          settlement_id: 'set-2',
          group_id: 'grp-1',
          initiator_member_id: 'mem-1',
          initiator_name_snapshot: 'Payer',
          notification_recipient_member_id: 'mem-2',
          counterparty_name_snapshot: 'Recipient',
          amount_paise: 3000,
          payment_method: 'MANUAL_UPI',
          note: null,
          status: 'PENDING_CONFIRMATION',
          created_at: '2026-12-01T10:00:00Z',
          resolved_at: null,
        },
      ];

      const client = makeFinancialsClient({
        settlements: mockSettlements,
        notifications: mockNotifications,
      });

      const result = await fetchGroupFinancials(client, 'grp-1');
      expect(result.notifications).toHaveLength(1);
      expect(result.notifications[0]).toEqual({
        id: 'notif-2',
        settlementId: 'set-2',
        groupId: 'grp-1',
        groupName: '',
        payerMemberId: 'mem-1',
        payerNameSnapshot: 'Payer',
        recipientMemberId: 'mem-2',
        recipientNameSnapshot: 'Recipient',
        amountPaise: 3000,
        paymentMethod: 'MANUAL_UPI',
        note: undefined,
        status: 'REJECTED',
        createdAtIso: '2026-12-01T10:00:00Z',
        resolvedAtIso: undefined,
      });
    });

    it('preserves stored notification status and ordering when linked settlement is PENDING', async () => {
      const mockSettlements = [
        {
          id: 'set-3',
          group_id: 'grp-1',
          payer_member_id: 'mem-1',
          payer_name_snapshot: 'Payer',
          recipient_member_id: 'mem-2',
          recipient_name_snapshot: 'Recipient',
          amount_paise: 4000,
          status: 'PENDING',
          created_at: '2026-12-01T10:00:00Z',
          resolved_at: null,
          confirmation_idempotency_key: 'pending-1',
          payment_method: 'CASH',
        },
      ];
      const mockNotifications = [
        {
          id: 'notif-3',
          settlement_id: 'set-3',
          group_id: 'grp-1',
          initiator_member_id: 'mem-1',
          initiator_name_snapshot: 'Payer',
          notification_recipient_member_id: 'mem-2',
          counterparty_name_snapshot: 'Recipient',
          amount_paise: 4000,
          payment_method: 'CASH',
          status: 'PENDING_CONFIRMATION',
          created_at: '2026-12-01T10:00:00Z',
          resolved_at: null,
        },
      ];

      const client = makeFinancialsClient({
        settlements: mockSettlements,
        notifications: mockNotifications,
      });

      const result = await fetchGroupFinancials(client, 'grp-1');
      expect(result.notifications).toHaveLength(1);
      expect(result.notifications[0].status).toBe('PENDING_CONFIRMATION');
    });

    it('retains notification and preserves stored status when linked settlement is missing', async () => {
      const mockNotifications = [
        {
          id: 'notif-4',
          settlement_id: 'set-missing',
          group_id: 'grp-1',
          initiator_member_id: 'mem-1',
          initiator_name_snapshot: 'Payer',
          notification_recipient_member_id: 'mem-2',
          counterparty_name_snapshot: 'Recipient',
          amount_paise: 2500,
          payment_method: 'CASH',
          status: 'PENDING_CONFIRMATION',
          created_at: '2026-12-01T10:00:00Z',
          resolved_at: null,
        },
      ];

      const client = makeFinancialsClient({
        settlements: [],
        notifications: mockNotifications,
      });

      const result = await fetchGroupFinancials(client, 'grp-1');
      expect(result.notifications).toHaveLength(1);
      expect(result.notifications[0].id).toBe('notif-4');
      expect(result.notifications[0].status).toBe('PENDING_CONFIRMATION');
    });
  });
});

// ===========================================================================
// 18. reportPayment
// ===========================================================================

describe('reportPayment', () => {
  const validAllocations = [
    {
      rideId: 'ride-1',
      debtorMemberId: 'mem-payer',
      creditorMemberId: 'mem-recipient',
      amountPaise: 5000,
    },
  ];

  it('validates required inputs before calling RPC', async () => {
    const client = makeRpcStub({ data: null, error: null });

    await expect(
      reportPayment(client, {
        groupId: '  ',
        recipientMemberId: 'mem-rec',
        amountPaise: 5000,
        paymentMethod: 'CASH',
        allocations: validAllocations,
      }),
    ).rejects.toThrow('Group ID is required.');

    await expect(
      reportPayment(client, {
        groupId: 'grp-1',
        recipientMemberId: '  ',
        amountPaise: 5000,
        paymentMethod: 'CASH',
        allocations: validAllocations,
      }),
    ).rejects.toThrow('Recipient member ID is required.');

    await expect(
      reportPayment(client, {
        groupId: 'grp-1',
        recipientMemberId: 'mem-rec',
        amountPaise: 0,
        paymentMethod: 'CASH',
        allocations: validAllocations,
      }),
    ).rejects.toThrow('Payment amount must be a positive integer in paise up to ₹10,00,00,000.');

    await expect(
      reportPayment(client, {
        groupId: 'grp-1',
        recipientMemberId: 'mem-rec',
        amountPaise: 5000,
        paymentMethod: 'INVALID' as unknown as 'CASH',
        allocations: validAllocations,
      }),
    ).rejects.toThrow('Payment method must be CASH or MANUAL_UPI.');

    await expect(
      reportPayment(client, {
        groupId: 'grp-1',
        recipientMemberId: 'mem-rec',
        amountPaise: 5000,
        paymentMethod: 'CASH',
        allocations: [],
      }),
    ).rejects.toThrow('At least one ride allocation is required.');

    await expect(
      reportPayment(client, {
        groupId: 'grp-1',
        recipientMemberId: 'mem-rec',
        amountPaise: 5000,
        paymentMethod: 'CASH',
        allocations: [
          {
            rideId: 'ride-1',
            debtorMemberId: 'mem-p',
            creditorMemberId: 'other-rec',
            amountPaise: 5000,
          },
        ],
      }),
    ).rejects.toThrow('Allocation creditor must match the payment recipient.');

    await expect(
      reportPayment(client, {
        groupId: 'grp-1',
        recipientMemberId: 'mem-recipient',
        amountPaise: 5000,
        paymentMethod: 'CASH',
        allocations: [
          {
            rideId: 'ride-1',
            debtorMemberId: 'mem-payer',
            creditorMemberId: 'mem-recipient',
            amountPaise: 4000,
          },
        ],
      }),
    ).rejects.toThrow('The sum of allocations must equal the total payment amount.');

    await expect(
      reportPayment(client, {
        groupId: 'grp-1',
        recipientMemberId: 'mem-recipient',
        amountPaise: 5000,
        paymentMethod: 'CASH',
        allocations: [
          {
            rideId: 'ride-1',
            debtorMemberId: 'mem-payer',
            creditorMemberId: 'mem-recipient',
            amountPaise: 2500,
          },
          {
            rideId: 'ride-1',
            debtorMemberId: 'mem-payer',
            creditorMemberId: 'mem-recipient',
            amountPaise: 2500,
          },
        ],
      }),
    ).rejects.toThrow('Duplicate ride allocations are not allowed.');
  });

  it('calls rpc_report_payment with mapped payload and returns PENDING result', async () => {
    let capturedMethod = '';
    let capturedArgs: unknown = null;

    const client = {
      rpc: vi.fn((method: string, args: unknown) => {
        capturedMethod = method;
        capturedArgs = args;
        return Promise.resolve({
          data: {
            settlement_id: 'set-1',
            group_id: 'grp-1',
            status: 'PENDING',
            amount_paise: 5000,
          },
          error: null,
        });
      }),
    } as unknown as Parameters<typeof reportPayment>[0];

    const result = await reportPayment(client, {
      groupId: 'grp-1',
      recipientMemberId: 'mem-recipient',
      amountPaise: 5000,
      paymentMethod: 'MANUAL_UPI',
      note: 'UPI ref 1234',
      idempotencyKey: 'test-key-1',
      allocations: validAllocations,
    });

    expect(capturedMethod).toBe('rpc_report_payment');
    expect(capturedArgs).toEqual({
      p_group_id: 'grp-1',
      p_recipient_member_id: 'mem-recipient',
      p_amount_paise: 5000,
      p_payment_method: 'MANUAL_UPI',
      p_allocations: [
        {
          ride_id: 'ride-1',
          debtor_member_id: 'mem-payer',
          creditor_member_id: 'mem-recipient',
          amount_paise: 5000,
        },
      ],
      p_note: 'UPI ref 1234',
      p_idempotency_key: 'test-key-1',
    });

    expect(result).toEqual({
      settlementId: 'set-1',
      groupId: 'grp-1',
      status: 'PENDING',
      amountPaise: 5000,
    });
  });

  it('maps backend errors accurately', async () => {
    const errorCases: [string, string][] = [
      ['NOT_GROUP_MEMBER', 'You are not an active member of this group.'],
      ['CANNOT_PAY_SELF', 'You cannot record a payment to yourself.'],
      ['REPORTER_MUST_BE_PAYER', 'You can only report payments where you are the payer.'],
      ['RECIPIENT_NOT_ACTIVE_MEMBER', 'The recipient is not an active member of this group.'],
      ['RIDE_NOT_FOUND', 'One or more referenced rides were not found in this group.'],
      ['RIDE_NOT_ACTIVE', 'Cannot report payment for a cancelled or inactive ride.'],
      ['RIDE_CREDITOR_MISMATCH', 'The referenced ride was paid by a different member.'],
      ['NO_DEBT_ON_RIDE', 'You have no outstanding share on the referenced ride.'],
      ['INSUFFICIENT_AVAILABLE_DEBT', 'Payment amount exceeds the available outstanding debt for this ride.'],
      ['IDEMPOTENCY_KEY_REUSED', 'Idempotency key reused with different parameters.'],
    ];

    for (const [code, expectedMessage] of errorCases) {
      const client = makeRpcStub({
        data: null,
        error: { message: `P0400: ${code}` },
      });
      await expect(
        reportPayment(client, {
          groupId: 'grp-1',
          recipientMemberId: 'mem-recipient',
          amountPaise: 5000,
          paymentMethod: 'CASH',
          allocations: validAllocations,
        }),
      ).rejects.toThrow(expectedMessage);
    }
  });
});

// ===========================================================================
// 19. confirmPayment
// ===========================================================================

describe('confirmPayment', () => {
  it('throws when settlementId is missing', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(confirmPayment(client, { settlementId: '  ' })).rejects.toThrow(
      'Settlement ID is required.',
    );
  });

  it('calls rpc_confirm_payment and returns CONFIRMED result', async () => {
    let capturedMethod = '';
    let capturedArgs: unknown = null;

    const client = {
      rpc: vi.fn((method: string, args: unknown) => {
        capturedMethod = method;
        capturedArgs = args;
        return Promise.resolve({
          data: {
            settlement_id: 'set-1',
            group_id: 'grp-1',
            status: 'CONFIRMED',
            amount_paise: 5000,
          },
          error: null,
        });
      }),
    } as unknown as Parameters<typeof confirmPayment>[0];

    const result = await confirmPayment(client, {
      settlementId: 'set-1',
      idempotencyKey: 'confirm-key-1',
    });

    expect(capturedMethod).toBe('rpc_confirm_payment');
    expect(capturedArgs).toEqual({
      p_settlement_id: 'set-1',
      p_idempotency_key: 'confirm-key-1',
    });

    expect(result).toEqual({
      settlementId: 'set-1',
      groupId: 'grp-1',
      status: 'CONFIRMED',
      amountPaise: 5000,
    });
  });

  it('maps backend errors accurately', async () => {
    const errorCases: [string, string][] = [
      ['SETTLEMENT_NOT_FOUND', 'Payment record not found.'],
      ['NOT_GROUP_MEMBER', 'You are not an active member of this group.'],
      ['SETTLEMENT_NOT_PENDING', 'This payment is no longer pending confirmation.'],
      ['CONFIRMER_MUST_BE_RECIPIENT', 'Only the recipient of the payment can confirm it.'],
      ['REFERENCED_RIDE_NOT_ACTIVE', 'Cannot confirm payment: one or more referenced rides were cancelled.'],
      ['SETTLEMENT_HAS_RELEASED_ALLOCATIONS', 'Cannot confirm payment: settlement debt allocations were invalidated.'],
    ];

    for (const [code, expectedMessage] of errorCases) {
      const client = makeRpcStub({
        data: null,
        error: { message: `P0409: ${code}` },
      });
      await expect(
        confirmPayment(client, { settlementId: 'set-1' }),
      ).rejects.toThrow(expectedMessage);
    }
  });
});

// ===========================================================================
// 20. rejectPayment
// ===========================================================================

describe('rejectPayment', () => {
  it('throws when settlementId is missing', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(rejectPayment(client, { settlementId: '  ' })).rejects.toThrow(
      'Settlement ID is required.',
    );
  });

  it('calls rpc_reject_payment and returns REJECTED result', async () => {
    let capturedMethod = '';
    let capturedArgs: unknown = null;

    const client = {
      rpc: vi.fn((method: string, args: unknown) => {
        capturedMethod = method;
        capturedArgs = args;
        return Promise.resolve({
          data: {
            settlement_id: 'set-1',
            group_id: 'grp-1',
            status: 'REJECTED',
            amount_paise: 5000,
          },
          error: null,
        });
      }),
    } as unknown as Parameters<typeof rejectPayment>[0];

    const result = await rejectPayment(client, {
      settlementId: 'set-1',
      note: 'Did not receive cash',
      idempotencyKey: 'reject-key-1',
    });

    expect(capturedMethod).toBe('rpc_reject_payment');
    expect(capturedArgs).toEqual({
      p_settlement_id: 'set-1',
      p_note: 'Did not receive cash',
      p_idempotency_key: 'reject-key-1',
    });

    expect(result).toEqual({
      settlementId: 'set-1',
      groupId: 'grp-1',
      status: 'REJECTED',
      amountPaise: 5000,
    });
  });

  it('maps backend errors accurately', async () => {
    const errorCases: [string, string][] = [
      ['SETTLEMENT_NOT_FOUND', 'Payment record not found.'],
      ['NOT_GROUP_MEMBER', 'You are not an active member of this group.'],
      ['SETTLEMENT_NOT_PENDING', 'This payment is no longer pending confirmation.'],
      ['REJECTER_MUST_BE_RECIPIENT', 'Only the recipient of the payment can reject it.'],
    ];

    for (const [code, expectedMessage] of errorCases) {
      const client = makeRpcStub({
        data: null,
        error: { message: `P0403: ${code}` },
      });
      await expect(
        rejectPayment(client, { settlementId: 'set-1' }),
      ).rejects.toThrow(expectedMessage);
    }
  });
});

// ===========================================================================
// 21. Stage 2 — Refund Hydration & Reconciliation
// ===========================================================================

describe('fetchGroupFinancials — Stage 2 refund hydration & reconciliation', () => {
  function makeRefundHydrationClient({
    refunds = [],
    refundAllocations = [],
    notifications = [],
    refundsError = null,
    refundAllocationsError = null,
  }: {
    refunds?: Record<string, unknown>[];
    refundAllocations?: Record<string, unknown>[];
    notifications?: Record<string, unknown>[];
    refundsError?: { message: string } | null;
    refundAllocationsError?: { message: string } | null;
  }) {
    const emptyOrder = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: [], error: null }),
    };
    const emptyEq = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockResolvedValue({ data: [], error: null }),
    };
    const refundsQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: refunds, error: refundsError }),
    };
    const refundAllocationsQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockResolvedValue({ data: refundAllocations, error: refundAllocationsError }),
    };
    const notificationsQuery = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({ data: notifications, error: null }),
    };

    const from = vi.fn((table: string) => {
      if (table === 'rides' || table === 'ledger_entries' || table === 'settlements') {
        return emptyOrder;
      }
      if (table === 'ride_shares' || table === 'settlement_allocations') {
        return emptyEq;
      }
      if (table === 'refunds') return refundsQuery;
      if (table === 'refund_allocations') return refundAllocationsQuery;
      if (table === 'notifications') return notificationsQuery;
      throw new Error(`Unexpected table: ${table}`);
    });

    return { from } as unknown as Parameters<typeof fetchGroupFinancials>[0];
  }

  it('hydrates PENDING, CONFIRMED, and REJECTED refunds with proper reserved vs confirmed allocations', async () => {
    const client = makeRefundHydrationClient({
      refunds: [
        {
          id: 'ref-pending',
          group_id: 'grp-1',
          original_settlement_id: 'set-1',
          refunding_member_id: 'mem-pushpa',
          refunding_name_snapshot: 'Pushpa',
          receiving_member_id: 'mem-shubhu',
          receiving_name_snapshot: 'Shubhu',
          amount_paise: 30000,
          status: 'PENDING',
          note: 'Partial UPI',
          reported_by_member_id: 'mem-pushpa',
          created_at: '2026-12-04T10:00:00Z',
          resolved_at: null,
          confirmation_idempotency_key: 'rk-1',
        },
        {
          id: 'ref-confirmed',
          group_id: 'grp-1',
          original_settlement_id: 'set-1',
          refunding_member_id: 'mem-pushpa',
          refunding_name_snapshot: 'Pushpa',
          receiving_member_id: 'mem-shubhu',
          receiving_name_snapshot: 'Shubhu',
          amount_paise: 30000,
          status: 'CONFIRMED',
          note: null,
          reported_by_member_id: 'mem-pushpa',
          created_at: '2026-12-04T09:00:00Z',
          resolved_at: '2026-12-04T09:05:00Z',
          confirmation_idempotency_key: 'rk-2',
        },
        {
          id: 'ref-rejected',
          group_id: 'grp-1',
          original_settlement_id: 'set-1',
          refunding_member_id: 'mem-pushpa',
          refunding_name_snapshot: 'Pushpa',
          receiving_member_id: 'mem-shubhu',
          receiving_name_snapshot: 'Shubhu',
          amount_paise: 10000,
          status: 'REJECTED',
          note: 'Not received',
          reported_by_member_id: 'mem-pushpa',
          created_at: '2026-12-04T08:00:00Z',
          resolved_at: '2026-12-04T08:05:00Z',
          confirmation_idempotency_key: 'rk-3',
        },
      ],
      refundAllocations: [
        {
          id: 'ra-1',
          refund_id: 'ref-pending',
          group_id: 'grp-1',
          ride_id: 'ride-1',
          debtor_member_id: 'mem-shubhu',
          creditor_member_id: 'mem-pushpa',
          amount_paise: 30000,
          status: 'RESERVED',
        },
        {
          id: 'ra-2',
          refund_id: 'ref-confirmed',
          group_id: 'grp-1',
          ride_id: 'ride-1',
          debtor_member_id: 'mem-shubhu',
          creditor_member_id: 'mem-pushpa',
          amount_paise: 30000,
          status: 'CONFIRMED',
        },
        {
          id: 'ra-3',
          refund_id: 'ref-rejected',
          group_id: 'grp-1',
          ride_id: 'ride-1',
          debtor_member_id: 'mem-shubhu',
          creditor_member_id: 'mem-pushpa',
          amount_paise: 10000,
          status: 'RELEASED',
        },
      ],
    });

    const result = await fetchGroupFinancials(client, 'grp-1');
    expect(result.refunds).toHaveLength(3);

    const pending = result.refunds!.find((r) => r.id === 'ref-pending')!;
    expect(pending.allocations).toEqual([]);
    expect(pending.reservedAllocations).toHaveLength(1);
    expect(pending.reservedAllocations[0].amountPaise).toBe(30000);
    expect(pending.originalSettlementId).toBe('set-1');
    expect(pending.note).toBe('Partial UPI');

    const confirmed = result.refunds!.find((r) => r.id === 'ref-confirmed')!;
    expect(confirmed.allocations).toHaveLength(1);
    expect(confirmed.reservedAllocations).toEqual([]);
    expect(confirmed.resolvedAtIso).toBe('2026-12-04T09:05:00Z');

    const rejected = result.refunds!.find((r) => r.id === 'ref-rejected')!;
    expect(rejected.allocations).toEqual([]);
    expect(rejected.reservedAllocations).toEqual([]);
  });

  it('includes REFUND_* notifications and reconciles status against linked refund record', async () => {
    const client = makeRefundHydrationClient({
      refunds: [
        {
          id: 'ref-1',
          group_id: 'grp-1',
          original_settlement_id: 'set-1',
          refunding_member_id: 'mem-pushpa',
          refunding_name_snapshot: 'Pushpa',
          receiving_member_id: 'mem-shubhu',
          receiving_name_snapshot: 'Shubhu',
          amount_paise: 60000,
          status: 'CONFIRMED',
          note: null,
          reported_by_member_id: 'mem-pushpa',
          created_at: '2026-12-04T10:00:00Z',
          resolved_at: '2026-12-04T10:15:00Z',
          confirmation_idempotency_key: 'rk-1',
        },
      ],
      notifications: [
        {
          id: 'notif-ref-req',
          settlement_id: null,
          refund_id: 'ref-1',
          notification_type: 'REFUND_CONFIRMATION_REQUESTED',
          group_id: 'grp-1',
          initiator_member_id: 'mem-pushpa',
          initiator_name_snapshot: 'Pushpa',
          notification_recipient_member_id: 'mem-shubhu',
          counterparty_name_snapshot: 'Shubhu',
          amount_paise: 60000,
          payment_method: null,
          note: 'Returned via UPI',
          status: 'PENDING_CONFIRMATION',
          created_at: '2026-12-04T10:00:00Z',
          resolved_at: null,
        },
        {
          id: 'notif-ref-conf',
          settlement_id: null,
          refund_id: 'ref-1',
          notification_type: 'REFUND_CONFIRMED',
          group_id: 'grp-1',
          initiator_member_id: 'mem-pushpa',
          initiator_name_snapshot: 'Pushpa',
          notification_recipient_member_id: 'mem-shubhu',
          counterparty_name_snapshot: 'Shubhu',
          amount_paise: 60000,
          payment_method: null,
          note: null,
          status: 'CONFIRMED',
          created_at: '2026-12-04T10:15:00Z',
          resolved_at: '2026-12-04T10:15:00Z',
        },
      ],
    });

    const result = await fetchGroupFinancials(client, 'grp-1');
    expect(result.notifications).toHaveLength(2);

    expect(result.notifications[0]).toMatchObject({
      id: 'notif-ref-req',
      kind: 'REFUND',
      refundId: 'ref-1',
      notificationType: 'REFUND_CONFIRMATION_REQUESTED',
      payerMemberId: 'mem-pushpa',
      payerNameSnapshot: 'Pushpa',
      recipientMemberId: 'mem-shubhu',
      recipientNameSnapshot: 'Shubhu',
      amountPaise: 60000,
      status: 'CONFIRMED',
      resolvedAtIso: '2026-12-04T10:15:00Z',
    });

    // REFUND_CONFIRMED notification goes to Pushpa with Pushpa as payer (refunder) & Shubhu as receiver
    expect(result.notifications[1]).toMatchObject({
      id: 'notif-ref-conf',
      kind: 'REFUND',
      refundId: 'ref-1',
      notificationType: 'REFUND_CONFIRMED',
      payerMemberId: 'mem-pushpa',
      payerNameSnapshot: 'Pushpa',
      recipientMemberId: 'mem-shubhu',
      recipientNameSnapshot: 'Shubhu',
      status: 'CONFIRMED',
    });
  });

  it('propagates refunds and refund_allocations read errors', async () => {
    const client1 = makeRefundHydrationClient({
      refundsError: { message: 'Refunds read failed' },
    });
    await expect(fetchGroupFinancials(client1, 'grp-1')).rejects.toThrow(
      'Failed to fetch group refunds: Refunds read failed',
    );

    const client2 = makeRefundHydrationClient({
      refundAllocationsError: { message: 'Refund allocations read failed' },
    });
    await expect(fetchGroupFinancials(client2, 'grp-1')).rejects.toThrow(
      'Failed to fetch refund allocations: Refund allocations read failed',
    );
  });
});

// ===========================================================================
// 22. reportRefund / confirmRefund / rejectRefund
// ===========================================================================

describe('reportRefund', () => {
  const validAllocations = [
    {
      rideId: 'ride-1',
      debtorMemberId: 'mem-shubhu',
      creditorMemberId: 'mem-pushpa',
      amountPaise: 60000,
    },
  ];

  it('validates inputs before calling RPC', async () => {
    const client = makeRpcStub({ data: null, error: null });
    await expect(
      reportRefund(client, {
        originalSettlementId: '  ',
        amountPaise: 60000,
        allocations: validAllocations,
      }),
    ).rejects.toThrow('Original settlement ID is required.');

    await expect(
      reportRefund(client, {
        originalSettlementId: 'set-1',
        amountPaise: 0,
        allocations: validAllocations,
      }),
    ).rejects.toThrow('Refund amount must be a positive integer in paise up to ₹10,00,00,000.');

    await expect(
      reportRefund(client, {
        originalSettlementId: 'set-1',
        amountPaise: 50000,
        allocations: validAllocations,
      }),
    ).rejects.toThrow('The sum of allocations must equal the total refund amount.');
  });

  it('calls rpc_report_refund with exact parameters and maps result', async () => {
    let capturedMethod = '';
    let capturedArgs: unknown = null;
    const client = {
      rpc: vi.fn((method: string, args: unknown) => {
        capturedMethod = method;
        capturedArgs = args;
        return Promise.resolve({
          data: {
            refund_id: 'ref-new',
            original_settlement_id: 'set-1',
            group_id: 'grp-1',
            status: 'PENDING',
            amount_paise: 60000,
          },
          error: null,
        });
      }),
    } as unknown as Parameters<typeof reportRefund>[0];

    const res = await reportRefund(client, {
      originalSettlementId: 'set-1',
      amountPaise: 60000,
      allocations: validAllocations,
      note: 'Refunded via UPI',
      idempotencyKey: 'ref-key-1',
    });

    expect(capturedMethod).toBe('rpc_report_refund');
    expect(capturedArgs).toEqual({
      p_original_settlement_id: 'set-1',
      p_amount_paise: 60000,
      p_allocations: [
        {
          ride_id: 'ride-1',
          debtor_member_id: 'mem-shubhu',
          creditor_member_id: 'mem-pushpa',
          amount_paise: 60000,
        },
      ],
      p_note: 'Refunded via UPI',
      p_idempotency_key: 'ref-key-1',
    });

    expect(res).toEqual({
      refundId: 'ref-new',
      originalSettlementId: 'set-1',
      groupId: 'grp-1',
      status: 'PENDING',
      amountPaise: 60000,
    });
  });

  it('maps backend refund report errors accurately', async () => {
    const errorCases: [string, string][] = [
      ['ORIGINAL_SETTLEMENT_NOT_FOUND', 'Original settlement record was not found.'],
      ['ORIGINAL_SETTLEMENT_NOT_CONFIRMED', 'Refunds can only be reported against confirmed payments.'],
      ['REFUNDER_MUST_BE_ORIGINAL_RECIPIENT', 'Only the member who received the original payment can report a refund.'],
      ['RIDE_NOT_CANCELLED', 'Refunds can only be reported for cancelled rides.'],
      ['INSUFFICIENT_REFUND_CAPACITY', 'Refund amount exceeds the remaining refundable amount for this ride.'],
      ['IDEMPOTENCY_KEY_REUSED', 'Idempotency key reused with different parameters.'],
    ];

    for (const [code, expectedMessage] of errorCases) {
      const client = makeRpcStub({ data: null, error: { message: `P0400: ${code}` } });
      await expect(
        reportRefund(client, {
          originalSettlementId: 'set-1',
          amountPaise: 60000,
          allocations: validAllocations,
        }),
      ).rejects.toThrow(expectedMessage);
    }
  });
});

describe('confirmRefund', () => {
  it('calls rpc_confirm_refund and maps CONFIRMED result', async () => {
    const client = makeRpcStub({
      data: {
        refund_id: 'ref-1',
        group_id: 'grp-1',
        status: 'CONFIRMED',
        amount_paise: 60000,
      },
      error: null,
    });

    const res = await confirmRefund(client, {
      refundId: 'ref-1',
      idempotencyKey: 'confirm-ref-1',
    });

    expect(res).toEqual({
      refundId: 'ref-1',
      groupId: 'grp-1',
      status: 'CONFIRMED',
      amountPaise: 60000,
    });
  });

  it('maps confirmRefund backend errors accurately', async () => {
    const errorCases: [string, string][] = [
      ['REFUND_NOT_FOUND', 'Refund record not found.'],
      ['REFUND_NOT_PENDING', 'This refund is no longer pending confirmation.'],
      ['CONFIRMER_MUST_BE_REFUND_RECEIVER', 'Only the member receiving the refund can confirm it.'],
      ['INSUFFICIENT_REFUND_CAPACITY', 'Cannot confirm refund: refund exceeds remaining refundable capacity.'],
    ];

    for (const [code, expectedMessage] of errorCases) {
      const client = makeRpcStub({ data: null, error: { message: `P0403: ${code}` } });
      await expect(confirmRefund(client, { refundId: 'ref-1' })).rejects.toThrow(
        expectedMessage,
      );
    }
  });
});

describe('rejectRefund', () => {
  it('calls rpc_reject_payment / rpc_reject_refund and maps REJECTED result', async () => {
    let capturedMethod = '';
    const client = {
      rpc: vi.fn((method: string) => {
        capturedMethod = method;
        return Promise.resolve({
          data: {
            refund_id: 'ref-1',
            group_id: 'grp-1',
            status: 'REJECTED',
            amount_paise: 60000,
          },
          error: null,
        });
      }),
    } as unknown as Parameters<typeof rejectRefund>[0];

    const res = await rejectRefund(client, {
      refundId: 'ref-1',
      note: 'Not received yet',
      idempotencyKey: 'rej-ref-1',
    });

    expect(capturedMethod).toBe('rpc_reject_refund');
    expect(res).toEqual({
      refundId: 'ref-1',
      groupId: 'grp-1',
      status: 'REJECTED',
      amountPaise: 60000,
    });
  });

  it('maps rejectRefund backend errors accurately', async () => {
    const errorCases: [string, string][] = [
      ['REFUND_NOT_FOUND', 'Refund record not found.'],
      ['REFUND_NOT_PENDING', 'This refund is no longer pending confirmation.'],
      ['REJECTER_MUST_BE_REFUND_RECEIVER', 'Only the member receiving the refund can reject it.'],
    ];

    for (const [code, expectedMessage] of errorCases) {
      const client = makeRpcStub({ data: null, error: { message: `P0403: ${code}` } });
      await expect(rejectRefund(client, { refundId: 'ref-1' })).rejects.toThrow(
        expectedMessage,
      );
    }
  });
});

