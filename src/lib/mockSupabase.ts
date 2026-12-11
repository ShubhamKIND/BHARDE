/**
 * In-memory / localStorage-backed mock Supabase client for standalone execution
 * when VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY are not configured.
 */

import type {
  AuthChangeEvent,
  Session,
  SupabaseClient,
  User,
  UserIdentity,
} from '@supabase/supabase-js';
import type { Database } from '../types/database.types';

type TableName = keyof Database['public']['Tables'];

interface StoredInvite {
  id: string;
  group_id: string;
  created_by_member_id: string;
  invite_code_hash: string;
  plaintext_code?: string;
  expires_at: string | null;
  revoked_at: string | null;
  max_uses: number | null;
  use_count: number;
  created_at: string;
}

export interface MockDbState {
  currentUserId: string | null;
  profiles: Database['public']['Tables']['profiles']['Row'][];
  groups: Database['public']['Tables']['groups']['Row'][];
  group_members: Database['public']['Tables']['group_members']['Row'][];
  group_invites: StoredInvite[];
  group_messages: Database['public']['Tables']['group_messages']['Row'][];
  rides: Database['public']['Tables']['rides']['Row'][];
  ride_shares: Database['public']['Tables']['ride_shares']['Row'][];
  ledger_entries: Database['public']['Tables']['ledger_entries']['Row'][];
  settlements: Database['public']['Tables']['settlements']['Row'][];
  settlement_allocations: Database['public']['Tables']['settlement_allocations']['Row'][];
  notifications: Database['public']['Tables']['notifications']['Row'][];
  refunds: Database['public']['Tables']['refunds']['Row'][];
  refund_allocations: Database['public']['Tables']['refund_allocations']['Row'][];
  user_payment_details: Database['public']['Tables']['user_payment_details']['Row'][];
  upiQrDataUrls: Record<string, string>;
  idempotencyCache: Record<string, { payloadHash: string; response: unknown }>;
}

const STORAGE_KEY = 'bharde_mock_supabase_state_v1';

let memoryFallbackState: MockDbState | null = null;

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0');
}

function createInitialState(): MockDbState {
  return {
    currentUserId: null,
    profiles: [],
    groups: [],
    group_members: [],
    group_invites: [],
    group_messages: [],
    rides: [],
    ride_shares: [],
    ledger_entries: [],
    settlements: [],
    settlement_allocations: [],
    notifications: [],
    refunds: [],
    refund_allocations: [],
    user_payment_details: [],
    upiQrDataUrls: {},
    idempotencyCache: {},
  };
}

function loadState(): MockDbState {
  if (memoryFallbackState) {
    return memoryFallbackState;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<MockDbState>;
        const normalized: MockDbState = {
          ...createInitialState(),
          ...parsed,
          group_messages: parsed.group_messages ?? [],
          user_payment_details: parsed.user_payment_details ?? [],
          upiQrDataUrls: parsed.upiQrDataUrls ?? {},
        };
        memoryFallbackState = normalized;
        return normalized;
      }
    }
  } catch {
    // Ignore storage read errors
  }
  const initial = createInitialState();
  memoryFallbackState = initial;
  return initial;
}

function canAccessPaymentDetails(
  state: MockDbState,
  viewerUserId: string | null,
  ownerUserId: string,
): boolean {
  if (!viewerUserId || !ownerUserId) {
    return false;
  }
  if (viewerUserId === ownerUserId) {
    return true;
  }

  const viewerActiveMemberships = state.group_members.filter(
    (m) => m.user_id === viewerUserId && m.left_at === null,
  );
  if (viewerActiveMemberships.length === 0) {
    return false;
  }

  for (const gmViewer of viewerActiveMemberships) {
    const gmOwner = state.group_members.find(
      (m) =>
        m.group_id === gmViewer.group_id &&
        m.user_id === ownerUserId &&
        m.left_at === null,
    );
    if (!gmOwner) continue;

    const hasOutstandingDirectDebt = state.rides.some((ride) => {
      if (
        ride.group_id !== gmViewer.group_id ||
        ride.status !== 'ACTIVE' ||
        ride.paid_by_member_id !== gmOwner.id
      ) {
        return false;
      }
      const share = state.ride_shares.find(
        (rs) =>
          rs.group_id === gmViewer.group_id &&
          rs.ride_id === ride.id &&
          rs.member_id === gmViewer.id,
      );
      if (!share || share.amount_paise <= 0) {
        return false;
      }
      const reservedOrConfirmed = state.settlement_allocations
        .filter(
          (sa) =>
            sa.group_id === gmViewer.group_id &&
            sa.ride_id === ride.id &&
            sa.debtor_member_id === gmViewer.id &&
            sa.creditor_member_id === gmOwner.id &&
            (sa.allocation_state === 'RESERVED' ||
              sa.allocation_state === 'CONFIRMED'),
        )
        .reduce((sum, sa) => sum + sa.amount_paise, 0);

      return share.amount_paise - reservedOrConfirmed > 0;
    });

    if (hasOutstandingDirectDebt) {
      return true;
    }
  }

  return false;
}

function saveState(state: MockDbState): void {
  memoryFallbackState = state;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    }
  } catch {
    // Ignore storage write errors
  }
}

export function resetMockSupabaseState(initial?: Partial<MockDbState>): MockDbState {
  const next: MockDbState = {
    ...createInitialState(),
    ...initial,
    group_messages: initial?.group_messages ? [...initial.group_messages] : [],
  };
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage clear errors
  }
  saveState(next);
  return next;
}

export function getMockSupabaseState(): MockDbState {
  return loadState();
}

function syncUserDisplayName(state: MockDbState, userId: string, newName: string): void {
  const userMemberIds = new Set<string>();
  for (const m of state.group_members) {
    if (m.user_id === userId) {
      userMemberIds.add(m.id);
      m.display_name = newName;
    }
  }
  for (const r of state.rides) {
    if (userMemberIds.has(r.paid_by_member_id)) {
      r.paid_by_name_snapshot = newName;
    }
  }
  for (const s of state.ride_shares) {
    if (userMemberIds.has(s.member_id)) {
      s.member_name_snapshot = newName;
    }
  }
  for (const le of state.ledger_entries) {
    if (userMemberIds.has(le.from_member_id)) {
      le.from_member_name_snapshot = newName;
    }
    if (userMemberIds.has(le.to_member_id)) {
      le.to_member_name_snapshot = newName;
    }
  }
  for (const st of state.settlements) {
    if (userMemberIds.has(st.payer_member_id)) {
      st.payer_name_snapshot = newName;
    }
    if (userMemberIds.has(st.recipient_member_id)) {
      st.recipient_name_snapshot = newName;
    }
  }
  for (const n of state.notifications) {
    if (userMemberIds.has(n.initiator_member_id)) {
      n.initiator_name_snapshot = newName;
    }
    if (userMemberIds.has(n.counterparty_member_id)) {
      n.counterparty_name_snapshot = newName;
    }
  }
}

function buildMockUser(profile: Database['public']['Tables']['profiles']['Row']): User {
  return {
    id: profile.id,
    app_metadata: { provider: 'phone', providers: ['phone'] },
    user_metadata: { display_name: profile.display_name },
    aud: 'authenticated',
    confirmation_sent_at: undefined,
    recovery_sent_at: undefined,
    email_change_sent_at: undefined,
    new_email: undefined,
    new_phone: undefined,
    invited_at: undefined,
    action_link: undefined,
    email: undefined,
    phone: profile.phone ?? '',
    created_at: profile.created_at,
    confirmed_at: profile.created_at,
    email_confirmed_at: undefined,
    phone_confirmed_at: profile.created_at,
    last_sign_in_at: new Date().toISOString(),
    role: 'authenticated',
    updated_at: profile.updated_at,
    identities: [
      {
        id: profile.id,
        user_id: profile.id,
        identity_id: profile.id,
        provider: 'phone',
        identity_data: { phone: profile.phone ?? '' },
        created_at: profile.created_at,
        last_sign_in_at: profile.created_at,
        updated_at: profile.updated_at,
      },
    ],
    is_anonymous: false,
  };
}

function buildMockSession(profile: Database['public']['Tables']['profiles']['Row']): Session {
  return {
    access_token: `mock-access-token-${profile.id}`,
    refresh_token: `mock-refresh-token-${profile.id}`,
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    token_type: 'bearer',
    user: buildMockUser(profile),
  };
}

interface QueryResult<T> {
  data: T;
  error: { message: string; code?: string } | null;
  status: number;
}

const TIMESTAMP_COLUMNS = new Set([
  'created_at',
  'updated_at',
  'joined_at',
  'left_at',
  'ride_at',
  'resolved_at',
  'expires_at',
  'revoked_at',
  'read_at',
]);

function compareMockValues(column: string, a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;

  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  const aStr = String(a);
  const bStr = String(b);

  if (TIMESTAMP_COLUMNS.has(column)) {
    const aMs = Date.parse(aStr);
    const bMs = Date.parse(bStr);
    if (!Number.isNaN(aMs) && !Number.isNaN(bMs) && aMs !== bMs) {
      return aMs < bMs ? -1 : 1;
    }
  }

  if (aStr < bStr) return -1;
  if (aStr > bStr) return 1;
  return 0;
}

function splitTopLevelPostgrestArgs(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      const part = expr.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parsePostgrestFilterNode<Row extends Record<string, unknown>>(
  rawNode: string,
): (row: Row) => boolean {
  const node = rawNode.trim();
  if (node.startsWith('and(') && node.endsWith(')')) {
    const children = splitTopLevelPostgrestArgs(node.slice(4, -1)).map(
      parsePostgrestFilterNode<Row>,
    );
    return (row) => children.every((fn) => fn(row));
  }
  if (node.startsWith('or(') && node.endsWith(')')) {
    const children = splitTopLevelPostgrestArgs(node.slice(3, -1)).map(
      parsePostgrestFilterNode<Row>,
    );
    return (row) => children.some((fn) => fn(row));
  }

  const firstDot = node.indexOf('.');
  const secondDot = firstDot >= 0 ? node.indexOf('.', firstDot + 1) : -1;
  if (firstDot <= 0 || secondDot <= firstDot + 1) {
    throw new Error(`Unsupported PostgREST filter expression: ${node}`);
  }

  const column = node.slice(0, firstDot);
  const operator = node.slice(firstDot + 1, secondDot);
  const rawValue = node.slice(secondDot + 1);

  switch (operator) {
    case 'eq':
      return (row) => compareMockValues(column, row[column], rawValue) === 0;
    case 'neq':
      return (row) => compareMockValues(column, row[column], rawValue) !== 0;
    case 'lt':
      return (row) => compareMockValues(column, row[column], rawValue) < 0;
    case 'lte':
      return (row) => compareMockValues(column, row[column], rawValue) <= 0;
    case 'gt':
      return (row) => compareMockValues(column, row[column], rawValue) > 0;
    case 'gte':
      return (row) => compareMockValues(column, row[column], rawValue) >= 0;
    case 'is':
      return (row) => {
        if (rawValue === 'null') return row[column] === null;
        if (rawValue === 'true') return row[column] === true;
        if (rawValue === 'false') return row[column] === false;
        return row[column] === rawValue;
      };
    default:
      throw new Error(`Unsupported PostgREST filter operator: ${operator}`);
  }
}

const GROUP_MESSAGES_ALLOWED_INSERT_COLS = new Set([
  'group_id',
  'body',
  'client_nonce',
]);

class MockQueryBuilder<Row extends Record<string, unknown>> {
  private readonly table: TableName;
  private readonly stateProvider: () => MockDbState;
  private filters: Array<(row: Row) => boolean> = [];
  private orderSpecs: Array<{ column: string; ascending: boolean }> = [];
  private limitCount: number | null = null;
  private operation: 'select' | 'update' | 'insert' | 'upsert' | 'delete' = 'select';
  private updatePayload: Partial<Row> | null = null;
  private insertPayload: Row[] | null = null;
  private upsertConflictCol = 'id';
  private expectSingle: 'none' | 'single' | 'maybeSingle' = 'none';

  constructor(table: TableName, stateProvider: () => MockDbState) {
    this.table = table;
    this.stateProvider = stateProvider;
  }

  select(): this {
    return this;
  }

  update(patch: Partial<Row>): this {
    this.operation = 'update';
    this.updatePayload = patch;
    return this;
  }

  insert(rows: Row | Row[]): this {
    this.operation = 'insert';
    this.insertPayload = Array.isArray(rows) ? rows : [rows];
    return this;
  }

  upsert(rows: Row | Row[], options?: { onConflict?: string }): this {
    this.operation = 'upsert';
    this.insertPayload = Array.isArray(rows) ? rows : [rows];
    this.upsertConflictCol = options?.onConflict ?? 'id';
    return this;
  }

  delete(): this {
    this.operation = 'delete';
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] === value);
    return this;
  }

  lt(column: string, value: unknown): this {
    this.filters.push((row) => compareMockValues(column, row[column], value) < 0);
    return this;
  }

  or(expression: string): this {
    const branches = splitTopLevelPostgrestArgs(expression).map(
      parsePostgrestFilterNode<Row>,
    );
    this.filters.push((row) => branches.some((fn) => fn(row)));
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.push((row) => row[column] === value);
    return this;
  }

  in(column: string, values: unknown[]): this {
    const set = new Set(values);
    this.filters.push((row) => set.has(row[column]));
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orderSpecs.push({
      column,
      ascending: options?.ascending ?? true,
    });
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  single(): Promise<QueryResult<Row | null>> {
    this.expectSingle = 'single';
    return this.execute() as Promise<QueryResult<Row | null>>;
  }

  maybeSingle(): Promise<QueryResult<Row | null>> {
    this.expectSingle = 'maybeSingle';
    return this.execute() as Promise<QueryResult<Row | null>>;
  }

  then<TResult1 = QueryResult<Row[]>, TResult2 = never>(
    onfulfilled?:
      | ((value: QueryResult<Row[]>) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return (this.execute() as Promise<QueryResult<Row[]>>).then(
      onfulfilled,
      onrejected,
    );
  }

  private getTableArray(state: MockDbState): Row[] {
    switch (this.table) {
      case 'profiles':
        return state.profiles as unknown as Row[];
      case 'groups':
        return state.groups as unknown as Row[];
      case 'group_members':
        return state.group_members as unknown as Row[];
      case 'group_invites':
        return state.group_invites as unknown as Row[];
      case 'group_messages':
        return state.group_messages as unknown as Row[];
      case 'rides':
        return state.rides as unknown as Row[];
      case 'ride_shares':
        return state.ride_shares as unknown as Row[];
      case 'ledger_entries':
        return state.ledger_entries as unknown as Row[];
      case 'settlements':
        return state.settlements as unknown as Row[];
      case 'settlement_allocations':
        return state.settlement_allocations as unknown as Row[];
      case 'notifications':
        return state.notifications as unknown as Row[];
      case 'refunds':
        return state.refunds as unknown as Row[];
      case 'refund_allocations':
        return state.refund_allocations as unknown as Row[];
      case 'user_payment_details':
        return state.user_payment_details as unknown as Row[];
    }
  }

  private async execute(): Promise<QueryResult<unknown>> {
    const state = this.stateProvider();
    const userId = state.currentUserId;
    const rows = this.getTableArray(state);

    // Enforce active group membership visibility (mirrors RLS)
    const activeGroupIds = new Set(
      userId
        ? state.group_members
            .filter((m) => m.user_id === userId && m.left_at === null)
            .map((m) => m.group_id)
        : [],
    );

    if (
      this.table === 'group_messages' &&
      (this.operation === 'update' ||
        this.operation === 'delete' ||
        this.operation === 'upsert')
    ) {
      return {
        data: null,
        error: {
          message:
            'group_messages is immutable in V1: UPDATE, DELETE, and UPSERT operations are forbidden.',
          code: '42501',
        },
        status: 403,
      };
    }

    if (this.operation === 'update' && this.updatePayload) {
      const updated: Row[] = [];
      for (const row of rows) {
        if (this.filters.every((fn) => fn(row))) {
          Object.assign(row, this.updatePayload, {
            updated_at: new Date().toISOString(),
          });
          if (
            this.table === 'profiles' &&
            typeof this.updatePayload.display_name === 'string' &&
            typeof row.id === 'string'
          ) {
            syncUserDisplayName(state, row.id, this.updatePayload.display_name);
          }
          updated.push({ ...row });
        }
      }
      saveState(state);
      return this.formatResult(updated);
    }

    if (this.operation === 'insert' && this.insertPayload) {
      if (this.table === 'group_messages') {
        if (!userId) {
          return {
            data: null,
            error: {
              message:
                'AUTH_REQUIRED: Authenticated user required to send group messages.',
              code: '42501',
            },
            status: 401,
          };
        }

        const staged: Database['public']['Tables']['group_messages']['Row'][] = [];
        for (const item of this.insertPayload) {
          for (const key of Object.keys(item)) {
            if (
              !GROUP_MESSAGES_ALLOWED_INSERT_COLS.has(key) &&
              item[key] !== undefined
            ) {
              return {
                data: null,
                error: {
                  message: 'permission denied for table group_messages',
                  code: '42501',
                },
                status: 403,
              };
            }
          }

          const groupId =
            typeof item.group_id === 'string' ? item.group_id.trim() : '';
          if (!groupId) {
            return {
              data: null,
              error: {
                message: 'GROUP_ID_REQUIRED',
                code: '23502',
              },
              status: 400,
            };
          }

          const activeMember = state.group_members.find(
            (m) =>
              m.group_id === groupId &&
              m.user_id === userId &&
              m.left_at === null,
          );
          if (!activeMember) {
            return {
              data: null,
              error: {
                message:
                  'NOT_ACTIVE_GROUP_MEMBER: Only active group members can send messages.',
                code: '42501',
              },
              status: 403,
            };
          }

          if (typeof item.body !== 'string') {
            return {
              data: null,
              error: {
                message: 'null value in column "body" violates not-null constraint',
                code: '23502',
              },
              status: 400,
            };
          }

          const trimmedBody = item.body.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
          if (trimmedBody.length < 1 || trimmedBody.length > 2000) {
            return {
              data: null,
              error: {
                message:
                  'new row for relation "group_messages" violates check constraint "group_messages_body_check"',
                code: '23514',
              },
              status: 400,
            };
          }

          const overrideName =
            typeof activeMember.display_name_override === 'string'
              ? activeMember.display_name_override.trim()
              : '';
          const baseName = activeMember.display_name.trim();
          const senderNameSnapshot =
            overrideName.length > 0 ? overrideName : baseName;

          const clientNonce =
            item.client_nonce === undefined || item.client_nonce === null
              ? null
              : String(item.client_nonce);

          if (clientNonce !== null) {
            const hasDuplicate =
              state.group_messages.some(
                (m) =>
                  m.group_id === groupId &&
                  m.sender_user_id === userId &&
                  m.client_nonce === clientNonce,
              ) ||
              staged.some(
                (m) =>
                  m.group_id === groupId &&
                  m.sender_user_id === userId &&
                  m.client_nonce === clientNonce,
              );
            if (hasDuplicate) {
              return {
                data: null,
                error: {
                  message:
                    'duplicate key value violates unique constraint "uq_group_messages_group_sender_nonce"',
                  code: '23505',
                },
                status: 409,
              };
            }
          }

          // Rate limit check: max 20 messages per sender per group per rolling minute (60 seconds).
          // Existing duplicate nonces take precedence above so idempotency recovery remains unblocked.
          const oneMinuteAgo = Date.now() - 60 * 1000;
          const recentCount = state.group_messages.filter(
            (m) =>
              m.group_id === groupId &&
              m.sender_user_id === userId &&
              new Date(m.created_at).getTime() >= oneMinuteAgo,
          ).length;

          if (recentCount >= 20) {
            return {
              data: null,
              error: {
                message:
                  'RATE_LIMIT_EXCEEDED: You have exceeded the message rate limit (max 20 messages per minute). Please wait before sending more.',
                code: 'P0429',
              },
              status: 429,
            };
          }

          staged.push({
            id: makeUuid(),
            group_id: groupId,
            sender_user_id: userId,
            sender_member_id: activeMember.id,
            sender_name_snapshot: senderNameSnapshot,
            body: trimmedBody,
            client_nonce: clientNonce,
            created_at: new Date().toISOString(),
          });
        }

        for (const row of staged) {
          state.group_messages.push(row);
        }
        saveState(state);
        return this.formatResult(
          staged.map((r) => ({ ...r }) as unknown as Row),
        );
      }

      const now = new Date().toISOString();
      const inserted = this.insertPayload.map((item) => ({
        created_at: now,
        updated_at: now,
        ...item,
      }));
      for (const item of inserted) {
        rows.push(item as Row);
      }
      saveState(state);
      return this.formatResult(inserted.map((r) => ({ ...r })));
    }

    if (this.operation === 'upsert' && this.insertPayload) {
      const now = new Date().toISOString();
      const upserted: Row[] = [];
      for (const item of this.insertPayload) {
        const key = this.upsertConflictCol;
        const existing = rows.find((r) => r[key] === item[key]);
        if (existing) {
          Object.assign(existing, item, { updated_at: now });
          upserted.push({ ...existing });
        } else {
          const next = {
            created_at: now,
            updated_at: now,
            ...item,
          } as Row;
          rows.push(next);
          upserted.push({ ...next });
        }
      }
      saveState(state);
      return this.formatResult(upserted);
    }

    if (this.operation === 'delete') {
      const removed: Row[] = [];
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i];
        if (this.filters.every((fn) => fn(row))) {
          removed.push({ ...row });
          rows.splice(i, 1);
        }
      }
      saveState(state);
      return this.formatResult(removed);
    }

    let result = rows.filter((row) => {
      if (this.table === 'user_payment_details') {
        return canAccessPaymentDetails(state, userId, String(row.user_id));
      }
      if (this.table === 'profiles') {
        return userId !== null && String(row.id) === userId;
      }
      if (this.table === 'groups') {
        return activeGroupIds.has(String(row.id));
      }
      if (
        this.table === 'group_members' ||
        this.table === 'group_invites' ||
        this.table === 'group_messages' ||
        this.table === 'rides' ||
        this.table === 'ride_shares' ||
        this.table === 'ledger_entries' ||
        this.table === 'settlements' ||
        this.table === 'settlement_allocations' ||
        this.table === 'refunds' ||
        this.table === 'refund_allocations' ||
        this.table === 'notifications'
      ) {
        return activeGroupIds.has(String(row.group_id));
      }
      return true;
    });

    result = result.filter((row) => this.filters.every((fn) => fn(row)));

    if (this.orderSpecs.length > 0) {
      result = [...result].sort((a, b) => {
        for (const { column, ascending } of this.orderSpecs) {
          const cmp = compareMockValues(column, a[column], b[column]);
          if (cmp !== 0) {
            return ascending ? cmp : -cmp;
          }
        }
        return 0;
      });
    }

    if (this.limitCount !== null) {
      result = result.slice(0, this.limitCount);
    }

    return this.formatResult(result.map((r) => ({ ...r })));
  }

  private formatResult(rows: Row[]): QueryResult<unknown> {
    if (this.expectSingle === 'single') {
      if (rows.length === 0) {
        return {
          data: null,
          error: { message: 'Row not found', code: 'PGRST116' },
          status: 406,
        };
      }
      return { data: rows[0], error: null, status: 200 };
    }
    if (this.expectSingle === 'maybeSingle') {
      return { data: rows[0] ?? null, error: null, status: 200 };
    }
    return { data: rows, error: null, status: 200 };
  }
}

function checkIdempotency(
  state: MockDbState,
  rpcName: string,
  key: string | undefined,
  args: Record<string, unknown>,
): { hit: true; response: unknown } | { hit: false; cacheKey: string | null; payloadHash: string } {
  if (!key) return { hit: false, cacheKey: null, payloadHash: '' };
  const cacheKey = `${rpcName}:${state.currentUserId ?? 'anon'}:${key}`;
  const payloadHash = JSON.stringify(args);
  const existing = state.idempotencyCache[cacheKey];
  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      throw new Error('IDEMPOTENCY_KEY_REUSED');
    }
    return { hit: true, response: existing.response };
  }
  return { hit: false, cacheKey, payloadHash };
}

function storeIdempotency(
  state: MockDbState,
  cacheKey: string | null,
  payloadHash: string,
  response: unknown,
): void {
  if (!cacheKey) return;
  state.idempotencyCache[cacheKey] = { payloadHash, response };
}

export function createMockSupabaseClient(): SupabaseClient<Database> {
  const listeners = new Set<
    (event: AuthChangeEvent, session: Session | null) => void
  >();

  const emitAuth = (event: AuthChangeEvent, session: Session | null) => {
    for (const cb of listeners) {
      try {
        cb(event, session);
      } catch {
        // Ignore subscriber errors
      }
    }
  };

  const getActiveProfile = (state: MockDbState) => {
    if (!state.currentUserId) return null;
    return state.profiles.find((p) => p.id === state.currentUserId) ?? null;
  };

  const auth = {
    async getSession() {
      const state = loadState();
      const profile = getActiveProfile(state);
      const session = profile ? buildMockSession(profile) : null;
      return { data: { session }, error: null };
    },

    onAuthStateChange(
      callback: (event: AuthChangeEvent, session: Session | null) => void,
    ) {
      listeners.add(callback);
      return {
        data: {
          subscription: {
            id: makeId('sub'),
            callback,
            unsubscribe: () => {
              listeners.delete(callback);
            },
          },
        },
      };
    },

    async signOut() {
      const state = loadState();
      state.currentUserId = null;
      saveState(state);
      emitAuth('SIGNED_OUT', null);
      return { error: null };
    },

    async getUserIdentities() {
      const state = loadState();
      const profile = getActiveProfile(state);
      const identities: UserIdentity[] = profile
        ? (buildMockUser(profile).identities ?? [])
        : [];
      return { data: { identities }, error: null };
    },

    async signInWithOAuth({ provider }: { provider: string }) {
      return {
        data: { provider, url: null },
        error: {
          message: 'Google OAuth sign-in requires a configured Supabase backend.',
        },
      };
    },

    async setSession() {
      return {
        data: { session: null, user: null },
        error: {
          message: 'Google OAuth sign-in requires a configured Supabase backend.',
        },
      };
    },

    async linkIdentity() {
      return {
        data: null,
        error: {
          message: 'Google OAuth linking requires a configured Supabase backend.',
        },
      };
    },
  };

  const from = (table: TableName) =>
    new MockQueryBuilder<Record<string, unknown>>(table, loadState);

  const rpc = async (
    fnName: string,
    args: Record<string, unknown> = {},
  ): Promise<{ data: unknown; error: { message: string; code?: string } | null }> => {
    const state = loadState();
    const userId = state.currentUserId;
    if (!userId) {
      return { data: null, error: { message: 'NOT_AUTHENTICATED' } };
    }
    const profile = state.profiles.find((p) => p.id === userId);
    if (!profile) {
      return { data: null, error: { message: 'PROFILE_NOT_FOUND' } };
    }

    const now = new Date().toISOString();

    try {
      const idemKey =
        typeof args.p_idempotency_key === 'string'
          ? args.p_idempotency_key
          : undefined;
      const idem = checkIdempotency(state, fnName, idemKey, args);
      if (idem.hit) {
        return { data: idem.response, error: null };
      }

      let response: unknown = null;

      switch (fnName) {
        case 'rpc_create_group': {
          const name = String(args.p_name ?? '').trim();
          const description =
            args.p_description != null ? String(args.p_description).trim() : null;
          if (name.length < 2 || name.length > 80) {
            return { data: null, error: { message: 'INVALID_GROUP_NAME' } };
          }
          if (description && description.length > 280) {
            return { data: null, error: { message: 'INVALID_GROUP_DESCRIPTION' } };
          }
          const groupId = makeId('grp');
          const memberId = makeId('mem');
          state.groups.push({
            id: groupId,
            name,
            description,
            created_by: userId,
            created_at: now,
            updated_at: now,
          });
          state.group_members.push({
            id: memberId,
            group_id: groupId,
            user_id: userId,
            display_name: profile.display_name,
            display_name_override: null,
            role: 'ADMIN',
            joined_at: now,
            left_at: null,
          });
          response = {
            group_id: groupId,
            member_id: memberId,
            role: 'ADMIN',
            status: 'CREATED',
          };
          break;
        }

        case 'rpc_create_group_invite': {
          const groupId = String(args.p_group_id ?? '');
          const actor = state.group_members.find(
            (m) => m.group_id === groupId && m.user_id === userId && m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (actor.role !== 'ADMIN') return { data: null, error: { message: 'NOT_ADMIN' } };

          const expiresInHours =
            typeof args.p_expires_in_hours === 'number' ? args.p_expires_in_hours : null;
          const maxUses =
            typeof args.p_max_uses === 'number' ? args.p_max_uses : null;
          const expiresAt = expiresInHours
            ? new Date(Date.now() + expiresInHours * 3600 * 1000).toISOString()
            : null;
          const inviteId = makeId('inv');
          const code = `BHARDE-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

          state.group_invites.push({
            id: inviteId,
            group_id: groupId,
            created_by_member_id: actor.id,
            invite_code_hash: code,
            plaintext_code: code,
            expires_at: expiresAt,
            revoked_at: null,
            max_uses: maxUses,
            use_count: 0,
            created_at: now,
          });

          response = {
            invite_id: inviteId,
            group_id: groupId,
            expires_at: expiresAt,
            max_uses: maxUses,
            status: 'CREATED',
            invite_code: code,
          };
          break;
        }

        case 'rpc_revoke_group_invite': {
          const groupId = String(args.p_group_id ?? '');
          const inviteId = String(args.p_invite_id ?? '');
          const actor = state.group_members.find(
            (m) => m.group_id === groupId && m.user_id === userId && m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (actor.role !== 'ADMIN') return { data: null, error: { message: 'NOT_ADMIN' } };

          const invite = state.group_invites.find(
            (i) => i.id === inviteId && i.group_id === groupId,
          );
          if (!invite) return { data: null, error: { message: 'INVITE_NOT_FOUND' } };

          const alreadyRevoked = invite.revoked_at !== null;
          if (!alreadyRevoked) {
            invite.revoked_at = now;
          }
          response = {
            invite_id: invite.id,
            group_id: groupId,
            status: alreadyRevoked ? 'ALREADY_REVOKED' : 'REVOKED',
          };
          break;
        }

        case 'rpc_join_group_with_invite': {
          const code = String(args.p_invite_code ?? '').trim();
          const override =
            args.p_display_name_override != null
              ? String(args.p_display_name_override).trim() || null
              : null;
          if (!code) return { data: null, error: { message: 'INVITE_CODE_REQUIRED' } };

          const invite = state.group_invites.find(
            (i) => i.plaintext_code === code || i.invite_code_hash === code,
          );
          if (!invite) return { data: null, error: { message: 'INVALID_INVITE_CODE' } };
          if (invite.revoked_at) return { data: null, error: { message: 'INVITE_REVOKED' } };
          if (invite.expires_at && new Date(invite.expires_at) <= new Date()) {
            return { data: null, error: { message: 'INVITE_EXPIRED' } };
          }
          if (invite.max_uses !== null && invite.use_count >= invite.max_uses) {
            return { data: null, error: { message: 'INVITE_MAX_USES_REACHED' } };
          }

          const existing = state.group_members.find(
            (m) =>
              m.group_id === invite.group_id &&
              m.user_id === userId &&
              m.left_at === null,
          );
          if (existing) {
            return { data: null, error: { message: 'ALREADY_ACTIVE_GROUP_MEMBER' } };
          }

          const memberId = makeId('mem');
          state.group_members.push({
            id: memberId,
            group_id: invite.group_id,
            user_id: userId,
            display_name: profile.display_name,
            display_name_override: override,
            role: 'MEMBER',
            joined_at: now,
            left_at: null,
          });
          invite.use_count += 1;
          response = {
            group_id: invite.group_id,
            member_id: memberId,
            role: 'MEMBER',
            status: 'JOINED',
          };
          break;
        }

        case 'rpc_leave_group': {
          const groupId = String(args.p_group_id ?? '');
          const actor = state.group_members.find(
            (m) => m.group_id === groupId && m.user_id === userId && m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };

          const activeMembers = state.group_members.filter(
            (m) => m.group_id === groupId && m.left_at === null,
          );
          const otherAdmins = activeMembers.filter(
            (m) => m.id !== actor.id && m.role === 'ADMIN',
          );
          if (actor.role === 'ADMIN' && activeMembers.length > 1 && otherAdmins.length === 0) {
            return { data: null, error: { message: 'LAST_ADMIN_CANNOT_LEAVE' } };
          }
          actor.left_at = now;
          response = {
            group_id: groupId,
            member_id: actor.id,
            status: 'LEFT',
          };
          break;
        }

        case 'rpc_remove_group_member': {
          const groupId = String(args.p_group_id ?? '');
          const targetId = String(args.p_target_member_id ?? '');
          const actor = state.group_members.find(
            (m) => m.group_id === groupId && m.user_id === userId && m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (actor.role !== 'ADMIN') return { data: null, error: { message: 'NOT_ADMIN' } };
          if (actor.id === targetId) return { data: null, error: { message: 'CANNOT_REMOVE_SELF' } };

          const target = state.group_members.find(
            (m) => m.id === targetId && m.group_id === groupId && m.left_at === null,
          );
          if (!target) {
            return { data: null, error: { message: 'TARGET_MEMBER_NOT_ACTIVE' } };
          }
          target.left_at = now;
          response = {
            group_id: groupId,
            member_id: target.id,
            status: 'REMOVED',
          };
          break;
        }

        case 'rpc_change_member_role': {
          const groupId = String(args.p_group_id ?? '');
          const targetId = String(args.p_target_member_id ?? '');
          const newRole = String(args.p_new_role ?? '');
          const actor = state.group_members.find(
            (m) => m.group_id === groupId && m.user_id === userId && m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (actor.role !== 'ADMIN') return { data: null, error: { message: 'NOT_ADMIN' } };

          const target = state.group_members.find(
            (m) => m.id === targetId && m.group_id === groupId && m.left_at === null,
          );
          if (!target) {
            return { data: null, error: { message: 'TARGET_MEMBER_NOT_ACTIVE' } };
          }
          if (target.role === 'ADMIN' && newRole === 'MEMBER') {
            const adminCount = state.group_members.filter(
              (m) => m.group_id === groupId && m.left_at === null && m.role === 'ADMIN',
            ).length;
            if (adminCount <= 1) {
              return { data: null, error: { message: 'CANNOT_DEMOTE_LAST_ADMIN' } };
            }
          }
          target.role = newRole;
          response = {
            group_id: groupId,
            member_id: target.id,
            role: newRole,
            status: 'ROLE_UPDATED',
          };
          break;
        }

        case 'rpc_create_ride': {
          const groupId = String(args.p_group_id ?? '');
          const paidByMemberId = String(args.p_paid_by_member_id ?? '');
          const description = String(args.p_description ?? '').trim();
          const rideAt = String(args.p_ride_at ?? now);
          const totalPaise = Number(args.p_total_paise ?? 0);
          const splitType = String(args.p_split_type ?? 'equal');
          const shares = (args.p_shares as Array<{ member_id: string; amount_paise: number }>) ?? [];

          const actor = state.group_members.find(
            (m) => m.group_id === groupId && m.user_id === userId && m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };

          const payer = state.group_members.find(
            (m) => m.id === paidByMemberId && m.group_id === groupId && m.left_at === null,
          );
          if (!payer) return { data: null, error: { message: 'PAYER_NOT_IN_GROUP' } };

          const rideId = makeId('ride');
          const payerName = payer.display_name_override || payer.display_name;

          state.rides.push({
            id: rideId,
            group_id: groupId,
            description,
            ride_at: rideAt,
            total_paise: totalPaise,
            paid_by_member_id: payer.id,
            paid_by_name_snapshot: payerName,
            created_by_member_id: actor.id,
            split_type: splitType,
            status: 'ACTIVE',
            cancelled_at: null,
            cancelled_by_member_id: null,
            idempotency_key: idemKey ?? makeId('idem'),
            created_at: now,
          });

          for (const share of shares) {
            const member = state.group_members.find(
              (m) => m.id === share.member_id && m.group_id === groupId && m.left_at === null,
            );
            if (!member) {
              return { data: null, error: { message: 'SHARE_MEMBER_NOT_ACTIVE' } };
            }
            const memberName = member.display_name_override || member.display_name;
            state.ride_shares.push({
              id: makeId('share'),
              group_id: groupId,
              ride_id: rideId,
              member_id: member.id,
              member_name_snapshot: memberName,
              amount_paise: share.amount_paise,
              created_at: now,
            });

            if (member.id !== payer.id) {
              state.ledger_entries.push({
                id: makeId('le'),
                event_id: `ride_post:${rideId}`,
                group_id: groupId,
                type: 'RIDE_CHARGE',
                from_member_id: member.id,
                from_member_name_snapshot: memberName,
                to_member_id: payer.id,
                to_member_name_snapshot: payerName,
                amount_paise: share.amount_paise,
                ride_id: rideId,
                settlement_id: null,
                refund_id: null,
                idempotency_key: `ride_charge:${rideId}:${member.id}`,
                created_at: now,
              });
            }
          }

          response = {
            ride_id: rideId,
            group_id: groupId,
            status: 'ACTIVE',
            total_paise: totalPaise,
          };
          break;
        }

        case 'rpc_cancel_ride': {
          const rideId = String(args.p_ride_id ?? '');
          const ride = state.rides.find((r) => r.id === rideId);
          if (!ride) return { data: null, error: { message: 'RIDE_NOT_FOUND' } };
          if (ride.status === 'CANCELLED') {
            return { data: null, error: { message: 'RIDE_ALREADY_CANCELLED' } };
          }
          const actor = state.group_members.find(
            (m) =>
              m.group_id === ride.group_id && m.user_id === userId && m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (
            actor.role !== 'ADMIN' &&
            actor.id !== ride.created_by_member_id &&
            actor.id !== ride.paid_by_member_id
          ) {
            return {
              data: null,
              error: { message: 'NOT_AUTHORIZED_TO_CANCEL_RIDE' },
            };
          }

          ride.status = 'CANCELLED';
          ride.cancelled_at = now;
          ride.cancelled_by_member_id = actor.id;

          const chargeEntries = state.ledger_entries.filter(
            (e) => e.ride_id === ride.id && e.type === 'RIDE_CHARGE',
          );
          for (const charge of chargeEntries) {
            state.ledger_entries.push({
              id: makeId('le'),
              event_id: `ride_cancel:${ride.id}`,
              group_id: ride.group_id,
              type: 'RIDE_REVERSAL',
              from_member_id: charge.to_member_id,
              from_member_name_snapshot: charge.to_member_name_snapshot,
              to_member_id: charge.from_member_id,
              to_member_name_snapshot: charge.from_member_name_snapshot,
              amount_paise: charge.amount_paise,
              ride_id: ride.id,
              settlement_id: null,
              refund_id: null,
              idempotency_key: `ride_reversal:${ride.id}:${charge.from_member_id}`,
              created_at: now,
            });
          }

          // Reject any pending settlements referencing this ride
          const impactedSettlementIds = new Set(
            state.settlement_allocations
              .filter((a) => a.ride_id === ride.id && a.allocation_state === 'RESERVED')
              .map((a) => a.settlement_id),
          );
          let rejectedCount = 0;
          for (const st of state.settlements) {
            if (impactedSettlementIds.has(st.id) && st.status === 'PENDING') {
              st.status = 'REJECTED';
              st.resolved_at = now;
              rejectedCount += 1;
              for (const alloc of state.settlement_allocations) {
                if (alloc.settlement_id === st.id) {
                  alloc.allocation_state = 'RELEASED';
                  alloc.updated_at = now;
                }
              }
              for (const notif of state.notifications) {
                if (notif.settlement_id === st.id) {
                  notif.status = 'REJECTED';
                  notif.resolved_at = now;
                }
              }
            }
          }

          response = {
            ride_id: ride.id,
            group_id: ride.group_id,
            status: 'CANCELLED',
            rejected_pending_settlements: rejectedCount,
          };
          break;
        }

        case 'rpc_report_payment': {
          const groupId = String(args.p_group_id ?? '');
          const recipientMemberId = String(args.p_recipient_member_id ?? '');
          const amountPaise = Number(args.p_amount_paise ?? 0);
          const paymentMethod = String(args.p_payment_method ?? 'CASH');
          const note = args.p_note != null ? String(args.p_note) : null;
          const allocations =
            (args.p_allocations as Array<{
              ride_id: string;
              debtor_member_id: string;
              creditor_member_id: string;
              amount_paise: number;
            }>) ?? [];

          const actor = state.group_members.find(
            (m) => m.group_id === groupId && m.user_id === userId && m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (actor.id === recipientMemberId) {
            return { data: null, error: { message: 'CANNOT_PAY_SELF' } };
          }
          const recipient = state.group_members.find(
            (m) => m.id === recipientMemberId && m.group_id === groupId && m.left_at === null,
          );
          if (!recipient) {
            return { data: null, error: { message: 'RECIPIENT_NOT_ACTIVE_MEMBER' } };
          }

          const recipientPaymentDetails = state.user_payment_details.find(
            (d) => d.user_id === recipient.user_id,
          );
          const upiSnapshot =
            paymentMethod === 'MANUAL_UPI'
              ? recipientPaymentDetails?.upi_id ?? null
              : null;
          const qrSnapshot =
            paymentMethod === 'MANUAL_UPI'
              ? recipientPaymentDetails?.upi_qr_path ?? null
              : null;

          const settlementId = makeId('settle');
          const payerName = actor.display_name_override || actor.display_name;
          const recipientName = recipient.display_name_override || recipient.display_name;

          state.settlements.push({
            id: settlementId,
            group_id: groupId,
            payer_member_id: actor.id,
            payer_name_snapshot: payerName,
            recipient_member_id: recipient.id,
            recipient_name_snapshot: recipientName,
            reported_by_member_id: actor.id,
            amount_paise: amountPaise,
            payment_method: paymentMethod,
            note,
            recipient_upi_id_snapshot: upiSnapshot,
            recipient_qr_path_snapshot: qrSnapshot,
            status: 'PENDING',
            request_idempotency_key: idemKey ?? makeId('req'),
            confirmation_idempotency_key: `pending:${settlementId}`,
            created_at: now,
            resolved_at: null,
          });

          for (const alloc of allocations) {
            state.settlement_allocations.push({
              id: makeId('salloc'),
              settlement_id: settlementId,
              group_id: groupId,
              ride_id: alloc.ride_id,
              debtor_member_id: alloc.debtor_member_id,
              creditor_member_id: alloc.creditor_member_id,
              amount_paise: alloc.amount_paise,
              allocation_state: 'RESERVED',
              created_at: now,
              updated_at: now,
            });
          }

          state.notifications.push({
            id: makeId('notif'),
            group_id: groupId,
            settlement_id: settlementId,
            refund_id: null,
            notification_type: 'PAYMENT_REPORTED',
            initiator_member_id: actor.id,
            initiator_name_snapshot: payerName,
            counterparty_member_id: recipient.id,
            counterparty_name_snapshot: recipientName,
            notification_recipient_member_id: recipient.id,
            recipient_user_id: recipient.user_id,
            amount_paise: amountPaise,
            payment_method: paymentMethod,
            note,
            status: 'PENDING',
            is_read: false,
            read_at: null,
            created_at: now,
            resolved_at: null,
          });

          response = {
            settlement_id: settlementId,
            group_id: groupId,
            status: 'PENDING',
            amount_paise: amountPaise,
            recipient_upi_id_snapshot: upiSnapshot,
            recipient_qr_path_snapshot: qrSnapshot,
          };
          break;
        }

        case 'rpc_confirm_payment': {
          const settlementId = String(args.p_settlement_id ?? '');
          const settlement = state.settlements.find((s) => s.id === settlementId);
          if (!settlement) {
            return { data: null, error: { message: 'SETTLEMENT_NOT_FOUND' } };
          }
          const actor = state.group_members.find(
            (m) =>
              m.group_id === settlement.group_id &&
              m.user_id === userId &&
              m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (actor.id !== settlement.recipient_member_id) {
            return { data: null, error: { message: 'CONFIRMER_MUST_BE_RECIPIENT' } };
          }
          if (settlement.status !== 'PENDING') {
            return { data: null, error: { message: 'SETTLEMENT_NOT_PENDING' } };
          }

          settlement.status = 'CONFIRMED';
          settlement.resolved_at = now;
          settlement.confirmation_idempotency_key = idemKey ?? makeId('conf');

          for (const alloc of state.settlement_allocations) {
            if (alloc.settlement_id === settlement.id) {
              alloc.allocation_state = 'CONFIRMED';
              alloc.updated_at = now;
            }
          }

          state.ledger_entries.push({
            id: makeId('le'),
            event_id: `settlement_confirm:${settlement.id}`,
            group_id: settlement.group_id,
            type: 'SETTLEMENT_CONFIRMED',
            from_member_id: settlement.payer_member_id,
            from_member_name_snapshot: settlement.payer_name_snapshot,
            to_member_id: settlement.recipient_member_id,
            to_member_name_snapshot: settlement.recipient_name_snapshot,
            amount_paise: settlement.amount_paise,
            ride_id: null,
            settlement_id: settlement.id,
            refund_id: null,
            idempotency_key: `confirm:${settlement.id}`,
            created_at: now,
          });

          for (const notif of state.notifications) {
            if (notif.settlement_id === settlement.id) {
              notif.status = 'CONFIRMED';
              notif.resolved_at = now;
            }
          }

          response = {
            settlement_id: settlement.id,
            group_id: settlement.group_id,
            status: 'CONFIRMED',
            amount_paise: settlement.amount_paise,
          };
          break;
        }

        case 'rpc_reject_payment': {
          const settlementId = String(args.p_settlement_id ?? '');
          const settlement = state.settlements.find((s) => s.id === settlementId);
          if (!settlement) {
            return { data: null, error: { message: 'SETTLEMENT_NOT_FOUND' } };
          }
          const actor = state.group_members.find(
            (m) =>
              m.group_id === settlement.group_id &&
              m.user_id === userId &&
              m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (actor.id !== settlement.recipient_member_id) {
            return { data: null, error: { message: 'REJECTER_MUST_BE_RECIPIENT' } };
          }
          if (settlement.status !== 'PENDING') {
            return { data: null, error: { message: 'SETTLEMENT_NOT_PENDING' } };
          }

          settlement.status = 'REJECTED';
          settlement.resolved_at = now;

          for (const alloc of state.settlement_allocations) {
            if (alloc.settlement_id === settlement.id) {
              alloc.allocation_state = 'RELEASED';
              alloc.updated_at = now;
            }
          }

          for (const notif of state.notifications) {
            if (notif.settlement_id === settlement.id) {
              notif.status = 'REJECTED';
              notif.resolved_at = now;
            }
          }

          response = {
            settlement_id: settlement.id,
            group_id: settlement.group_id,
            status: 'REJECTED',
            amount_paise: settlement.amount_paise,
          };
          break;
        }

        case 'rpc_report_refund': {
          const originalSettlementId = String(args.p_original_settlement_id ?? '');
          const amountPaise = Number(args.p_amount_paise);
          const cleanNote = args.p_note ? String(args.p_note).trim() || null : null;
          const idempotencyKey = String(args.p_idempotency_key ?? 'ref-key');
          const allocations =
            (args.p_allocations as Array<{
              ride_id: string;
              debtor_member_id: string;
              creditor_member_id: string;
              amount_paise: number;
            }>) ?? [];

          const settlement = state.settlements.find((s) => s.id === originalSettlementId);
          if (!settlement) {
            return { data: null, error: { message: 'ORIGINAL_SETTLEMENT_NOT_FOUND' } };
          }
          const actor = state.group_members.find(
            (m) =>
              m.group_id === settlement.group_id &&
              m.user_id === userId &&
              m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (settlement.status !== 'CONFIRMED') {
            return { data: null, error: { message: 'ORIGINAL_SETTLEMENT_NOT_CONFIRMED' } };
          }
          if (actor.id !== settlement.recipient_member_id) {
            return { data: null, error: { message: 'REFUNDER_MUST_BE_ORIGINAL_RECIPIENT' } };
          }
          const receiver = state.group_members.find(
            (m) => m.id === settlement.payer_member_id && m.group_id === settlement.group_id,
          );
          if (!receiver) {
            return { data: null, error: { message: 'RECEIVING_MEMBER_NOT_FOUND' } };
          }
          if (receiver.left_at !== null) {
            return { data: null, error: { message: 'RECEIVING_MEMBER_NOT_ACTIVE' } };
          }

          for (const alloc of allocations) {
            if (
              alloc.debtor_member_id !== settlement.payer_member_id ||
              alloc.creditor_member_id !== settlement.recipient_member_id
            ) {
              return { data: null, error: { message: 'REFUND_ALLOCATION_PARTY_MISMATCH' } };
            }
            const ride = state.rides.find(
              (r) => r.id === alloc.ride_id && r.group_id === settlement.group_id,
            );
            if (!ride) return { data: null, error: { message: 'RIDE_NOT_FOUND' } };
            if (ride.status !== 'CANCELLED') {
              return { data: null, error: { message: 'RIDE_NOT_CANCELLED' } };
            }
            const sourceAlloc = state.settlement_allocations.find(
              (sa) =>
                sa.settlement_id === originalSettlementId &&
                sa.ride_id === alloc.ride_id &&
                sa.debtor_member_id === alloc.debtor_member_id &&
                sa.creditor_member_id === alloc.creditor_member_id &&
                sa.allocation_state === 'CONFIRMED',
            );
            if (!sourceAlloc) {
              return { data: null, error: { message: 'SOURCE_ALLOCATION_NOT_FOUND' } };
            }
            const usedPaise = state.refund_allocations
              .filter(
                (ra) =>
                  ra.settlement_id === originalSettlementId &&
                  ra.ride_id === alloc.ride_id &&
                  ra.debtor_member_id === alloc.debtor_member_id &&
                  ra.creditor_member_id === alloc.creditor_member_id &&
                  (ra.allocation_state === 'RESERVED' || ra.allocation_state === 'CONFIRMED'),
              )
              .reduce((sum, ra) => sum + Number(ra.amount_paise), 0);
            if (sourceAlloc.amount_paise - usedPaise < alloc.amount_paise) {
              return { data: null, error: { message: 'INSUFFICIENT_REFUND_CAPACITY' } };
            }
          }

          const refundId = makeId('ref');
          state.refunds.push({
            id: refundId,
            group_id: settlement.group_id,
            original_settlement_id: originalSettlementId,
            refunding_member_id: settlement.recipient_member_id,
            refunding_name_snapshot: settlement.recipient_name_snapshot,
            receiving_member_id: settlement.payer_member_id,
            receiving_name_snapshot: settlement.payer_name_snapshot,
            reported_by_member_id: actor.id,
            amount_paise: amountPaise,
            status: 'PENDING',
            note: cleanNote,
            request_idempotency_key: `req:${idempotencyKey}`,
            confirmation_idempotency_key: `pending:${refundId}`,
            created_at: now,
            resolved_at: null,
          });

          for (const alloc of allocations) {
            state.refund_allocations.push({
              id: makeId('ra'),
              refund_id: refundId,
              settlement_id: originalSettlementId,
              group_id: settlement.group_id,
              ride_id: alloc.ride_id,
              debtor_member_id: alloc.debtor_member_id,
              creditor_member_id: alloc.creditor_member_id,
              amount_paise: alloc.amount_paise,
              allocation_state: 'RESERVED',
              created_at: now,
              updated_at: now,
            });
          }

          state.notifications.push({
            id: makeId('notif'),
            group_id: settlement.group_id,
            recipient_user_id: receiver.user_id,
            notification_type: 'REFUND_CONFIRMATION_REQUESTED',
            settlement_id: null,
            refund_id: refundId,
            initiator_member_id: settlement.recipient_member_id,
            initiator_name_snapshot: settlement.recipient_name_snapshot,
            counterparty_member_id: settlement.payer_member_id,
            counterparty_name_snapshot: settlement.payer_name_snapshot,
            notification_recipient_member_id: settlement.payer_member_id,
            amount_paise: amountPaise,
            payment_method: null,
            note: cleanNote,
            status: 'PENDING_CONFIRMATION',
            is_read: false,
            read_at: null,
            created_at: now,
            resolved_at: null,
          });

          response = {
            refund_id: refundId,
            original_settlement_id: originalSettlementId,
            group_id: settlement.group_id,
            status: 'PENDING',
            amount_paise: amountPaise,
          };
          break;
        }

        case 'rpc_confirm_refund': {
          const refundId = String(args.p_refund_id ?? '');
          const refund = state.refunds.find((r) => r.id === refundId);
          if (!refund) {
            return { data: null, error: { message: 'REFUND_NOT_FOUND' } };
          }
          const actor = state.group_members.find(
            (m) =>
              m.group_id === refund.group_id &&
              m.user_id === userId &&
              m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (refund.status !== 'PENDING') {
            return { data: null, error: { message: 'REFUND_NOT_PENDING' } };
          }
          if (actor.id !== refund.receiving_member_id) {
            return { data: null, error: { message: 'CONFIRMER_MUST_BE_REFUND_RECEIVER' } };
          }

          refund.status = 'CONFIRMED';
          refund.resolved_at = now;
          for (const ra of state.refund_allocations) {
            if (ra.refund_id === refund.id && ra.allocation_state === 'RESERVED') {
              ra.allocation_state = 'CONFIRMED';
              ra.updated_at = now;
            }
          }

          state.ledger_entries.push({
            id: makeId('le'),
            event_id: `settlement_refunded:${refund.id}`,
            group_id: refund.group_id,
            type: 'SETTLEMENT_REFUNDED',
            from_member_id: refund.refunding_member_id,
            from_member_name_snapshot: refund.refunding_name_snapshot,
            to_member_id: refund.receiving_member_id,
            to_member_name_snapshot: refund.receiving_name_snapshot,
            amount_paise: refund.amount_paise,
            ride_id: null,
            settlement_id: null,
            refund_id: refund.id,
            idempotency_key: `settlement_refunded:${refund.id}`,
            created_at: now,
          });

          const refunderMember = state.group_members.find(
            (m) => m.id === refund.refunding_member_id,
          );
          if (refunderMember) {
            state.notifications.push({
              id: makeId('notif'),
              group_id: refund.group_id,
              recipient_user_id: refunderMember.user_id,
              notification_type: 'REFUND_CONFIRMED',
              settlement_id: null,
              refund_id: refund.id,
              initiator_member_id: refund.refunding_member_id,
              initiator_name_snapshot: refund.refunding_name_snapshot,
              counterparty_member_id: refund.receiving_member_id,
              counterparty_name_snapshot: refund.receiving_name_snapshot,
              notification_recipient_member_id: refund.refunding_member_id,
              amount_paise: refund.amount_paise,
              payment_method: null,
              note: refund.note,
              status: 'CONFIRMED',
              is_read: false,
              read_at: null,
              created_at: now,
              resolved_at: now,
            });
          }

          response = {
            refund_id: refund.id,
            group_id: refund.group_id,
            status: 'CONFIRMED',
            amount_paise: refund.amount_paise,
          };
          break;
        }

        case 'rpc_reject_refund': {
          const refundId = String(args.p_refund_id ?? '');
          const cleanNote = args.p_note ? String(args.p_note).trim() || null : null;
          const refund = state.refunds.find((r) => r.id === refundId);
          if (!refund) {
            return { data: null, error: { message: 'REFUND_NOT_FOUND' } };
          }
          const actor = state.group_members.find(
            (m) =>
              m.group_id === refund.group_id &&
              m.user_id === userId &&
              m.left_at === null,
          );
          if (!actor) return { data: null, error: { message: 'NOT_GROUP_MEMBER' } };
          if (refund.status !== 'PENDING') {
            return { data: null, error: { message: 'REFUND_NOT_PENDING' } };
          }
          if (actor.id !== refund.receiving_member_id) {
            return { data: null, error: { message: 'REJECTER_MUST_BE_REFUND_RECEIVER' } };
          }

          refund.status = 'REJECTED';
          refund.resolved_at = now;
          for (const ra of state.refund_allocations) {
            if (ra.refund_id === refund.id && ra.allocation_state === 'RESERVED') {
              ra.allocation_state = 'RELEASED';
              ra.updated_at = now;
            }
          }

          const refunderMember = state.group_members.find(
            (m) => m.id === refund.refunding_member_id,
          );
          if (refunderMember) {
            state.notifications.push({
              id: makeId('notif'),
              group_id: refund.group_id,
              recipient_user_id: refunderMember.user_id,
              notification_type: 'REFUND_REJECTED',
              settlement_id: null,
              refund_id: refund.id,
              initiator_member_id: refund.refunding_member_id,
              initiator_name_snapshot: refund.refunding_name_snapshot,
              counterparty_member_id: refund.receiving_member_id,
              counterparty_name_snapshot: refund.receiving_name_snapshot,
              notification_recipient_member_id: refund.refunding_member_id,
              amount_paise: refund.amount_paise,
              payment_method: null,
              note: cleanNote ?? refund.note,
              status: 'REJECTED',
              is_read: false,
              read_at: null,
              created_at: now,
              resolved_at: now,
            });
          }

          response = {
            refund_id: refund.id,
            group_id: refund.group_id,
            status: 'REJECTED',
            amount_paise: refund.amount_paise,
          };
          break;
        }

        default:
          return { data: null, error: { message: `Unsupported RPC: ${fnName}` } };
      }

      storeIdempotency(state, idem.cacheKey, idem.payloadHash, response);
      saveState(state);
      return { data: response, error: null };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { data: null, error: { message } };
    }
  };

  const storage = {
    from(bucket: string) {
      return {
        async upload(path: string, file: Blob, options?: { contentType?: string }) {
          const state = loadState();
          if (!state.currentUserId || bucket !== 'upi-qr-codes') {
            return { data: null, error: { message: 'STORAGE_FORBIDDEN' } };
          }
          if (
            !path.startsWith(`${state.currentUserId}/`) ||
            path.includes('..') ||
            !/^[0-9a-f-]+\/[a-zA-Z0-9._-]+\.(png|jpg|jpeg)$/i.test(path)
          ) {
            return { data: null, error: { message: 'STORAGE_FORBIDDEN' } };
          }
          if (!file || file.size <= 0 || file.size > 2097152) {
            return { data: null, error: { message: 'PAYLOAD_TOO_LARGE' } };
          }
          const effectiveMime = (options?.contentType || file.type || '').trim().toLowerCase();
          if (
            effectiveMime &&
            effectiveMime !== 'image/png' &&
            effectiveMime !== 'image/jpeg' &&
            effectiveMime !== 'image/jpg'
          ) {
            return { data: null, error: { message: 'INVALID_MIME_TYPE' } };
          }
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            let binary = '';
            for (const b of bytes) {
              binary += String.fromCharCode(b);
            }
            const mime =
              effectiveMime === 'image/jpg'
                ? 'image/jpeg'
                : effectiveMime || 'image/png';
            const dataUrl = `data:${mime};base64,${btoa(binary)}`;
            state.upiQrDataUrls[path] = dataUrl;
            saveState(state);
            return { data: { path }, error: null };
          } catch {
            return { data: null, error: { message: 'UPLOAD_FAILED' } };
          }
        },
        async remove(paths: string[]) {
          const state = loadState();
          if (!state.currentUserId || bucket !== 'upi-qr-codes') {
            return { data: null, error: { message: 'STORAGE_FORBIDDEN' } };
          }
          for (const p of paths) {
            if (p.startsWith(`${state.currentUserId}/`)) {
              delete state.upiQrDataUrls[p];
            }
          }
          saveState(state);
          return { data: [], error: null };
        },
        async createSignedUrl(path: string, expiresIn?: number) {
          const state = loadState();
          const userId = state.currentUserId;
          if (!userId || bucket !== 'upi-qr-codes') {
            return { data: null, error: { message: 'STORAGE_FORBIDDEN' } };
          }
          if (expiresIn !== undefined && (expiresIn <= 0 || expiresIn > 3600)) {
            return { data: null, error: { message: 'INVALID_EXPIRY' } };
          }
          const ownerId = path.split('/')[0];
          const canRead = canAccessPaymentDetails(state, userId, ownerId);
          if (!canRead) {
            return { data: null, error: { message: 'STORAGE_FORBIDDEN' } };
          }
          const signedUrl = state.upiQrDataUrls[path];
          if (!signedUrl) {
            return { data: null, error: { message: 'OBJECT_NOT_FOUND' } };
          }
          return { data: { signedUrl }, error: null };
        },
      };
    },
  };

  const channels = new Set<unknown>();

  const channel = () => {
    let closed = false;
    const mockChannel = {
      on() {
        return mockChannel;
      },
      subscribe(callback?: (status: string, err?: Error) => void) {
        channels.add(mockChannel);
        if (callback) {
          queueMicrotask(() => {
            if (!closed) {
              callback(
                'CHANNEL_ERROR',
                new Error(
                  'Realtime subscriptions require a configured Supabase backend.',
                ),
              );
            }
          });
        }
        return mockChannel;
      },
      async unsubscribe() {
        closed = true;
        channels.delete(mockChannel);
        return 'ok';
      },
    };
    return mockChannel;
  };

  const removeChannel = async (ch: unknown) => {
    if (
      ch &&
      typeof ch === 'object' &&
      'unsubscribe' in ch &&
      typeof (ch as { unsubscribe?: unknown }).unsubscribe === 'function'
    ) {
      await (ch as { unsubscribe: () => Promise<unknown> }).unsubscribe();
    }
    channels.delete(ch);
    return 'ok';
  };

  return {
    auth,
    from,
    rpc,
    storage,
    channel,
    removeChannel,
  } as unknown as SupabaseClient<Database>;
}
