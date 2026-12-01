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

interface MockDbState {
  currentUserId: string | null;
  usersByPhone: Record<string, string>;
  profiles: Database['public']['Tables']['profiles']['Row'][];
  groups: Database['public']['Tables']['groups']['Row'][];
  group_members: Database['public']['Tables']['group_members']['Row'][];
  group_invites: StoredInvite[];
  rides: Database['public']['Tables']['rides']['Row'][];
  ride_shares: Database['public']['Tables']['ride_shares']['Row'][];
  ledger_entries: Database['public']['Tables']['ledger_entries']['Row'][];
  settlements: Database['public']['Tables']['settlements']['Row'][];
  settlement_allocations: Database['public']['Tables']['settlement_allocations']['Row'][];
  notifications: Database['public']['Tables']['notifications']['Row'][];
  refunds: Database['public']['Tables']['refunds']['Row'][];
  refund_allocations: Database['public']['Tables']['refund_allocations']['Row'][];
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

function createInitialState(): MockDbState {
  return {
    currentUserId: null,
    usersByPhone: {},
    profiles: [],
    groups: [],
    group_members: [],
    group_invites: [],
    rides: [],
    ride_shares: [],
    ledger_entries: [],
    settlements: [],
    settlement_allocations: [],
    notifications: [],
    refunds: [],
    refund_allocations: [],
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
        const parsed = JSON.parse(raw) as MockDbState;
        memoryFallbackState = parsed;
        return parsed;
      }
    }
  } catch {
    // Ignore storage read errors
  }
  const initial = createInitialState();
  memoryFallbackState = initial;
  return initial;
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

function seedDemoDataForUser(state: MockDbState, userId: string, displayName: string): void {
  const alreadyHasGroups = state.group_members.some(
    (m) => m.user_id === userId && m.left_at === null,
  );
  if (alreadyHasGroups) return;

  const now = new Date().toISOString();
  const cfTime = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const dcTime = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const cfGroupId = makeId('grp');
  const dcGroupId = makeId('grp');
  const poolGroupId = makeId('grp');

  const userCfMemberId = makeId('mem');
  const meeraId = makeId('mem');
  const aaravId = makeId('mem');
  const kabirId = makeId('mem');
  const priyaId = makeId('mem');

  const userDcMemberId = makeId('mem');
  const rohanId = makeId('mem');
  const ananyaId = makeId('mem');

  const vikramId = makeId('mem');

  const meeraUserId = makeId('usr');
  const aaravUserId = makeId('usr');
  const kabirUserId = makeId('usr');
  const priyaUserId = makeId('usr');
  const rohanUserId = makeId('usr');
  const ananyaUserId = makeId('usr');
  const vikramUserId = makeId('usr');

  const peerProfiles: Array<[string, string]> = [
    [meeraUserId, 'Meera'],
    [aaravUserId, 'Aarav'],
    [kabirUserId, 'Kabir'],
    [priyaUserId, 'Priya'],
    [rohanUserId, 'Rohan'],
    [ananyaUserId, 'Ananya'],
    [vikramUserId, 'Vikram'],
  ];
  for (const [id, name] of peerProfiles) {
    if (!state.profiles.some((p) => p.id === id)) {
      state.profiles.push({
        id,
        display_name: name,
        phone: null,
        avatar_url: null,
        created_at: now,
        updated_at: now,
      });
    }
  }

  state.groups.push(
    {
      id: cfGroupId,
      name: 'College Friends',
      description: 'Daily station-to-campus auto pool',
      created_by: userId,
      created_at: cfTime,
      updated_at: cfTime,
    },
    {
      id: dcGroupId,
      name: 'Daily Commute',
      description: 'Weekday morning metro feeder rides',
      created_by: rohanUserId,
      created_at: dcTime,
      updated_at: dcTime,
    },
    {
      id: poolGroupId,
      name: 'Weekend Auto Pool',
      description: 'Market and mall shared rides',
      created_by: vikramUserId,
      created_at: dcTime,
      updated_at: dcTime,
    },
  );

  state.group_members.push(
    {
      id: userCfMemberId,
      group_id: cfGroupId,
      user_id: userId,
      display_name: displayName,
      display_name_override: null,
      role: 'ADMIN',
      joined_at: cfTime,
      left_at: null,
    },
    {
      id: meeraId,
      group_id: cfGroupId,
      user_id: meeraUserId,
      display_name: 'Meera',
      display_name_override: null,
      role: 'MEMBER',
      joined_at: cfTime,
      left_at: null,
    },
    {
      id: aaravId,
      group_id: cfGroupId,
      user_id: aaravUserId,
      display_name: 'Aarav',
      display_name_override: null,
      role: 'MEMBER',
      joined_at: cfTime,
      left_at: null,
    },
    {
      id: kabirId,
      group_id: cfGroupId,
      user_id: kabirUserId,
      display_name: 'Kabir',
      display_name_override: null,
      role: 'MEMBER',
      joined_at: cfTime,
      left_at: null,
    },
    {
      id: priyaId,
      group_id: cfGroupId,
      user_id: priyaUserId,
      display_name: 'Priya',
      display_name_override: null,
      role: 'MEMBER',
      joined_at: cfTime,
      left_at: null,
    },
    {
      id: userDcMemberId,
      group_id: dcGroupId,
      user_id: userId,
      display_name: displayName,
      display_name_override: null,
      role: 'MEMBER',
      joined_at: dcTime,
      left_at: null,
    },
    {
      id: rohanId,
      group_id: dcGroupId,
      user_id: rohanUserId,
      display_name: 'Rohan',
      display_name_override: null,
      role: 'ADMIN',
      joined_at: dcTime,
      left_at: null,
    },
    {
      id: ananyaId,
      group_id: dcGroupId,
      user_id: ananyaUserId,
      display_name: 'Ananya',
      display_name_override: null,
      role: 'MEMBER',
      joined_at: dcTime,
      left_at: null,
    },
    {
      id: vikramId,
      group_id: poolGroupId,
      user_id: vikramUserId,
      display_name: 'Vikram',
      display_name_override: null,
      role: 'ADMIN',
      joined_at: dcTime,
      left_at: null,
    },
  );

  // Sample invite for joining Weekend Auto Pool
  state.group_invites.push({
    id: makeId('inv'),
    group_id: poolGroupId,
    created_by_member_id: vikramId,
    invite_code_hash: 'WEEKEND1',
    plaintext_code: 'WEEKEND1',
    expires_at: null,
    revoked_at: null,
    max_uses: 50,
    use_count: 0,
    created_at: dcTime,
  });

  // College Friends Ride 1: ₹120 paid by user, split 4 ways (₹30 each)
  const cfRideId = makeId('ride');
  state.rides.push({
    id: cfRideId,
    group_id: cfGroupId,
    description: 'Station to Campus Gate',
    ride_at: cfTime,
    total_paise: 12000,
    paid_by_member_id: userCfMemberId,
    paid_by_name_snapshot: displayName,
    created_by_member_id: userCfMemberId,
    split_type: 'equal',
    status: 'ACTIVE',
    cancelled_at: null,
    cancelled_by_member_id: null,
    idempotency_key: makeId('idem'),
    created_at: cfTime,
  });

  state.ride_shares.push(
    {
      id: makeId('share'),
      group_id: cfGroupId,
      ride_id: cfRideId,
      member_id: userCfMemberId,
      member_name_snapshot: displayName,
      amount_paise: 3000,
      created_at: cfTime,
    },
    {
      id: makeId('share'),
      group_id: cfGroupId,
      ride_id: cfRideId,
      member_id: meeraId,
      member_name_snapshot: 'Meera',
      amount_paise: 3000,
      created_at: cfTime,
    },
    {
      id: makeId('share'),
      group_id: cfGroupId,
      ride_id: cfRideId,
      member_id: aaravId,
      member_name_snapshot: 'Aarav',
      amount_paise: 3000,
      created_at: cfTime,
    },
    {
      id: makeId('share'),
      group_id: cfGroupId,
      ride_id: cfRideId,
      member_id: kabirId,
      member_name_snapshot: 'Kabir',
      amount_paise: 3000,
      created_at: cfTime,
    },
  );

  state.ledger_entries.push(
    {
      id: makeId('le'),
      event_id: `ride_post:${cfRideId}`,
      group_id: cfGroupId,
      type: 'RIDE_CHARGE',
      from_member_id: meeraId,
      from_member_name_snapshot: 'Meera',
      to_member_id: userCfMemberId,
      to_member_name_snapshot: displayName,
      amount_paise: 3000,
      ride_id: cfRideId,
      settlement_id: null,
      refund_id: null,
      idempotency_key: `ride_charge:${cfRideId}:${meeraId}`,
      created_at: cfTime,
    },
    {
      id: makeId('le'),
      event_id: `ride_post:${cfRideId}`,
      group_id: cfGroupId,
      type: 'RIDE_CHARGE',
      from_member_id: aaravId,
      from_member_name_snapshot: 'Aarav',
      to_member_id: userCfMemberId,
      to_member_name_snapshot: displayName,
      amount_paise: 3000,
      ride_id: cfRideId,
      settlement_id: null,
      refund_id: null,
      idempotency_key: `ride_charge:${cfRideId}:${aaravId}`,
      created_at: cfTime,
    },
    {
      id: makeId('le'),
      event_id: `ride_post:${cfRideId}`,
      group_id: cfGroupId,
      type: 'RIDE_CHARGE',
      from_member_id: kabirId,
      from_member_name_snapshot: 'Kabir',
      to_member_id: userCfMemberId,
      to_member_name_snapshot: displayName,
      amount_paise: 3000,
      ride_id: cfRideId,
      settlement_id: null,
      refund_id: null,
      idempotency_key: `ride_charge:${cfRideId}:${kabirId}`,
      created_at: cfTime,
    },
  );

  // Confirmed settlement from Meera (₹30)
  const cfConfirmedSettleId = makeId('settle');
  state.settlements.push({
    id: cfConfirmedSettleId,
    group_id: cfGroupId,
    payer_member_id: meeraId,
    payer_name_snapshot: 'Meera',
    recipient_member_id: userCfMemberId,
    recipient_name_snapshot: displayName,
    reported_by_member_id: meeraId,
    amount_paise: 3000,
    payment_method: 'MANUAL_UPI',
    note: 'Paid via UPI',
    status: 'CONFIRMED',
    request_idempotency_key: makeId('req'),
    confirmation_idempotency_key: makeId('conf'),
    created_at: cfTime,
    resolved_at: cfTime,
  });
  state.settlement_allocations.push({
    id: makeId('salloc'),
    settlement_id: cfConfirmedSettleId,
    group_id: cfGroupId,
    ride_id: cfRideId,
    debtor_member_id: meeraId,
    creditor_member_id: userCfMemberId,
    amount_paise: 3000,
    allocation_state: 'CONFIRMED',
    created_at: cfTime,
    updated_at: cfTime,
  });
  state.ledger_entries.push({
    id: makeId('le'),
    event_id: `settlement_confirm:${cfConfirmedSettleId}`,
    group_id: cfGroupId,
    type: 'SETTLEMENT_CONFIRMED',
    from_member_id: meeraId,
    from_member_name_snapshot: 'Meera',
    to_member_id: userCfMemberId,
    to_member_name_snapshot: displayName,
    amount_paise: 3000,
    ride_id: null,
    settlement_id: cfConfirmedSettleId,
    refund_id: null,
    idempotency_key: `confirm:${cfConfirmedSettleId}`,
    created_at: cfTime,
  });

  // Pending settlement from Aarav (₹30) so user can test Confirm/Reject
  const cfPendingSettleId = makeId('settle');
  state.settlements.push({
    id: cfPendingSettleId,
    group_id: cfGroupId,
    payer_member_id: aaravId,
    payer_name_snapshot: 'Aarav',
    recipient_member_id: userCfMemberId,
    recipient_name_snapshot: displayName,
    reported_by_member_id: aaravId,
    amount_paise: 3000,
    payment_method: 'MANUAL_UPI',
    note: 'Sent on GPay',
    status: 'PENDING',
    request_idempotency_key: makeId('req'),
    confirmation_idempotency_key: `pending:${cfPendingSettleId}`,
    created_at: now,
    resolved_at: null,
  });
  state.settlement_allocations.push({
    id: makeId('salloc'),
    settlement_id: cfPendingSettleId,
    group_id: cfGroupId,
    ride_id: cfRideId,
    debtor_member_id: aaravId,
    creditor_member_id: userCfMemberId,
    amount_paise: 3000,
    allocation_state: 'RESERVED',
    created_at: now,
    updated_at: now,
  });
  state.notifications.push({
    id: makeId('notif'),
    group_id: cfGroupId,
    settlement_id: cfPendingSettleId,
    refund_id: null,
    notification_type: 'PAYMENT_REPORTED',
    initiator_member_id: aaravId,
    initiator_name_snapshot: 'Aarav',
    counterparty_member_id: userCfMemberId,
    counterparty_name_snapshot: displayName,
    notification_recipient_member_id: userCfMemberId,
    recipient_user_id: userId,
    amount_paise: 3000,
    payment_method: 'MANUAL_UPI',
    note: 'Sent on GPay',
    status: 'PENDING',
    is_read: false,
    read_at: null,
    created_at: now,
    resolved_at: null,
  });

  // Daily Commute Ride 1: ₹90 paid by Rohan, split 3 ways (₹30 each)
  const dcRideId = makeId('ride');
  state.rides.push({
    id: dcRideId,
    group_id: dcGroupId,
    description: 'Metro Exit 2 to Tech Park',
    ride_at: dcTime,
    total_paise: 9000,
    paid_by_member_id: rohanId,
    paid_by_name_snapshot: 'Rohan',
    created_by_member_id: rohanId,
    split_type: 'equal',
    status: 'ACTIVE',
    cancelled_at: null,
    cancelled_by_member_id: null,
    idempotency_key: makeId('idem'),
    created_at: dcTime,
  });

  state.ride_shares.push(
    {
      id: makeId('share'),
      group_id: dcGroupId,
      ride_id: dcRideId,
      member_id: userDcMemberId,
      member_name_snapshot: displayName,
      amount_paise: 3000,
      created_at: dcTime,
    },
    {
      id: makeId('share'),
      group_id: dcGroupId,
      ride_id: dcRideId,
      member_id: rohanId,
      member_name_snapshot: 'Rohan',
      amount_paise: 3000,
      created_at: dcTime,
    },
    {
      id: makeId('share'),
      group_id: dcGroupId,
      ride_id: dcRideId,
      member_id: ananyaId,
      member_name_snapshot: 'Ananya',
      amount_paise: 3000,
      created_at: dcTime,
    },
  );

  state.ledger_entries.push(
    {
      id: makeId('le'),
      event_id: `ride_post:${dcRideId}`,
      group_id: dcGroupId,
      type: 'RIDE_CHARGE',
      from_member_id: userDcMemberId,
      from_member_name_snapshot: displayName,
      to_member_id: rohanId,
      to_member_name_snapshot: 'Rohan',
      amount_paise: 3000,
      ride_id: dcRideId,
      settlement_id: null,
      refund_id: null,
      idempotency_key: `ride_charge:${dcRideId}:${userDcMemberId}`,
      created_at: dcTime,
    },
    {
      id: makeId('le'),
      event_id: `ride_post:${dcRideId}`,
      group_id: dcGroupId,
      type: 'RIDE_CHARGE',
      from_member_id: ananyaId,
      from_member_name_snapshot: 'Ananya',
      to_member_id: rohanId,
      to_member_name_snapshot: 'Rohan',
      amount_paise: 3000,
      ride_id: dcRideId,
      settlement_id: null,
      refund_id: null,
      idempotency_key: `ride_charge:${dcRideId}:${ananyaId}`,
      created_at: dcTime,
    },
  );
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

class MockQueryBuilder<Row extends Record<string, unknown>> {
  private readonly table: TableName;
  private readonly stateProvider: () => MockDbState;
  private filters: Array<(row: Row) => boolean> = [];
  private orderSpec: { column: string; ascending: boolean } | null = null;
  private limitCount: number | null = null;
  private operation: 'select' | 'update' | 'insert' = 'select';
  private updatePayload: Partial<Row> | null = null;
  private insertPayload: Row[] | null = null;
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

  eq(column: string, value: unknown): this {
    this.filters.push((row) => row[column] === value);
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
    this.orderSpec = {
      column,
      ascending: options?.ascending ?? true,
    };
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
      for (const item of this.insertPayload) {
        rows.push({ ...item });
      }
      saveState(state);
      return this.formatResult(this.insertPayload.map((r) => ({ ...r })));
    }

    let result = rows.filter((row) => {
      if (this.table === 'groups') {
        return activeGroupIds.has(String(row.id));
      }
      if (
        this.table === 'group_members' ||
        this.table === 'group_invites' ||
        this.table === 'rides' ||
        this.table === 'ride_shares' ||
        this.table === 'ledger_entries' ||
        this.table === 'settlements' ||
        this.table === 'settlement_allocations' ||
        this.table === 'notifications'
      ) {
        return activeGroupIds.has(String(row.group_id));
      }
      return true;
    });

    result = result.filter((row) => this.filters.every((fn) => fn(row)));

    if (this.orderSpec) {
      const { column, ascending } = this.orderSpec;
      result = [...result].sort((a, b) => {
        const av = String(a[column] ?? '');
        const bv = String(b[column] ?? '');
        if (av < bv) return ascending ? -1 : 1;
        if (av > bv) return ascending ? 1 : -1;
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

    async signInWithOtp({ phone }: { phone: string }) {
      const cleanPhone = phone?.trim();
      if (!cleanPhone) {
        return {
          data: { user: null, session: null },
          error: { message: 'Invalid phone number' },
        };
      }
      return { data: { user: null, session: null }, error: null };
    },

    async verifyOtp({
      phone,
      token,
    }: {
      phone: string;
      token: string;
      type?: string;
    }) {
      const cleanToken = token?.trim();
      if (!cleanToken || !/^\d{6}$/.test(cleanToken)) {
        return {
          data: { user: null, session: null },
          error: { message: 'Invalid OTP' },
        };
      }

      const state = loadState();
      let userId = state.usersByPhone[phone];
      const now = new Date().toISOString();

      if (!userId) {
        userId = makeId('usr');
        state.usersByPhone[phone] = userId;
        state.profiles.push({
          id: userId,
          display_name: 'Member',
          phone,
          avatar_url: null,
          created_at: now,
          updated_at: now,
        });
        seedDemoDataForUser(state, userId, 'Member');
      }

      state.currentUserId = userId;
      saveState(state);

      const profile = state.profiles.find((p) => p.id === userId)!;
      const session = buildMockSession(profile);
      emitAuth('SIGNED_IN', session);

      return {
        data: { user: session.user, session },
        error: null,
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
  ): Promise<{ data: unknown; error: { message: string } | null }> => {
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

  return {
    auth,
    from,
    rpc,
  } as unknown as SupabaseClient<Database>;
}
