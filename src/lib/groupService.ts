/**
 * BHARDE Phase 5.5.2 — Group Service
 *
 * READ-ONLY Supabase queries for the authenticated user's groups and their
 * active members.  All writes happen through existing Phase 5.3 RPCs —
 * nothing here touches DML or bypasses RLS.
 *
 * Data-flow:
 *   Supabase (groups + group_members rows)
 *     → mapDbGroupToSummary / mapDbMemberToGroupMember
 *       → GroupSummary / GroupMember  (frontend types in data/mockData)
 *
 * isCurrentUser is derived by comparing each member's database user_id
 * with the caller-supplied currentUserId (from AuthContext user.id).
 *
 * Financial columns (direction, amountInr) cannot be derived here because
 * the ledger lives in the reducer.  They are stubbed to neutral defaults
 * ('settled', 0) so that every downstream consumer receives a valid object.
 * The reducer recomputes real values from FinancialState whenever needed.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../types/database.types';
import type { GroupMember, GroupSummary } from '../data/mockData';
import { supabase } from './supabase';
import type {
  LedgerRide,
  LedgerRideShare,
  LedgerEntry,
  LedgerEntryType,
  SettlementRecord,
  SettlementAllocation,
  RefundRecord,
  RefundAllocation,
  PaymentMethod,
  PaymentNotification,
} from '../types/finance';

// ---- raw DB row types (narrowed from generated types) -------------------

type DbGroupRow = Database['public']['Tables']['groups']['Row'];
type DbMemberRow = Database['public']['Tables']['group_members']['Row'];

// ---- public result type -------------------------------------------------

export interface GroupsWithMembers {
  readonly groups: ReadonlyArray<GroupSummary>;
  readonly members: ReadonlyArray<GroupMember>;
}

export interface CreateGroupInput {
  readonly name: string;
  readonly description?: string | null;
  readonly idempotencyKey?: string;
}

export interface CreateGroupResult {
  readonly groupId: string;
  readonly memberId: string;
  readonly role: string;
  readonly status: string;
}

export type GroupReadFailureKind =
  | 'network'
  | 'authentication'
  | 'rls'
  | 'database'
  | 'unknown';

/**
 * A failed groups or group_members read, classified without hiding the
 * upstream message. `TypeError: Failed to fetch` is a browser network failure
 * (often a gateway response with no CORS headers). It is not an auth, RLS,
 * or database error by itself.
 */
export class GroupReadError extends Error {
  readonly request: 'groups' | 'group_members';
  readonly kind: GroupReadFailureKind;
  readonly supabaseCode: string;

  constructor(
    request: 'groups' | 'group_members',
    kind: GroupReadFailureKind,
    message: string,
    supabaseCode = '',
  ) {
    super(message);
    this.name = 'GroupReadError';
    this.request = request;
    this.kind = kind;
    this.supabaseCode = supabaseCode;
  }
}

export function classifyGroupReadFailure(error: {
  message?: string;
  code?: string | null;
}): GroupReadFailureKind {
  const message = error.message ?? '';
  const code = (error.code ?? '').trim();

  if (
    /failed to fetch|networkerror|network request failed|load failed|uri too long|request-uri too large/i.test(
      message,
    )
  ) {
    return 'network';
  }
  if (
    code === 'PGRST301' ||
    code === 'PGRST302' ||
    /jwt|not authenticated|invalid claim|invalid token|session expired/i.test(message)
  ) {
    return 'authentication';
  }
  if (
    code === '42501' ||
    /row-level security|permission denied|\brls\b/i.test(message)
  ) {
    return 'rls';
  }
  if (
    /^[0-9A-Z]{5}$/.test(code) ||
    code.startsWith('PGRST') ||
    /does not exist|syntax error|invalid input syntax/i.test(message)
  ) {
    return 'database';
  }
  return 'unknown';
}

/**
 * Group RPC succeeded, including the creator membership insert, but the
 * follow-up member read did not confirm it. Callers must retry the read only.
 */
export class GroupMembersUnavailableError extends Error {
  readonly created: CreateGroupResult;
  readonly failureKind: GroupReadFailureKind | 'inconsistent';

  constructor(created: CreateGroupResult, cause: unknown) {
    const detail =
      cause instanceof Error ? cause.message : 'Failed to load group members.';
    super(detail);
    this.name = 'GroupMembersUnavailableError';
    this.created = created;
    this.failureKind = cause instanceof GroupReadError ? cause.kind : 'inconsistent';
  }
}

export interface JoinGroupInput {
  readonly inviteCode: string;
  readonly displayNameOverride?: string | null;
  readonly idempotencyKey?: string;
}

export interface JoinGroupResult {
  readonly groupId: string;
  readonly memberId: string;
  readonly role: string;
  readonly status: string;
}

// ---- invite types -------------------------------------------------------

export type InviteStatus = 'ACTIVE' | 'REVOKED' | 'EXPIRED' | 'EXHAUSTED';

export interface GroupInviteSummary {
  readonly id: string;
  readonly groupId: string;
  readonly createdByMemberId: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly maxUses: number | null;
  readonly useCount: number;
  readonly createdAt: string;
  readonly status: InviteStatus;
}

export interface CreateInviteInput {
  readonly groupId: string;
  readonly idempotencyKey?: string;
  readonly expiresInHours?: number | null;
  readonly maxUses?: number | null;
}

export interface CreateInviteResult {
  readonly inviteId: string;
  readonly groupId: string;
  readonly expiresAt: string | null;
  readonly maxUses: number | null;
  readonly status: 'CREATED' | 'ALREADY_CREATED';
  /** Plaintext code — only present on first creation, never on replay */
  readonly inviteCode?: string;
}

export interface RevokeInviteInput {
  readonly groupId: string;
  readonly inviteId: string;
  readonly idempotencyKey: string;
}

export interface RevokeInviteResult {
  readonly inviteId: string;
  readonly groupId: string;
  readonly status: 'REVOKED' | 'ALREADY_REVOKED';
}

// ---- membership types ----------------------------------------------------

export interface LeaveGroupInput {
  readonly groupId: string;
  readonly idempotencyKey?: string;
}

export interface LeaveGroupResult {
  readonly groupId: string;
  readonly memberId: string;
  readonly status: 'LEFT';
}

export interface RemoveMemberInput {
  readonly groupId: string;
  readonly targetMemberId: string;
  readonly idempotencyKey?: string;
}

export interface RemoveMemberResult {
  readonly groupId: string;
  readonly memberId: string;
  readonly status: 'REMOVED';
}

export interface ChangeMemberRoleInput {
  readonly groupId: string;
  readonly targetMemberId: string;
  readonly newRole: 'ADMIN' | 'MEMBER';
  readonly idempotencyKey?: string;
}

export interface ChangeMemberRoleResult {
  readonly groupId: string;
  readonly memberId: string;
  readonly role: 'ADMIN' | 'MEMBER';
  readonly status: 'ROLE_UPDATED';
}

// ---- ride & financial types -----------------------------------------------

export interface CreateRideShareInput {
  readonly memberId: string;
  readonly amountPaise: number;
}

export interface CreateRideInput {
  readonly groupId: string;
  readonly paidByMemberId: string;
  readonly description: string;
  readonly rideAt?: string;
  readonly totalPaise: number;
  readonly splitType: 'equal' | 'custom';
  readonly shares: ReadonlyArray<CreateRideShareInput>;
  readonly idempotencyKey?: string;
}

export interface CreateRideResult {
  readonly rideId: string;
  readonly groupId: string;
  readonly status: 'ACTIVE';
  readonly totalPaise: number;
}

export interface CancelRideInput {
  readonly rideId: string;
  readonly idempotencyKey?: string;
}

export interface CancelRideResult {
  readonly rideId: string;
  readonly groupId: string;
  readonly status: 'CANCELLED';
  readonly rejectedPendingSettlements: number;
}

export interface GroupFinancials {
  readonly groupId: string;
  readonly rides: ReadonlyArray<LedgerRide>;
  readonly entries: ReadonlyArray<LedgerEntry>;
  readonly settlements?: ReadonlyArray<SettlementRecord>;
  readonly refunds?: ReadonlyArray<RefundRecord>;
  readonly notifications?: ReadonlyArray<PaymentNotification>;
}

// ---- payment & settlement types -----------------------------------------

export interface ReportPaymentAllocationInput {
  readonly rideId: string;
  readonly debtorMemberId: string;
  readonly creditorMemberId: string;
  readonly amountPaise: number;
}

export interface ReportPaymentInput {
  readonly groupId: string;
  readonly recipientMemberId: string;
  readonly amountPaise: number;
  readonly paymentMethod: PaymentMethod;
  readonly allocations: ReadonlyArray<ReportPaymentAllocationInput>;
  readonly note?: string | null;
  readonly idempotencyKey?: string;
}

export interface ReportPaymentResult {
  readonly settlementId: string;
  readonly groupId: string;
  readonly status: 'PENDING';
  readonly amountPaise: number;
}

export interface ConfirmPaymentInput {
  readonly settlementId: string;
  readonly idempotencyKey?: string;
}

export interface ConfirmPaymentResult {
  readonly settlementId: string;
  readonly groupId: string;
  readonly status: 'CONFIRMED';
  readonly amountPaise: number;
}

export interface RejectPaymentInput {
  readonly settlementId: string;
  readonly note?: string | null;
  readonly idempotencyKey?: string;
}

export interface RejectPaymentResult {
  readonly settlementId: string;
  readonly groupId: string;
  readonly status: 'REJECTED';
  readonly amountPaise: number;
}

// ---- refund types --------------------------------------------------------

export interface ReportRefundAllocationInput {
  readonly rideId: string;
  readonly debtorMemberId: string;
  readonly creditorMemberId: string;
  readonly amountPaise: number;
}

export interface ReportRefundInput {
  readonly originalSettlementId: string;
  readonly amountPaise: number;
  readonly allocations: ReadonlyArray<ReportRefundAllocationInput>;
  readonly note?: string | null;
  readonly idempotencyKey?: string;
}

export interface ReportRefundResult {
  readonly refundId: string;
  readonly originalSettlementId: string;
  readonly groupId: string;
  readonly status: 'PENDING';
  readonly amountPaise: number;
}

export interface ConfirmRefundInput {
  readonly refundId: string;
  readonly idempotencyKey?: string;
}

export interface ConfirmRefundResult {
  readonly refundId: string;
  readonly groupId: string;
  readonly status: 'CONFIRMED';
  readonly amountPaise: number;
}

export interface RejectRefundInput {
  readonly refundId: string;
  readonly note?: string | null;
  readonly idempotencyKey?: string;
}

export interface RejectRefundResult {
  readonly refundId: string;
  readonly groupId: string;
  readonly status: 'REJECTED';
  readonly amountPaise: number;
}

/**
 * Generates a stable UUID v4 for idempotency tracking.
 */
export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ---- mapping helpers ----------------------------------------------------

/**
 * Map a database `groups` row to the frontend `GroupSummary` type.
 *
 * Financial fields (direction, amountInr, lastRideLabel) are not known at
 * fetch time; they are set to neutral defaults.  The reducer re-derives them
 * from FinancialState.
 */
export function mapDbGroupToSummary(row: DbGroupRow): GroupSummary {
  return {
    id: row.id,
    name: row.name,
    memberCount: 0, // updated after members are fetched
    direction: 'receive',
    amountInr: 0,
    lastRideLabel: '',
    description: row.description ?? undefined,
  };
}

/**
 * Map a database `group_members` row to the frontend `GroupMember` type.
 *
 * The effective display name follows the same COALESCE logic used by the
 * database helper `private.resolve_member_display_name`:
 *   display_name_override (if non-empty) takes precedence over display_name.
 *
 * isCurrentUser is true when the member's user_id matches currentUserId.
 *
 * Financial columns are stubbed; the reducer updates them when projections run.
 */
export function mapDbMemberToGroupMember(
  row: DbMemberRow,
  currentUserId: string | null,
): GroupMember {
  const override = row.display_name_override?.trim();
  const effectiveName =
    override && override.length > 0 ? override : row.display_name;

  return {
    id: row.id,
    userId: row.user_id,
    groupId: row.group_id,
    name: effectiveName,
    role: row.role,
    isCurrentUser: currentUserId !== null && row.user_id === currentUserId,
    direction: 'settled',
    amountInr: 0,
  };
}

// ---- service function ----------------------------------------------------

/**
 * Fetch the signed-in user's groups and their active members in two queries.
 *
 * Both queries rely on existing RLS policies:
 *   - `groups_select_active_member` → user sees only groups they are active in
 *   - `group_members_select_same_group` → user sees co-members of those groups
 *
 * Active membership filter: left_at IS NULL  (matches the RLS helper).
 *
 * Returns `GroupsWithMembers` on success or throws with a user-readable message.
 */
export async function fetchGroupsWithMembers(
  client: SupabaseClient<Database>,
  currentUserId: string | null,
): Promise<GroupsWithMembers> {
  // --- 1. Fetch groups the user belongs to (RLS enforces membership) --------
  const { data: groupRows, error: groupsError } = await client
    .from('groups')
    .select('id, name, description, created_at, created_by, updated_at')
    .order('created_at', { ascending: true });

  if (groupsError) {
    throwGroupReadError('groups', groupsError);
  }

  if (!groupRows || groupRows.length === 0) {
    return { groups: [], members: [] };
  }

  const groupIds = groupRows.map((g) => g.id);
  const groupIdSet = new Set(groupIds);

  // Member visibility is already enforced by group_members_select_same_group.
  // Do not add .in('group_id', groupIds): that puts every id in the GET URL.
  // Against this local gateway, a member list of 212 groups returned HTTP 414
  // URI Too Long while the groups query succeeded. The browser hides that
  // response (no CORS headers) and reports TypeError: Failed to fetch.
  const { data: memberRows, error: membersError } = await client
    .from('group_members')
    .select(
      'id, group_id, user_id, display_name, display_name_override, role, joined_at, left_at',
    )
    .is('left_at', null)
    .order('joined_at', { ascending: true });

  if (membersError) {
    throwGroupReadError('group_members', membersError);
  }

  const members: GroupMember[] = (memberRows ?? [])
    .filter((row) => groupIdSet.has(row.group_id))
    .map((row) => mapDbMemberToGroupMember(row, currentUserId));

  // Enrich groups with the real member count now that members are known.
  const memberCountByGroup = new Map<string, number>();
  for (const m of members) {
    memberCountByGroup.set(m.groupId, (memberCountByGroup.get(m.groupId) ?? 0) + 1);
  }

  const groups: GroupSummary[] = groupRows.map((row) => ({
    ...mapDbGroupToSummary(row),
    memberCount: memberCountByGroup.get(row.id) ?? 0,
  }));

  return { groups, members };
}

function throwGroupReadError(
  request: 'groups' | 'group_members',
  error: { message: string; code?: string | null },
): never {
  const kind = classifyGroupReadFailure(error);
  const label = request === 'groups' ? 'your groups' : 'group members';
  throw new GroupReadError(
    request,
    kind,
    `Failed to load ${label}: ${error.message}`,
    error.code ?? '',
  );
}

/**
 * Create a new group using the secure rpc_create_group database function.
 *
 * The RPC:
 * - Requires authenticated user identity (auth.uid()).
 * - Enforces name length (2 to 80 chars) and description length (<= 280 chars).
 * - Records an idempotency claim using the provided (or generated) key.
 * - Inserts the group and automatically inserts the creator as an active ADMIN member.
 * - Replays the cached result if called with the same key and payload.
 */
export async function createGroup(
  client: SupabaseClient<Database>,
  input: CreateGroupInput,
): Promise<CreateGroupResult> {
  const cleanName = input.name.trim();
  if (cleanName.length < 2 || cleanName.length > 80) {
    throw new Error('Group name must be between 2 and 80 characters.');
  }

  const cleanDesc = input.description?.trim() || null;
  if (cleanDesc && cleanDesc.length > 280) {
    throw new Error('Group description must be 280 characters or less.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_create_group', {
    p_name: cleanName,
    p_description: cleanDesc ?? undefined,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('INVALID_GROUP_NAME')) {
      throw new Error('Group name must be between 2 and 80 characters.');
    }
    if (error.message.includes('INVALID_GROUP_DESCRIPTION')) {
      throw new Error('Group description must be 280 characters or less.');
    }
    if (error.message.includes('PROFILE_NOT_FOUND')) {
      throw new Error('User profile not found. Please complete profile onboarding.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to create group.');
  }

  if (!data) {
    throw new Error('Failed to create group: no data returned from server.');
  }

  const payload = data as {
    group_id: string;
    member_id: string;
    role: string;
    status: string;
  };

  return {
    groupId: payload.group_id,
    memberId: payload.member_id,
    role: payload.role,
    status: payload.status,
  };
}

/**
 * Join an existing group using a valid invite code via rpc_join_group_with_invite.
 *
 * The RPC:
 * - Requires authenticated user identity (auth.uid()).
 * - Validates invite code SHA-256 hash against public.group_invites.
 * - Enforces invite status (active, not expired, not revoked, use_count < max_uses).
 * - Enforces that caller is not already an active member of the target group.
 * - Records an idempotency claim using the provided (or generated) key.
 * - Inserts the user as an active MEMBER in public.group_members.
 * - Increments invite use_count atomically under lock.
 * - Replays the cached result if called with the same key and payload.
 */
export async function joinGroup(
  client: SupabaseClient<Database>,
  input: JoinGroupInput,
): Promise<JoinGroupResult> {
  const cleanCode = input.inviteCode.trim();
  if (cleanCode.length === 0) {
    throw new Error('Enter a valid invite code.');
  }

  const cleanOverride = input.displayNameOverride?.trim() || null;
  if (cleanOverride && cleanOverride.length > 80) {
    throw new Error('Display name override must be 80 characters or less.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_join_group_with_invite', {
    p_invite_code: cleanCode,
    p_display_name_override: cleanOverride ?? undefined,
    p_idempotency_key: key,
  });

  if (error) {
    if (
      error.message.includes('INVITE_CODE_REQUIRED') ||
      error.message.includes('INVALID_INVITE_CODE')
    ) {
      throw new Error('Invalid invite code. Check the code and try again.');
    }
    if (error.message.includes('INVITE_EXPIRED')) {
      throw new Error('This invite code has expired.');
    }
    if (error.message.includes('INVITE_REVOKED')) {
      throw new Error('This invite code has been revoked by a group admin.');
    }
    if (error.message.includes('INVITE_MAX_USES_REACHED')) {
      throw new Error('This invite code has reached its maximum number of uses.');
    }
    if (error.message.includes('ALREADY_ACTIVE_GROUP_MEMBER')) {
      throw new Error('You are already an active member of this group.');
    }
    if (error.message.includes('PROFILE_NOT_FOUND')) {
      throw new Error('User profile not found. Please complete profile onboarding.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    if (error.message.includes('INVALID_DISPLAY_NAME_OVERRIDE')) {
      throw new Error('Display name override must be 80 characters or less.');
    }
    throw new Error(error.message || 'Failed to join group.');
  }

  if (!data) {
    throw new Error('Failed to join group: no data returned from server.');
  }

  const payload = data as {
    group_id: string;
    member_id: string;
    role: string;
    status: string;
  };

  return {
    groupId: payload.group_id,
    memberId: payload.member_id,
    role: payload.role,
    status: payload.status,
  };
}

/**
 * Derive the invite status deterministically based on timestamps and usage.
 * Priority: REVOKED -> EXPIRED -> EXHAUSTED -> ACTIVE.
 */
export function deriveInviteStatus(
  invite: {
    revokedAt: string | null;
    expiresAt: string | null;
    maxUses: number | null;
    useCount: number;
  },
  now: Date = new Date(),
): InviteStatus {
  if (invite.revokedAt !== null) return 'REVOKED';
  if (invite.expiresAt !== null && new Date(invite.expiresAt) <= now) return 'EXPIRED';
  if (invite.maxUses !== null && invite.useCount >= invite.maxUses) return 'EXHAUSTED';
  return 'ACTIVE';
}

/**
 * Fetch invitations for a given group.
 * Strictly avoids selecting `invite_code_hash`.
 */
export async function fetchGroupInvites(
  client: SupabaseClient<Database>,
  groupId: string,
): Promise<ReadonlyArray<GroupInviteSummary>> {
  const { data, error } = await client
    .from('group_invites')
    .select(
      'id, group_id, created_by_member_id, expires_at, revoked_at, max_uses, use_count, created_at',
    )
    .eq('group_id', groupId)
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(error.message || 'Failed to load invitations.');
  }
  if (!data || data.length === 0) return [];

  const now = new Date();
  return data.map((row) => ({
    id: row.id,
    groupId: row.group_id,
    createdByMemberId: row.created_by_member_id,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    maxUses: row.max_uses,
    useCount: row.use_count,
    createdAt: row.created_at,
    status: deriveInviteStatus(
      {
        revokedAt: row.revoked_at,
        expiresAt: row.expires_at,
        maxUses: row.max_uses,
        useCount: row.use_count,
      },
      now,
    ),
  }));
}

/**
 * Create a new group invite via rpc_create_group_invite.
 */
export async function createGroupInvite(
  client: SupabaseClient<Database>,
  input: CreateInviteInput,
): Promise<CreateInviteResult> {
  if (!input.groupId) {
    throw new Error('Group ID is required.');
  }
  if (
    input.expiresInHours !== undefined &&
    input.expiresInHours !== null &&
    (input.expiresInHours <= 0 || input.expiresInHours > 8760)
  ) {
    throw new Error('Expiry must be between 1 and 8760 hours.');
  }
  if (
    input.maxUses !== undefined &&
    input.maxUses !== null &&
    (input.maxUses <= 0 || input.maxUses > 1000)
  ) {
    throw new Error('Maximum uses must be between 1 and 1000.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await (
    client as unknown as {
      rpc: (
        name: string,
        args: Record<string, unknown>,
      ) => Promise<{ data: unknown; error: { message: string } | null }>;
    }
  ).rpc('rpc_create_group_invite', {
    p_group_id: input.groupId,
    p_idempotency_key: key,
    p_expires_in_hours: input.expiresInHours ?? null,
    p_max_uses: input.maxUses ?? null,
  });

  if (error) {
    if (
      error.message.includes('NOT_GROUP_MEMBER') ||
      error.message.includes('NOT_ADMIN')
    ) {
      throw new Error('You must be a group admin to create invitations.');
    }
    if (error.message.includes('INVALID_EXPIRES_IN_HOURS')) {
      throw new Error('Expiry must be between 1 and 8760 hours.');
    }
    if (error.message.includes('INVALID_MAX_USES')) {
      throw new Error('Maximum uses must be between 1 and 1000.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to create invitation.');
  }

  if (!data) {
    throw new Error('Failed to create invitation: no data returned from server.');
  }

  const payload = data as {
    invite_id: string;
    group_id: string;
    expires_at: string | null;
    max_uses: number | null;
    status: string;
    invite_code?: string;
  };

  return {
    inviteId: payload.invite_id,
    groupId: payload.group_id,
    expiresAt: payload.expires_at ?? null,
    maxUses: payload.max_uses ?? null,
    status: payload.status as 'CREATED' | 'ALREADY_CREATED',
    inviteCode: payload.invite_code,
  };
}

/**
 * Revoke a group invite via rpc_revoke_group_invite.
 */
export async function revokeGroupInvite(
  client: SupabaseClient<Database>,
  input: RevokeInviteInput,
): Promise<RevokeInviteResult> {
  const { data, error } = await (
    client as unknown as {
      rpc: (
        name: string,
        args: Record<string, unknown>,
      ) => Promise<{ data: unknown; error: { message: string } | null }>;
    }
  ).rpc('rpc_revoke_group_invite', {
    p_group_id: input.groupId,
    p_invite_id: input.inviteId,
    p_idempotency_key: input.idempotencyKey,
  });

  if (error) {
    if (
      error.message.includes('NOT_GROUP_MEMBER') ||
      error.message.includes('NOT_ADMIN')
    ) {
      throw new Error('You must be a group admin to revoke invitations.');
    }
    if (error.message.includes('INVITE_NOT_FOUND')) {
      throw new Error('Invitation not found or does not belong to this group.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to revoke invitation.');
  }

  if (!data) {
    throw new Error('Failed to revoke invitation: no data returned.');
  }

  const payload = data as {
    invite_id: string;
    group_id: string;
    status: string;
  };
  return {
    inviteId: payload.invite_id,
    groupId: payload.group_id,
    status: payload.status as 'REVOKED' | 'ALREADY_REVOKED',
  };
}

/**
 * Leave a group using the rpc_leave_group database function.
 */
export async function leaveGroup(
  client: SupabaseClient<Database>,
  input: LeaveGroupInput,
): Promise<LeaveGroupResult> {
  const groupId = input.groupId?.trim();
  if (!groupId) {
    throw new Error('Group ID is required.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_leave_group', {
    p_group_id: groupId,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('LAST_ADMIN_CANNOT_LEAVE')) {
      throw new Error(
        'You are the last admin of this group. Promote another member to admin before leaving.',
      );
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to leave group.');
  }

  if (!data) {
    throw new Error('Failed to leave group: no data returned from server.');
  }

  const payload = data as {
    group_id: string;
    member_id: string;
    status: string;
  };

  return {
    groupId: payload.group_id,
    memberId: payload.member_id,
    status: payload.status as 'LEFT',
  };
}

/**
 * Remove an active member from a group using the rpc_remove_group_member function.
 */
export async function removeGroupMember(
  client: SupabaseClient<Database>,
  input: RemoveMemberInput,
): Promise<RemoveMemberResult> {
  const groupId = input.groupId?.trim();
  if (!groupId) {
    throw new Error('Group ID is required.');
  }
  const targetMemberId = input.targetMemberId?.trim();
  if (!targetMemberId) {
    throw new Error('Target member ID is required.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_remove_group_member', {
    p_group_id: groupId,
    p_target_member_id: targetMemberId,
    p_idempotency_key: key,
  });

  if (error) {
    if (
      error.message.includes('NOT_GROUP_MEMBER') ||
      error.message.includes('NOT_ADMIN')
    ) {
      throw new Error('You must be a group admin to remove members.');
    }
    if (error.message.includes('CANNOT_REMOVE_SELF')) {
      throw new Error('You cannot remove yourself. Use Leave Group instead.');
    }
    if (error.message.includes('TARGET_MEMBER_NOT_ACTIVE')) {
      throw new Error('The target member is not an active member of this group.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to remove member.');
  }

  if (!data) {
    throw new Error('Failed to remove member: no data returned from server.');
  }

  const payload = data as {
    group_id: string;
    member_id: string;
    status: string;
  };

  return {
    groupId: payload.group_id,
    memberId: payload.member_id,
    status: payload.status as 'REMOVED',
  };
}

/**
 * Change a member's role (promote/demote) using the rpc_change_member_role function.
 */
export async function changeMemberRole(
  client: SupabaseClient<Database>,
  input: ChangeMemberRoleInput,
): Promise<ChangeMemberRoleResult> {
  const groupId = input.groupId?.trim();
  if (!groupId) {
    throw new Error('Group ID is required.');
  }
  const targetMemberId = input.targetMemberId?.trim();
  if (!targetMemberId) {
    throw new Error('Target member ID is required.');
  }
  if (input.newRole !== 'ADMIN' && input.newRole !== 'MEMBER') {
    throw new Error("Role must be 'ADMIN' or 'MEMBER'.");
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_change_member_role', {
    p_group_id: groupId,
    p_target_member_id: targetMemberId,
    p_new_role: input.newRole,
    p_idempotency_key: key,
  });

  if (error) {
    if (
      error.message.includes('NOT_GROUP_MEMBER') ||
      error.message.includes('NOT_ADMIN')
    ) {
      throw new Error('You must be a group admin to change member roles.');
    }
    if (error.message.includes('TARGET_MEMBER_NOT_ACTIVE')) {
      throw new Error('The target member is not an active member of this group.');
    }
    if (error.message.includes('CANNOT_DEMOTE_LAST_ADMIN')) {
      throw new Error(
        'Cannot demote the last admin of the group. Promote another member first.',
      );
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to change member role.');
  }

  if (!data) {
    throw new Error('Failed to change member role: no data returned from server.');
  }

  const payload = data as {
    group_id: string;
    member_id: string;
    role: string;
    status: string;
  };

  return {
    groupId: payload.group_id,
    memberId: payload.member_id,
    role: payload.role as 'ADMIN' | 'MEMBER',
    status: payload.status as 'ROLE_UPDATED',
  };
}

/**
 * Create a new ride using the rpc_create_ride database function.
 */
export async function createRide(
  client: SupabaseClient<Database>,
  input: CreateRideInput,
): Promise<CreateRideResult> {
  const groupId = input.groupId?.trim();
  if (!groupId) {
    throw new Error('Group ID is required.');
  }

  const paidByMemberId = input.paidByMemberId?.trim();
  if (!paidByMemberId) {
    throw new Error('Payer member ID is required.');
  }

  const description = input.description?.trim();
  if (!description) {
    throw new Error('Ride description is required.');
  }
  if (description.length > 200) {
    throw new Error('Ride description must be 200 characters or less.');
  }

  const totalPaise = input.totalPaise;
  if (
    !Number.isInteger(totalPaise) ||
    totalPaise <= 0 ||
    totalPaise > 10000000000
  ) {
    throw new Error(
      'Total fare must be a positive integer in paise up to ₹10,00,00,000.',
    );
  }

  if (input.splitType !== 'equal' && input.splitType !== 'custom') {
    throw new Error("Split type must be 'equal' or 'custom'.");
  }

  if (
    !input.shares ||
    !Array.isArray(input.shares) ||
    input.shares.length === 0
  ) {
    throw new Error('At least one passenger share is required.');
  }

  const memberIdSet = new Set<string>();
  let sumPaise = 0;
  for (const s of input.shares) {
    const mId = s.memberId?.trim();
    if (!mId) {
      throw new Error('Member ID is required for each passenger share.');
    }
    if (memberIdSet.has(mId)) {
      throw new Error('Each passenger can only appear once in shares.');
    }
    memberIdSet.add(mId);

    if (
      !Number.isInteger(s.amountPaise) ||
      s.amountPaise <= 0 ||
      s.amountPaise > 10000000000
    ) {
      throw new Error('Each passenger share must be a positive integer in paise.');
    }
    sumPaise += s.amountPaise;
  }

  if (sumPaise !== totalPaise) {
    throw new Error('The sum of passenger shares must equal the total fare.');
  }

  const rideAt = input.rideAt?.trim() || new Date().toISOString();
  if (Number.isNaN(new Date(rideAt).getTime())) {
    throw new Error('Invalid ride date and time.');
  }

  // Deterministically sort shares by member_id ascending to match rpc_create_ride
  const formattedShares = [...input.shares]
    .map((s) => ({
      member_id: s.memberId.trim(),
      amount_paise: s.amountPaise,
    }))
    .sort((a, b) =>
      a.member_id < b.member_id ? -1 : a.member_id > b.member_id ? 1 : 0,
    );

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_create_ride', {
    p_group_id: groupId,
    p_paid_by_member_id: paidByMemberId,
    p_description: description,
    p_ride_at: rideAt,
    p_total_paise: totalPaise,
    p_split_type: input.splitType,
    p_shares: formattedShares,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('PAYER_NOT_IN_GROUP')) {
      throw new Error('The payer is not an active member of this group.');
    }
    if (
      error.message.includes('SHARE_MEMBER_NOT_ACTIVE') ||
      error.message.includes('INACTIVE_GROUP_MEMBER')
    ) {
      throw new Error(
        'One or more passengers are not active members of this group.',
      );
    }
    if (error.message.includes('EQUAL_SPLIT_MISMATCH')) {
      throw new Error('Equal split calculation mismatch.');
    }
    if (error.message.includes('SHARE_SUM_MISMATCH')) {
      throw new Error('The sum of passenger shares must equal the total fare.');
    }
    if (error.message.includes('INVALID_RIDE_DESCRIPTION')) {
      throw new Error('Ride description must be between 1 and 200 characters.');
    }
    if (error.message.includes('INVALID_TOTAL_PAISE')) {
      throw new Error('Total fare must be a positive integer in paise.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to create ride.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Failed to create ride: no data returned from server.');
  }

  const payload = data as Record<string, unknown>;
  if (!payload.ride_id || !payload.group_id || payload.status !== 'ACTIVE') {
    throw new Error('Failed to create ride: invalid response from server.');
  }

  return {
    rideId: String(payload.ride_id),
    groupId: String(payload.group_id),
    status: 'ACTIVE',
    totalPaise: Number(payload.total_paise),
  };
}

/**
 * Cancel an active ride using the rpc_cancel_ride database function.
 */
export async function cancelRide(
  client: SupabaseClient<Database>,
  input: CancelRideInput,
): Promise<CancelRideResult> {
  const rideId = input.rideId?.trim();
  if (!rideId) {
    throw new Error('Ride ID is required.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_cancel_ride', {
    p_ride_id: rideId,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('RIDE_NOT_FOUND')) {
      throw new Error('Ride not found.');
    }
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('RIDE_ALREADY_CANCELLED')) {
      throw new Error('This ride has already been cancelled.');
    }
    if (error.message.includes('NOT_AUTHORIZED_TO_CANCEL_RIDE')) {
      throw new Error(
        'You are not authorized to cancel this ride. Only the creator, payer, or a group admin can cancel it.',
      );
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to cancel ride.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Failed to cancel ride: no data returned from server.');
  }

  const payload = data as Record<string, unknown>;
  if (!payload.ride_id || !payload.group_id || payload.status !== 'CANCELLED') {
    throw new Error('Failed to cancel ride: invalid response from server.');
  }

  return {
    rideId: String(payload.ride_id),
    groupId: String(payload.group_id),
    status: 'CANCELLED',
    rejectedPendingSettlements: Number(
      payload.rejected_pending_settlements ?? 0,
    ),
  };
}

/**
 * Report an offline cash or manual UPI payment via rpc_report_payment.
 */
export async function reportPayment(
  client: SupabaseClient<Database>,
  input: ReportPaymentInput,
): Promise<ReportPaymentResult> {
  const groupId = input.groupId?.trim();
  if (!groupId) {
    throw new Error('Group ID is required.');
  }

  const recipientMemberId = input.recipientMemberId?.trim();
  if (!recipientMemberId) {
    throw new Error('Recipient member ID is required.');
  }

  if (
    !Number.isSafeInteger(input.amountPaise) ||
    input.amountPaise <= 0 ||
    input.amountPaise > 10000000000
  ) {
    throw new Error('Payment amount must be a positive integer in paise up to ₹10,00,00,000.');
  }

  if (input.paymentMethod !== 'CASH' && input.paymentMethod !== 'MANUAL_UPI') {
    throw new Error('Payment method must be CASH or MANUAL_UPI.');
  }

  const cleanNote = input.note?.trim() || null;
  if (cleanNote && cleanNote.length > 280) {
    throw new Error('Payment note must be 280 characters or less.');
  }

  if (!Array.isArray(input.allocations) || input.allocations.length === 0) {
    throw new Error('At least one ride allocation is required.');
  }

  let allocSum = 0;
  const distinctRideIds = new Set<string>();

  for (const alloc of input.allocations) {
    const rideId = alloc.rideId?.trim();
    const debtorId = alloc.debtorMemberId?.trim();
    const creditorId = alloc.creditorMemberId?.trim();

    if (!rideId || !debtorId || !creditorId) {
      throw new Error('Each allocation must specify ride ID, debtor, and creditor.');
    }

    if (creditorId !== recipientMemberId) {
      throw new Error('Allocation creditor must match the payment recipient.');
    }

    if (
      !Number.isSafeInteger(alloc.amountPaise) ||
      alloc.amountPaise <= 0 ||
      alloc.amountPaise > 10000000000
    ) {
      throw new Error('Allocation amount must be a positive integer in paise.');
    }

    if (distinctRideIds.has(rideId)) {
      throw new Error('Duplicate ride allocations are not allowed.');
    }
    distinctRideIds.add(rideId);

    allocSum += alloc.amountPaise;
  }

  if (allocSum !== input.amountPaise) {
    throw new Error('The sum of allocations must equal the total payment amount.');
  }

  const payloadAllocations = input.allocations.map((a) => ({
    ride_id: a.rideId.trim(),
    debtor_member_id: a.debtorMemberId.trim(),
    creditor_member_id: a.creditorMemberId.trim(),
    amount_paise: a.amountPaise,
  }));

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_report_payment', {
    p_group_id: groupId,
    p_recipient_member_id: recipientMemberId,
    p_amount_paise: input.amountPaise,
    p_payment_method: input.paymentMethod,
    p_allocations: payloadAllocations as unknown as Database['public']['Functions']['rpc_report_payment']['Args']['p_allocations'],
    p_note: cleanNote ?? undefined,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('CANNOT_PAY_SELF')) {
      throw new Error('You cannot record a payment to yourself.');
    }
    if (error.message.includes('REPORTER_MUST_BE_PAYER')) {
      throw new Error('You can only report payments where you are the payer.');
    }
    if (error.message.includes('RECIPIENT_NOT_ACTIVE_MEMBER')) {
      throw new Error('The recipient is not an active member of this group.');
    }
    if (error.message.includes('RIDE_NOT_FOUND')) {
      throw new Error('One or more referenced rides were not found in this group.');
    }
    if (error.message.includes('RIDE_NOT_ACTIVE')) {
      throw new Error('Cannot report payment for a cancelled or inactive ride.');
    }
    if (error.message.includes('RIDE_CREDITOR_MISMATCH')) {
      throw new Error('The referenced ride was paid by a different member.');
    }
    if (error.message.includes('NO_DEBT_ON_RIDE')) {
      throw new Error('You have no outstanding share on the referenced ride.');
    }
    if (error.message.includes('INSUFFICIENT_AVAILABLE_DEBT')) {
      throw new Error('Payment amount exceeds the available outstanding debt for this ride.');
    }
    if (error.message.includes('DUPLICATE_RIDE_ALLOCATION')) {
      throw new Error('Duplicate ride allocations are not allowed.');
    }
    if (error.message.includes('ALLOCATION_SUM_MISMATCH')) {
      throw new Error('The sum of allocations must equal the total payment amount.');
    }
    if (error.message.includes('INVALID_PAYMENT_METHOD')) {
      throw new Error('Payment method must be CASH or MANUAL_UPI.');
    }
    if (error.message.includes('INVALID_AMOUNT_PAISE')) {
      throw new Error('Payment amount must be a positive integer in paise up to ₹10,00,00,000.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to report payment.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Failed to report payment: no data returned from server.');
  }

  const payload = data as Record<string, unknown>;
  if (!payload.settlement_id || !payload.group_id || payload.status !== 'PENDING') {
    throw new Error('Failed to report payment: invalid response from server.');
  }

  return {
    settlementId: String(payload.settlement_id),
    groupId: String(payload.group_id),
    status: 'PENDING',
    amountPaise: Number(payload.amount_paise),
  };
}

/**
 * Confirm a pending payment as the recipient via rpc_confirm_payment.
 */
export async function confirmPayment(
  client: SupabaseClient<Database>,
  input: ConfirmPaymentInput,
): Promise<ConfirmPaymentResult> {
  const settlementId = input.settlementId?.trim();
  if (!settlementId) {
    throw new Error('Settlement ID is required.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_confirm_payment', {
    p_settlement_id: settlementId,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('SETTLEMENT_NOT_FOUND')) {
      throw new Error('Payment record not found.');
    }
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('SETTLEMENT_NOT_PENDING')) {
      throw new Error('This payment is no longer pending confirmation.');
    }
    if (error.message.includes('CONFIRMER_MUST_BE_RECIPIENT')) {
      throw new Error('Only the recipient of the payment can confirm it.');
    }
    if (error.message.includes('REFERENCED_RIDE_NOT_ACTIVE')) {
      throw new Error('Cannot confirm payment: one or more referenced rides were cancelled.');
    }
    if (
      error.message.includes('SETTLEMENT_HAS_RELEASED_ALLOCATIONS') ||
      error.message.includes('SETTLEMENT_ALLOCATION_SUM_MISMATCH')
    ) {
      throw new Error('Cannot confirm payment: settlement debt allocations were invalidated.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to confirm payment.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Failed to confirm payment: no data returned from server.');
  }

  const payload = data as Record<string, unknown>;
  if (!payload.settlement_id || !payload.group_id || payload.status !== 'CONFIRMED') {
    throw new Error('Failed to confirm payment: invalid response from server.');
  }

  return {
    settlementId: String(payload.settlement_id),
    groupId: String(payload.group_id),
    status: 'CONFIRMED',
    amountPaise: Number(payload.amount_paise),
  };
}

/**
 * Reject a pending payment as the recipient via rpc_reject_payment.
 */
export async function rejectPayment(
  client: SupabaseClient<Database>,
  input: RejectPaymentInput,
): Promise<RejectPaymentResult> {
  const settlementId = input.settlementId?.trim();
  if (!settlementId) {
    throw new Error('Settlement ID is required.');
  }

  const cleanNote = input.note?.trim() || null;
  if (cleanNote && cleanNote.length > 280) {
    throw new Error('Rejection note must be 280 characters or less.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_reject_payment', {
    p_settlement_id: settlementId,
    p_note: cleanNote ?? undefined,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('SETTLEMENT_NOT_FOUND')) {
      throw new Error('Payment record not found.');
    }
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('SETTLEMENT_NOT_PENDING')) {
      throw new Error('This payment is no longer pending confirmation.');
    }
    if (error.message.includes('REJECTER_MUST_BE_RECIPIENT')) {
      throw new Error('Only the recipient of the payment can reject it.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to reject payment.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Failed to reject payment: no data returned from server.');
  }

  const payload = data as Record<string, unknown>;
  if (!payload.settlement_id || !payload.group_id || payload.status !== 'REJECTED') {
    throw new Error('Failed to reject payment: invalid response from server.');
  }

  return {
    settlementId: String(payload.settlement_id),
    groupId: String(payload.group_id),
    status: 'REJECTED',
    amountPaise: Number(payload.amount_paise),
  };
}

/**
 * Report a refund for a cancelled ride against a confirmed settlement via rpc_report_refund.
 */
export async function reportRefund(
  client: SupabaseClient<Database>,
  input: ReportRefundInput,
): Promise<ReportRefundResult> {
  const originalSettlementId = input.originalSettlementId?.trim();
  if (!originalSettlementId) {
    throw new Error('Original settlement ID is required.');
  }

  if (
    !Number.isSafeInteger(input.amountPaise) ||
    input.amountPaise <= 0 ||
    input.amountPaise > 10000000000
  ) {
    throw new Error('Refund amount must be a positive integer in paise up to ₹10,00,00,000.');
  }

  const cleanNote = input.note?.trim() || null;
  if (cleanNote && cleanNote.length > 280) {
    throw new Error('Refund note must be 280 characters or less.');
  }

  if (!Array.isArray(input.allocations) || input.allocations.length === 0) {
    throw new Error('At least one ride allocation is required.');
  }

  let allocSum = 0;
  const distinctRideIds = new Set<string>();

  for (const alloc of input.allocations) {
    const rideId = alloc.rideId?.trim();
    const debtorId = alloc.debtorMemberId?.trim();
    const creditorId = alloc.creditorMemberId?.trim();

    if (!rideId || !debtorId || !creditorId) {
      throw new Error('Each refund allocation must specify ride ID, debtor, and creditor.');
    }

    if (
      !Number.isSafeInteger(alloc.amountPaise) ||
      alloc.amountPaise <= 0 ||
      alloc.amountPaise > 10000000000
    ) {
      throw new Error('Allocation amount must be a positive integer in paise.');
    }

    if (distinctRideIds.has(rideId)) {
      throw new Error('Duplicate ride allocations are not allowed.');
    }
    distinctRideIds.add(rideId);

    allocSum += alloc.amountPaise;
  }

  if (allocSum !== input.amountPaise) {
    throw new Error('The sum of allocations must equal the total refund amount.');
  }

  const payloadAllocations = input.allocations.map((a) => ({
    ride_id: a.rideId.trim(),
    debtor_member_id: a.debtorMemberId.trim(),
    creditor_member_id: a.creditorMemberId.trim(),
    amount_paise: a.amountPaise,
  }));

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_report_refund', {
    p_original_settlement_id: originalSettlementId,
    p_amount_paise: input.amountPaise,
    p_allocations: payloadAllocations as unknown as Database['public']['Functions']['rpc_report_refund']['Args']['p_allocations'],
    p_note: cleanNote ?? undefined,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('ORIGINAL_SETTLEMENT_NOT_FOUND')) {
      throw new Error('Original settlement record was not found.');
    }
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('ORIGINAL_SETTLEMENT_NOT_CONFIRMED')) {
      throw new Error('Refunds can only be reported against confirmed payments.');
    }
    if (error.message.includes('REFUNDER_MUST_BE_ORIGINAL_RECIPIENT')) {
      throw new Error('Only the member who received the original payment can report a refund.');
    }
    if (error.message.includes('RECEIVING_MEMBER_NOT_FOUND')) {
      throw new Error('The refund recipient member was not found in this group.');
    }
    if (error.message.includes('RECEIVING_MEMBER_NOT_ACTIVE')) {
      throw new Error('Cannot report refund: the receiving member is no longer active in this group.');
    }
    if (error.message.includes('REFUND_ALLOCATION_PARTY_MISMATCH')) {
      throw new Error('Refund parties do not match the original confirmed payment.');
    }
    if (error.message.includes('RIDE_NOT_FOUND')) {
      throw new Error('One or more referenced rides were not found in this group.');
    }
    if (error.message.includes('RIDE_NOT_CANCELLED')) {
      throw new Error('Refunds can only be reported for cancelled rides.');
    }
    if (error.message.includes('CANCELLED_RIDE_MISSING_REVERSAL')) {
      throw new Error('Cannot report refund: this cancelled ride is missing its ledger reversal.');
    }
    if (error.message.includes('SOURCE_ALLOCATION_NOT_FOUND')) {
      throw new Error('The original payment does not have a matching ride allocation.');
    }
    if (error.message.includes('SOURCE_ALLOCATION_NOT_CONFIRMED')) {
      throw new Error('The original payment allocation is not confirmed.');
    }
    if (error.message.includes('INSUFFICIENT_REFUND_CAPACITY')) {
      throw new Error('Refund amount exceeds the remaining refundable amount for this ride.');
    }
    if (error.message.includes('DUPLICATE_RIDE_ALLOCATION')) {
      throw new Error('Duplicate ride allocations are not allowed.');
    }
    if (error.message.includes('ALLOCATION_SUM_MISMATCH')) {
      throw new Error('The sum of allocations must equal the total refund amount.');
    }
    if (
      error.message.includes('INVALID_AMOUNT_PAISE') ||
      error.message.includes('INVALID_ALLOCATION_AMOUNT')
    ) {
      throw new Error('Refund amount must be a positive integer in paise up to ₹10,00,00,000.');
    }
    if (error.message.includes('INVALID_NOTE')) {
      throw new Error('Refund note must be 280 characters or less.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to report refund.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Failed to report refund: no data returned from server.');
  }

  const payload = data as Record<string, unknown>;
  if (
    !payload.refund_id ||
    !payload.original_settlement_id ||
    !payload.group_id ||
    payload.status !== 'PENDING'
  ) {
    throw new Error('Failed to report refund: invalid response from server.');
  }

  return {
    refundId: String(payload.refund_id),
    originalSettlementId: String(payload.original_settlement_id),
    groupId: String(payload.group_id),
    status: 'PENDING',
    amountPaise: Number(payload.amount_paise),
  };
}

/**
 * Confirm a pending refund as the receiving member via rpc_confirm_refund.
 */
export async function confirmRefund(
  client: SupabaseClient<Database>,
  input: ConfirmRefundInput,
): Promise<ConfirmRefundResult> {
  const refundId = input.refundId?.trim();
  if (!refundId) {
    throw new Error('Refund ID is required.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_confirm_refund', {
    p_refund_id: refundId,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('REFUND_NOT_FOUND')) {
      throw new Error('Refund record not found.');
    }
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('REFUND_NOT_PENDING')) {
      throw new Error('This refund is no longer pending confirmation.');
    }
    if (error.message.includes('CONFIRMER_MUST_BE_REFUND_RECEIVER')) {
      throw new Error('Only the member receiving the refund can confirm it.');
    }
    if (error.message.includes('ORIGINAL_SETTLEMENT_NOT_CONFIRMED')) {
      throw new Error('Cannot confirm refund: the original settlement is not confirmed.');
    }
    if (error.message.includes('RIDE_NOT_CANCELLED')) {
      throw new Error('Cannot confirm refund: one or more referenced rides are not cancelled.');
    }
    if (
      error.message.includes('SOURCE_ALLOCATION_NOT_CONFIRMED') ||
      error.message.includes('REFUND_ALLOCATION_SUM_MISMATCH')
    ) {
      throw new Error('Cannot confirm refund: refund allocations were invalidated.');
    }
    if (error.message.includes('INSUFFICIENT_REFUND_CAPACITY')) {
      throw new Error('Cannot confirm refund: refund exceeds remaining refundable capacity.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to confirm refund.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Failed to confirm refund: no data returned from server.');
  }

  const payload = data as Record<string, unknown>;
  if (!payload.refund_id || !payload.group_id || payload.status !== 'CONFIRMED') {
    throw new Error('Failed to confirm refund: invalid response from server.');
  }

  return {
    refundId: String(payload.refund_id),
    groupId: String(payload.group_id),
    status: 'CONFIRMED',
    amountPaise: Number(payload.amount_paise),
  };
}

/**
 * Reject a pending refund as the receiving member via rpc_reject_refund.
 */
export async function rejectRefund(
  client: SupabaseClient<Database>,
  input: RejectRefundInput,
): Promise<RejectRefundResult> {
  const refundId = input.refundId?.trim();
  if (!refundId) {
    throw new Error('Refund ID is required.');
  }

  const cleanNote = input.note?.trim() || null;
  if (cleanNote && cleanNote.length > 280) {
    throw new Error('Rejection note must be 280 characters or less.');
  }

  const key = input.idempotencyKey?.trim() || generateIdempotencyKey();

  const { data, error } = await client.rpc('rpc_reject_refund', {
    p_refund_id: refundId,
    p_note: cleanNote ?? undefined,
    p_idempotency_key: key,
  });

  if (error) {
    if (error.message.includes('REFUND_NOT_FOUND')) {
      throw new Error('Refund record not found.');
    }
    if (error.message.includes('NOT_GROUP_MEMBER')) {
      throw new Error('You are not an active member of this group.');
    }
    if (error.message.includes('REFUND_NOT_PENDING')) {
      throw new Error('This refund is no longer pending confirmation.');
    }
    if (error.message.includes('REJECTER_MUST_BE_REFUND_RECEIVER')) {
      throw new Error('Only the member receiving the refund can reject it.');
    }
    if (error.message.includes('INVALID_NOTE')) {
      throw new Error('Rejection note must be 280 characters or less.');
    }
    if (error.message.includes('IDEMPOTENCY_KEY_REUSED')) {
      throw new Error('Idempotency key reused with different parameters.');
    }
    throw new Error(error.message || 'Failed to reject refund.');
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Failed to reject refund: no data returned from server.');
  }

  const payload = data as Record<string, unknown>;
  if (!payload.refund_id || !payload.group_id || payload.status !== 'REJECTED') {
    throw new Error('Failed to reject refund: invalid response from server.');
  }

  return {
    refundId: String(payload.refund_id),
    groupId: String(payload.group_id),
    status: 'REJECTED',
    amountPaise: Number(payload.amount_paise),
  };
}

/**
 * Format ISO datetime string into user-friendly display label (e.g. "Today, 6:40 PM" or "27 Nov, 6:40 PM").
 */
export function formatRideDateTimeLabel(dateTimeIso: string): string {
  const parsed = new Date(dateTimeIso);
  if (Number.isNaN(parsed.getTime())) {
    return dateTimeIso;
  }
  const now = new Date();
  const isSameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();

  const timePart = parsed.toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  if (isSameDay) {
    return `Today, ${timePart}`;
  }

  const datePart = parsed.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
  });

  return `${datePart}, ${timePart}`;
}

/**
 * Fetch group rides, ride shares, ledger entries, settlements, refunds, and notifications from Supabase.
 */
export async function fetchGroupFinancials(
  client: SupabaseClient<Database>,
  groupId: string,
): Promise<GroupFinancials>;
export async function fetchGroupFinancials(
  groupId: string,
): Promise<GroupFinancials>;
export async function fetchGroupFinancials(
  clientOrGroupId: SupabaseClient<Database> | string,
  maybeGroupId?: string,
): Promise<GroupFinancials> {
  const client =
    typeof clientOrGroupId === 'string' ? supabase : clientOrGroupId;
  const rawGroupId =
    typeof clientOrGroupId === 'string' ? clientOrGroupId : maybeGroupId;

  const groupId = rawGroupId?.trim();
  if (!groupId) {
    throw new Error('Group ID is required.');
  }

  const [
    ridesRes,
    sharesRes,
    ledgerRes,
    settlementsRes,
    allocationsRes,
    refundsRes,
    refundAllocationsRes,
    notificationsRes,
  ] = await Promise.all([
    client
      .from('rides')
      .select('*')
      .eq('group_id', groupId)
      .order('ride_at', { ascending: false }),
    client
      .from('ride_shares')
      .select('*')
      .eq('group_id', groupId),
    client
      .from('ledger_entries')
      .select('*')
      .eq('group_id', groupId)
      .order('created_at', { ascending: true }),
    client
      .from('settlements')
      .select('*')
      .eq('group_id', groupId)
      .order('created_at', { ascending: false }),
    client
      .from('settlement_allocations')
      .select('*')
      .eq('group_id', groupId),
    client
      .from('refunds')
      .select('*')
      .eq('group_id', groupId)
      .order('created_at', { ascending: false }),
    client
      .from('refund_allocations')
      .select('*')
      .eq('group_id', groupId),
    client
      .from('notifications')
      .select('*')
      .eq('group_id', groupId)
      .order('created_at', { ascending: false }),
  ]);

  if (ridesRes.error) {
    throw new Error(`Failed to fetch group rides: ${ridesRes.error.message}`);
  }
  if (sharesRes.error) {
    throw new Error(`Failed to fetch ride shares: ${sharesRes.error.message}`);
  }
  if (ledgerRes.error) {
    throw new Error(`Failed to fetch ledger entries: ${ledgerRes.error.message}`);
  }
  if (settlementsRes.error) {
    throw new Error(`Failed to fetch group settlements: ${settlementsRes.error.message}`);
  }
  if (allocationsRes.error) {
    throw new Error(`Failed to fetch settlement allocations: ${allocationsRes.error.message}`);
  }
  if (refundsRes.error) {
    throw new Error(`Failed to fetch group refunds: ${refundsRes.error.message}`);
  }
  if (refundAllocationsRes.error) {
    throw new Error(`Failed to fetch refund allocations: ${refundAllocationsRes.error.message}`);
  }
  if (notificationsRes.error) {
    throw new Error(`Failed to fetch payment notifications: ${notificationsRes.error.message}`);
  }

  const sharesByRideId = new Map<string, LedgerRideShare[]>();
  for (const s of sharesRes.data ?? []) {
    const list = sharesByRideId.get(s.ride_id) ?? [];
    list.push({
      memberId: s.member_id,
      memberNameSnapshot: s.member_name_snapshot,
      amountPaise: Number(s.amount_paise),
    });
    sharesByRideId.set(s.ride_id, list);
  }

  const rides: LedgerRide[] = (ridesRes.data ?? []).map((r) => {
    const rideShares = sharesByRideId.get(r.id) ?? [];
    const dateTimeIso = r.ride_at;
    const dateTimeLabel = formatRideDateTimeLabel(dateTimeIso);
    return {
      id: r.id,
      groupId: r.group_id,
      description: r.description,
      dateTimeIso,
      dateTimeLabel,
      totalPaise: Number(r.total_paise),
      paidByMemberId: r.paid_by_member_id,
      paidByNameSnapshot: r.paid_by_name_snapshot,
      createdByMemberId: r.created_by_member_id,
      splitType: r.split_type as 'equal' | 'custom',
      shares: rideShares,
      status: r.status as 'ACTIVE' | 'CANCELLED',
      ...(r.cancelled_at ? { cancelledAtIso: r.cancelled_at } : {}),
    };
  });

  const entries: LedgerEntry[] = (ledgerRes.data ?? []).map((e) => ({
    id: e.id,
    eventId: e.event_id,
    groupId: e.group_id,
    type: e.type as LedgerEntryType,
    fromMemberId: e.from_member_id,
    fromMemberNameSnapshot: e.from_member_name_snapshot,
    toMemberId: e.to_member_id,
    toMemberNameSnapshot: e.to_member_name_snapshot,
    amountPaise: Number(e.amount_paise),
    referenceId: e.ride_id || e.settlement_id || e.refund_id || '',
    idempotencyKey: e.idempotency_key,
    createdAtIso: e.created_at,
  }));

  const allocationsBySettlementId = new Map<string, SettlementAllocation[]>();
  for (const a of allocationsRes.data ?? []) {
    const list = allocationsBySettlementId.get(a.settlement_id) ?? [];
    list.push({
      rideId: a.ride_id,
      debtorMemberId: a.debtor_member_id,
      creditorMemberId: a.creditor_member_id,
      amountPaise: Number(a.amount_paise),
    });
    allocationsBySettlementId.set(a.settlement_id, list);
  }

  const settlements: SettlementRecord[] = (settlementsRes.data ?? []).map((s) => {
    const rawAllocs = allocationsBySettlementId.get(s.id) ?? [];
    const isPending = s.status === 'PENDING';
    return {
      id: s.id,
      groupId: s.group_id,
      payerMemberId: s.payer_member_id,
      payerNameSnapshot: s.payer_name_snapshot,
      recipientMemberId: s.recipient_member_id,
      recipientNameSnapshot: s.recipient_name_snapshot,
      amountPaise: Number(s.amount_paise),
      status: s.status as SettlementRecord['status'],
      allocations: rawAllocs,
      reservedAllocations: isPending ? rawAllocs : [],
      createdAtIso: s.created_at,
      resolvedAtIso: s.resolved_at ?? undefined,
      confirmationIdempotencyKey: s.confirmation_idempotency_key,
      paymentMethod: s.payment_method as PaymentMethod,
      note: s.note ?? undefined,
      reportedByMemberId: s.reported_by_member_id,
    };
  });

  const refundAllocationsByRefundId = new Map<
    string,
    Array<{ alloc: RefundAllocation; allocationState?: string }>
  >();
  for (const ra of refundAllocationsRes.data ?? []) {
    const list = refundAllocationsByRefundId.get(ra.refund_id) ?? [];
    list.push({
      alloc: {
        settlementId: ra.settlement_id,
        rideId: ra.ride_id,
        debtorMemberId: ra.debtor_member_id,
        creditorMemberId: ra.creditor_member_id,
        amountPaise: Number(ra.amount_paise),
      },
      allocationState: ra.allocation_state,
    });
    refundAllocationsByRefundId.set(ra.refund_id, list);
  }

  const refunds: RefundRecord[] = (refundsRes.data ?? []).map((r) => {
    const rawRows = refundAllocationsByRefundId.get(r.id) ?? [];
    const status = r.status as RefundRecord['status'];
    const confirmedAllocs =
      status === 'CONFIRMED'
        ? rawRows
            .filter((row) => !row.allocationState || row.allocationState === 'CONFIRMED')
            .map((row) => row.alloc)
        : [];
    const reservedAllocs =
      status === 'PENDING'
        ? rawRows
            .filter((row) => !row.allocationState || row.allocationState === 'RESERVED')
            .map((row) => row.alloc)
        : [];
    return {
      id: r.id,
      groupId: r.group_id,
      originalSettlementId: r.original_settlement_id,
      refundingMemberId: r.refunding_member_id,
      refundingNameSnapshot: r.refunding_name_snapshot,
      receivingMemberId: r.receiving_member_id,
      receivingNameSnapshot: r.receiving_name_snapshot,
      amountPaise: Number(r.amount_paise),
      status,
      allocations: confirmedAllocs,
      reservedAllocations: reservedAllocs,
      createdAtIso: r.created_at,
      resolvedAtIso: r.resolved_at ?? undefined,
      idempotencyKey: r.confirmation_idempotency_key,
      note: r.note ?? undefined,
      reportedByMemberId: r.reported_by_member_id,
    };
  });

  const settlementStatusById = new Map<string, SettlementRecord['status']>();
  for (const s of settlements) {
    settlementStatusById.set(s.id, s.status);
  }

  const refundById = new Map<string, RefundRecord>();
  for (const r of refunds) {
    refundById.set(r.id, r);
  }

  const notifications: PaymentNotification[] = (notificationsRes.data ?? [])
    .filter((n) => n.settlement_id !== null || n.refund_id !== null)
    .map((n) => {
      if (n.settlement_id !== null) {
        const settlementId = n.settlement_id as string;
        const linkedStatus = settlementStatusById.get(settlementId);
        const effectiveStatus: PaymentNotification['status'] =
          linkedStatus === 'CONFIRMED'
            ? 'CONFIRMED'
            : linkedStatus === 'REJECTED'
              ? 'REJECTED'
              : (n.status as PaymentNotification['status']);

        return {
          id: n.id,
          settlementId,
          groupId: n.group_id,
          groupName: '', // Reducer or view attaches group name if needed
          payerMemberId: n.initiator_member_id,
          payerNameSnapshot: n.initiator_name_snapshot,
          recipientMemberId: n.notification_recipient_member_id,
          recipientNameSnapshot: n.counterparty_name_snapshot,
          amountPaise: Number(n.amount_paise),
          paymentMethod: n.payment_method as PaymentMethod,
          note: n.note ?? undefined,
          status: effectiveStatus,
          createdAtIso: n.created_at,
          resolvedAtIso: n.resolved_at ?? undefined,
        };
      }

      const refundId = n.refund_id as string;
      const linkedRefund = refundById.get(refundId);
      const effectiveStatus: PaymentNotification['status'] =
        linkedRefund?.status === 'CONFIRMED'
          ? 'CONFIRMED'
          : linkedRefund?.status === 'REJECTED'
            ? 'REJECTED'
            : (n.status as PaymentNotification['status']);

      return {
        id: n.id,
        kind: 'REFUND',
        refundId,
        notificationType: n.notification_type,
        groupId: n.group_id,
        groupName: '',
        payerMemberId: n.initiator_member_id,
        payerNameSnapshot: n.initiator_name_snapshot,
        recipientMemberId: n.notification_recipient_member_id,
        recipientNameSnapshot: n.counterparty_name_snapshot,
        amountPaise: Number(n.amount_paise),
        note: n.note ?? undefined,
        status: effectiveStatus,
        createdAtIso: n.created_at,
        resolvedAtIso: n.resolved_at ?? linkedRefund?.resolvedAtIso ?? undefined,
      };
    });

  return {
    groupId,
    rides,
    entries,
    settlements,
    refunds,
    notifications,
  };
}
