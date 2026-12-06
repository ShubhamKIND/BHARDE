/**
 * BHARDE — Group Chat Service & Mock Foundation Tests (Phase C5.2)
 *
 * Covers all 17 required service & mock isolation behaviors:
 *  1. Database row-to-domain mapping (uses sender_name_snapshot directly)
 *  2. Fetching messages scoped to one group
 *  3. Chronological ordering returned to UI consumers
 *  4. Keyset pagination with tied timestamps and distinct IDs
 *  5. Input validation for blank messages
 *  6. Input validation for messages longer than 2,000 characters
 *  7. Trimming before insertion (space, tab, CR, LF)
 *  8. Exact INSERT payload contains only group_id, body, client_nonce
 *  9. Client never supplies sender_user_id / sender_member_id / sender_name_snapshot / id / created_at
 * 10. Active member can send a message (and display_name_override precedence)
 * 11. Non-member cannot read or insert
 * 12. Departed member (left_at !== null) cannot read or insert
 * 13. Duplicate nonce (23505) recovery returns existing row
 * 14. Duplicate nonce recovery never mutates existing rows (no upsert/update/delete)
 * 15. Two groups remain isolated
 * 16. Mock database rows have no bogus updated_at column
 * 17. Existing unrelated mock queries remain unaffected
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../types/database.types';
import {
  ChatServiceError,
  DEFAULT_CHAT_PAGE_SIZE,
  MAX_CHAT_MESSAGE_LENGTH,
  buildKeysetBeforeFilter,
  classifyChatFailure,
  fetchGroupMessages,
  generateChatClientNonce,
  mapDbGroupMessageToChatMessage,
  sendGroupMessage,
  type DbGroupMessageRow,
} from '../chatService';
import {
  createMockSupabaseClient,
  getMockSupabaseState,
  resetMockSupabaseState,
} from '../mockSupabase';

const USER_ALICE = '11111111-1111-4111-8111-111111111111';
const USER_BOB = '22222222-2222-4222-8222-222222222222';
const USER_CHARLIE = '33333333-3333-4333-8333-333333333333';

const GROUP_ALPHA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP_BETA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const MEM_ALICE_ALPHA = 'aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEM_BOB_ALPHA_LEFT = 'aaaa2222-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEM_CHARLIE_BETA = 'bbbb3333-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const NONCE_1 = '99999999-1111-4111-8111-111111111111';
const NONCE_2 = '99999999-2222-4222-8222-222222222222';

function makeDbMessage(
  overrides: Partial<DbGroupMessageRow> = {},
): DbGroupMessageRow {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    group_id: GROUP_ALPHA,
    sender_user_id: USER_ALICE,
    sender_member_id: MEM_ALICE_ALPHA,
    sender_name_snapshot: 'Alice',
    body: 'Auto is waiting at Gate 2',
    client_nonce: NONCE_1,
    created_at: '2026-12-06T10:00:00.000Z',
    ...overrides,
  };
}

function seedTwoGroupFixture(currentUserId: string | null = USER_ALICE) {
  resetMockSupabaseState({
    currentUserId,
    profiles: [
      {
        id: USER_ALICE,
        display_name: 'Alice',
        phone: null,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: USER_BOB,
        display_name: 'Bob',
        phone: null,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: USER_CHARLIE,
        display_name: 'Charlie',
        phone: null,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    groups: [
      {
        id: GROUP_ALPHA,
        name: 'Alpha Commute',
        description: 'Morning auto pool',
        created_by: USER_ALICE,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
      {
        id: GROUP_BETA,
        name: 'Beta Hostel',
        description: 'Evening rides',
        created_by: USER_CHARLIE,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ],
    group_members: [
      {
        id: MEM_ALICE_ALPHA,
        group_id: GROUP_ALPHA,
        user_id: USER_ALICE,
        display_name: 'Alice',
        display_name_override: 'Alice A.',
        role: 'ADMIN',
        joined_at: '2026-12-01T00:00:00.000Z',
        left_at: null,
      },
      {
        id: MEM_BOB_ALPHA_LEFT,
        group_id: GROUP_ALPHA,
        user_id: USER_BOB,
        display_name: 'Bob',
        display_name_override: null,
        role: 'MEMBER',
        joined_at: '2026-12-01T00:00:00.000Z',
        left_at: '2026-12-05T00:00:00.000Z',
      },
      {
        id: MEM_CHARLIE_BETA,
        group_id: GROUP_BETA,
        user_id: USER_CHARLIE,
        display_name: 'Charlie',
        display_name_override: null,
        role: 'ADMIN',
        joined_at: '2026-12-01T00:00:00.000Z',
        left_at: null,
      },
    ],
  });
}

describe('chatService & mockSupabase group chat foundation', () => {
  beforeEach(() => {
    seedTwoGroupFixture(USER_ALICE);
  });

  it('1. maps database row to domain ChatMessage using sender_name_snapshot directly', () => {
    const row = makeDbMessage({
      sender_user_id: USER_BOB,
      sender_member_id: MEM_BOB_ALPHA_LEFT,
      sender_name_snapshot: 'Bob (Former)',
      client_nonce: null,
    });

    const mapped = mapDbGroupMessageToChatMessage(row);

    expect(mapped).toEqual({
      id: row.id,
      groupId: GROUP_ALPHA,
      senderUserId: USER_BOB,
      senderMemberId: MEM_BOB_ALPHA_LEFT,
      senderName: 'Bob (Former)',
      body: 'Auto is waiting at Gate 2',
      clientNonce: null,
      createdAt: '2026-12-06T10:00:00.000Z',
    });
  });

  it('2 & 3. fetches messages scoped to one group and returns them in chronological order', async () => {
    const state = getMockSupabaseState();
    state.group_messages.push(
      makeDbMessage({
        id: '00000000-0000-4000-8000-000000000003',
        group_id: GROUP_ALPHA,
        body: 'Third chronologically',
        created_at: '2026-12-06T10:03:00.000Z',
      }),
      makeDbMessage({
        id: '00000000-0000-4000-8000-000000000001',
        group_id: GROUP_ALPHA,
        body: 'First chronologically',
        created_at: '2026-12-06T10:01:00.000Z',
      }),
      makeDbMessage({
        id: '00000000-0000-4000-8000-000000000002',
        group_id: GROUP_ALPHA,
        body: 'Second chronologically',
        created_at: '2026-12-06T10:02:00.000Z',
      }),
      makeDbMessage({
        id: '00000000-0000-4000-8000-000000000099',
        group_id: GROUP_BETA,
        sender_user_id: USER_CHARLIE,
        sender_member_id: MEM_CHARLIE_BETA,
        sender_name_snapshot: 'Charlie',
        body: 'Beta private message',
        created_at: '2026-12-06T10:04:00.000Z',
      }),
    );

    const client = createMockSupabaseClient();
    const res = await fetchGroupMessages(client, { groupId: GROUP_ALPHA });

    expect(res.messages.map((m) => m.body)).toEqual([
      'First chronologically',
      'Second chronologically',
      'Third chronologically',
    ]);
    expect(res.hasMore).toBe(false);
    expect(res.nextCursor).toBeNull();
  });

  it('4. paginates with compound keyset cursor without skipping tied timestamps', async () => {
    const tiedTs = '2026-12-06T10:05:00.000000+00:00';
    const earlierTs = '2026-12-06T10:04:00.000000+00:00';

    const state = getMockSupabaseState();
    state.group_messages.push(
      makeDbMessage({
        id: '00000000-0000-4000-8000-00000000000a',
        body: 'Msg 1 (earlier)',
        created_at: earlierTs,
      }),
      makeDbMessage({
        id: '00000000-0000-4000-8000-00000000000b',
        body: 'Msg 2 (tied low id)',
        created_at: tiedTs,
      }),
      makeDbMessage({
        id: '00000000-0000-4000-8000-00000000000c',
        body: 'Msg 3 (tied mid id)',
        created_at: tiedTs,
      }),
      makeDbMessage({
        id: '00000000-0000-4000-8000-00000000000d',
        body: 'Msg 4 (tied high id)',
        created_at: tiedTs,
      }),
    );

    const client = createMockSupabaseClient();

    const page1 = await fetchGroupMessages(client, {
      groupId: GROUP_ALPHA,
      limit: 2,
    });
    expect(page1.messages.map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-00000000000c',
      '00000000-0000-4000-8000-00000000000d',
    ]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toEqual({
      createdAt: tiedTs,
      id: '00000000-0000-4000-8000-00000000000c',
    });

    const page2 = await fetchGroupMessages(client, {
      groupId: GROUP_ALPHA,
      limit: 2,
      before: page1.nextCursor,
    });
    expect(page2.messages.map((m) => m.id)).toEqual([
      '00000000-0000-4000-8000-00000000000a',
      '00000000-0000-4000-8000-00000000000b',
    ]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();

    // Verify PostgREST compound OR string preserves verbatim timestamp precision
    expect(buildKeysetBeforeFilter(page1.nextCursor!)).toBe(
      `created_at.lt.${tiedTs},and(created_at.eq.${tiedTs},id.lt.00000000-0000-4000-8000-00000000000c)`,
    );
  });

  it('5. rejects blank and whitespace-only messages before calling Supabase', async () => {
    const fromSpy = vi.fn();
    const stubClient = { from: fromSpy } as unknown as SupabaseClient<Database>;

    for (const blank of ['', '   ', '\t\r\n  ']) {
      await expect(
        sendGroupMessage(stubClient, { groupId: GROUP_ALPHA, body: blank }),
      ).rejects.toMatchObject({
        name: 'ChatServiceError',
        kind: 'validation',
      });
    }
    expect(fromSpy).not.toHaveBeenCalled();
  });

  it('6. rejects messages longer than 2,000 characters and accepts exact 2,000-character body', async () => {
    const client = createMockSupabaseClient();

    const tooLong = 'a'.repeat(MAX_CHAT_MESSAGE_LENGTH + 1);
    await expect(
      sendGroupMessage(client, { groupId: GROUP_ALPHA, body: tooLong }),
    ).rejects.toMatchObject({
      name: 'ChatServiceError',
      kind: 'validation',
    });

    const exactLimit = 'b'.repeat(MAX_CHAT_MESSAGE_LENGTH);
    const saved = await sendGroupMessage(client, {
      groupId: GROUP_ALPHA,
      body: `  ${exactLimit}\n`,
    });
    expect(saved.body).toBe(exactLimit);
    expect(saved.body.length).toBe(MAX_CHAT_MESSAGE_LENGTH);
  });

  it('7, 8 & 9. trims body and sends ONLY { group_id, body, client_nonce } without sender/id/created_at fields', async () => {
    const mockClient = createMockSupabaseClient();
    const realFrom = mockClient.from.bind(mockClient);
    let capturedInsertPayload: Record<string, unknown> | null = null;

    const spiedClient = {
      auth: mockClient.auth,
      from: ((table: keyof Database['public']['Tables']) => {
        const qb = realFrom(table);
        const realInsert = qb.insert.bind(qb);
        qb.insert = ((payload: Record<string, unknown>) => {
          capturedInsertPayload = payload;
          return realInsert(payload as never);
        }) as typeof qb.insert;
        return qb;
      }) as SupabaseClient<Database>['from'],
    } as unknown as SupabaseClient<Database>;

    const sent = await sendGroupMessage(spiedClient, {
      groupId: GROUP_ALPHA,
      body: ' \t\n Reached station exit \r\n ',
      clientNonce: NONCE_1,
    });

    expect(capturedInsertPayload).not.toBeNull();
    expect(Object.keys(capturedInsertPayload!).sort()).toEqual([
      'body',
      'client_nonce',
      'group_id',
    ]);
    expect(capturedInsertPayload).toEqual({
      group_id: GROUP_ALPHA,
      body: 'Reached station exit',
      client_nonce: NONCE_1,
    });
    expect(capturedInsertPayload).not.toHaveProperty('sender_user_id');
    expect(capturedInsertPayload).not.toHaveProperty('sender_member_id');
    expect(capturedInsertPayload).not.toHaveProperty('sender_name_snapshot');
    expect(capturedInsertPayload).not.toHaveProperty('id');
    expect(capturedInsertPayload).not.toHaveProperty('created_at');

    // Mock rejects raw insert attempting to pass sender identity
    const rawAttempt = await mockClient
      .from('group_messages')
      .insert({
        group_id: GROUP_ALPHA,
        body: 'spoofed',
        sender_user_id: USER_CHARLIE,
      } as never);
    expect(rawAttempt.error?.code).toBe('42501');
    expect(sent.senderUserId).toBe(USER_ALICE);
  });

  it('10. allows active member to send message and derives display_name_override snapshot', async () => {
    const client = createMockSupabaseClient();

    const sent = await sendGroupMessage(client, {
      groupId: GROUP_ALPHA,
      body: 'On my way!',
    });

    expect(sent.groupId).toBe(GROUP_ALPHA);
    expect(sent.senderUserId).toBe(USER_ALICE);
    expect(sent.senderMemberId).toBe(MEM_ALICE_ALPHA);
    expect(sent.senderName).toBe('Alice A.');
    expect(sent.body).toBe('On my way!');
    expect(sent.clientNonce).toBeTruthy();

    const fetched = await fetchGroupMessages(client, { groupId: GROUP_ALPHA });
    expect(fetched.messages).toHaveLength(1);
    expect(fetched.messages[0]).toEqual(sent);
  });

  it('11. blocks non-member from reading or inserting group messages', async () => {
    const state = getMockSupabaseState();
    state.group_messages.push(
      makeDbMessage({
        group_id: GROUP_BETA,
        sender_user_id: USER_CHARLIE,
        sender_member_id: MEM_CHARLIE_BETA,
        sender_name_snapshot: 'Charlie',
        body: 'Beta-only secret',
      }),
    );

    const client = createMockSupabaseClient();
    // Alice is not a member of Group Beta
    const readRes = await fetchGroupMessages(client, { groupId: GROUP_BETA });
    expect(readRes.messages).toEqual([]);

    await expect(
      sendGroupMessage(client, {
        groupId: GROUP_BETA,
        body: 'Trying to post in Beta',
      }),
    ).rejects.toMatchObject({
      name: 'ChatServiceError',
      kind: 'permission',
      supabaseCode: '42501',
    });
  });

  it('12. blocks departed member (left_at !== null) from reading or inserting', async () => {
    const state = getMockSupabaseState();
    state.group_messages.push(
      makeDbMessage({
        body: 'Active member message in Alpha',
      }),
    );

    // Switch active session to Bob (who left Alpha)
    state.currentUserId = USER_BOB;
    const client = createMockSupabaseClient();

    const readRes = await fetchGroupMessages(client, { groupId: GROUP_ALPHA });
    expect(readRes.messages).toEqual([]);

    await expect(
      sendGroupMessage(client, {
        groupId: GROUP_ALPHA,
        body: 'Former member message',
      }),
    ).rejects.toMatchObject({
      name: 'ChatServiceError',
      kind: 'permission',
      supabaseCode: '42501',
    });
  });

  it('13 & 14. recovers existing row on 23505 duplicate nonce without upsert/update/delete', async () => {
    const mockClient = createMockSupabaseClient();
    const realFrom = mockClient.from.bind(mockClient);
    const updateSpy = vi.fn();
    const upsertSpy = vi.fn();
    const deleteSpy = vi.fn();

    const spiedClient = {
      auth: mockClient.auth,
      from: ((table: keyof Database['public']['Tables']) => {
        const qb = realFrom(table);
        const origUpdate = qb.update.bind(qb);
        const origUpsert = qb.upsert.bind(qb);
        const origDelete = qb.delete.bind(qb);
        qb.update = ((...args: unknown[]) => {
          updateSpy(...args);
          return origUpdate(...(args as [never]));
        }) as typeof qb.update;
        qb.upsert = ((...args: unknown[]) => {
          upsertSpy(...args);
          return origUpsert(...(args as [never]));
        }) as typeof qb.upsert;
        qb.delete = ((...args: unknown[]) => {
          deleteSpy(...args);
          return origDelete(...(args as []));
        }) as typeof qb.delete;
        return qb;
      }) as SupabaseClient<Database>['from'],
    } as unknown as SupabaseClient<Database>;

    const first = await sendGroupMessage(spiedClient, {
      groupId: GROUP_ALPHA,
      body: 'Original message',
      clientNonce: NONCE_1,
    });

    // Retry with same clientNonce triggers 23505 in mockSupabase and recovers first row
    const recovered = await sendGroupMessage(spiedClient, {
      groupId: GROUP_ALPHA,
      body: 'Original message',
      clientNonce: NONCE_1,
    });

    expect(recovered).toEqual(first);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(getMockSupabaseState().group_messages).toHaveLength(1);
  });

  it('fails duplicate nonce recovery cleanly with duplicate_recovery when no row is visible', async () => {
    const insertBuilder = {
      insert: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({
        data: null,
        error: { code: '23505', message: 'duplicate key value' },
      }),
    };
    const selectBuilder = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    };

    let callCount = 0;
    const stubClient = {
      auth: {
        getSession: vi.fn().mockResolvedValue({
          data: { session: { user: { id: USER_ALICE } } },
        }),
      },
      from: vi.fn(() => {
        callCount += 1;
        return callCount === 1 ? insertBuilder : selectBuilder;
      }),
    } as unknown as SupabaseClient<Database>;

    await expect(
      sendGroupMessage(stubClient, {
        groupId: GROUP_ALPHA,
        body: 'Retry failed recovery',
        clientNonce: NONCE_2,
      }),
    ).rejects.toMatchObject({
      name: 'ChatServiceError',
      kind: 'duplicate_recovery',
      operation: 'nonce_recovery',
    });
  });

  it('15. isolates messages strictly between two groups', async () => {
    const state = getMockSupabaseState();
    // Make Alice also an active member of Beta so she has access to both groups
    state.group_members.push({
      id: 'bbbb1111-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      group_id: GROUP_BETA,
      user_id: USER_ALICE,
      display_name: 'Alice',
      display_name_override: null,
      role: 'MEMBER',
      joined_at: '2026-12-01T00:00:00.000Z',
      left_at: null,
    });

    const client = createMockSupabaseClient();
    const alphaMsg = await sendGroupMessage(client, {
      groupId: GROUP_ALPHA,
      body: 'Message in Alpha',
      clientNonce: NONCE_1,
    });
    const betaMsg = await sendGroupMessage(client, {
      groupId: GROUP_BETA,
      body: 'Message in Beta',
      clientNonce: NONCE_1, // Same nonce allowed in a different group
    });

    const alphaFeed = await fetchGroupMessages(client, { groupId: GROUP_ALPHA });
    const betaFeed = await fetchGroupMessages(client, { groupId: GROUP_BETA });

    expect(alphaFeed.messages).toEqual([alphaMsg]);
    expect(betaFeed.messages).toEqual([betaMsg]);
  });

  it('16. stores mock database rows with exact schema columns and no bogus updated_at', async () => {
    const client = createMockSupabaseClient();
    await sendGroupMessage(client, {
      groupId: GROUP_ALPHA,
      body: 'Schema check',
      clientNonce: NONCE_1,
    });

    const stored = getMockSupabaseState().group_messages[0] as unknown as Record<
      string,
      unknown
    >;
    expect(stored).not.toHaveProperty('updated_at');
    expect(Object.keys(stored).sort()).toEqual([
      'body',
      'client_nonce',
      'created_at',
      'group_id',
      'id',
      'sender_member_id',
      'sender_name_snapshot',
      'sender_user_id',
    ]);
  });

  it('17. leaves existing mockSupabase queries and immutability behavior intact', async () => {
    const client = createMockSupabaseClient();

    const groupsRes = await client
      .from('groups')
      .select('*')
      .order('created_at', { ascending: true });
    expect(groupsRes.error).toBeNull();
    expect(groupsRes.data?.map((g) => g.id)).toEqual([GROUP_ALPHA]);

    const membersRes = await client
      .from('group_members')
      .select('*')
      .eq('group_id', GROUP_ALPHA)
      .is('left_at', null)
      .order('joined_at', { ascending: true });
    expect(membersRes.error).toBeNull();
    expect(membersRes.data?.map((m) => m.id)).toEqual([MEM_ALICE_ALPHA]);

    const deleteRes = await client
      .from('group_messages')
      .delete()
      .eq('group_id', GROUP_ALPHA);
    expect(deleteRes.error?.code).toBe('42501');
  });

  it('validates fetch inputs and classifies network / auth / validation errors', async () => {
    const client = createMockSupabaseClient();

    await expect(
      fetchGroupMessages(client, { groupId: '   ' }),
    ).rejects.toMatchObject({ kind: 'validation' });

    await expect(
      fetchGroupMessages(client, { groupId: GROUP_ALPHA, limit: 0 }),
    ).rejects.toMatchObject({ kind: 'validation' });

    await expect(
      fetchGroupMessages(client, {
        groupId: GROUP_ALPHA,
        limit: DEFAULT_CHAT_PAGE_SIZE,
        before: { createdAt: 'not-a-date', id: 'abc' },
      }),
    ).rejects.toMatchObject({ kind: 'validation' });

    expect(classifyChatFailure({ message: 'TypeError: Failed to fetch' })).toBe(
      'network',
    );
    expect(classifyChatFailure({ code: 'PGRST301', message: 'JWT expired' })).toBe(
      'authentication',
    );
    expect(classifyChatFailure({ code: '42501', message: 'rls violation' })).toBe(
      'permission',
    );
    expect(classifyChatFailure({ code: '23514', message: 'violates check constraint' })).toBe(
      'database',
    );
    expect(classifyChatFailure({ code: 'P0429', message: 'RATE_LIMIT_EXCEEDED: You may send at most 20 messages per minute' })).toBe(
      'rate_limit',
    );
    expect(classifyChatFailure({ code: '429', message: 'Too many requests' })).toBe(
      'rate_limit',
    );
    expect(classifyChatFailure({ message: 'Rate limit exceeded' })).toBe(
      'rate_limit',
    );

    const err = new ChatServiceError('network', 'send_message', 'Network error');
    expect(err.kind).toBe('network');

    const rateErr = new ChatServiceError(
      'rate_limit',
      'send_message',
      'You are sending messages too quickly. Please wait a moment before sending another message.',
    );
    expect(rateErr.kind).toBe('rate_limit');
    expect(rateErr.message).toBe(
      'You are sending messages too quickly. Please wait a moment before sending another message.',
    );
  });

  it('18. enforces rolling 20 msg/min rate limit per sender/group and preserves idempotency bypass', async () => {
    seedTwoGroupFixture(USER_ALICE);
    const client = createMockSupabaseClient();

    // Alice sends 20 messages in GROUP_ALPHA (limit is 20 per minute)
    for (let i = 1; i <= 20; i++) {
      await sendGroupMessage(client, {
        groupId: GROUP_ALPHA,
        body: `Alice message ${i}`,
        clientNonce: i === 1 ? NONCE_1 : generateChatClientNonce(),
      });
    }

    // 21st message should exceed rate limit and throw a rate_limit ChatServiceError
    await expect(
      sendGroupMessage(client, {
        groupId: GROUP_ALPHA,
        body: 'Alice overflow message 21',
        clientNonce: generateChatClientNonce(),
      }),
    ).rejects.toMatchObject({
      kind: 'rate_limit',
      message:
        'You are sending messages too quickly. Please wait a moment before sending another message.',
    });

    // Idempotent retry: Retrying message #1 with duplicate NONCE_1 must NOT fail with rate_limit,
    // but instead recover the previously saved message cleanly
    const recovered = await sendGroupMessage(client, {
      groupId: GROUP_ALPHA,
      body: 'Alice message 1 retry',
      clientNonce: NONCE_1,
    });
    expect(recovered.body).toBe('Alice message 1');
    expect(recovered.clientNonce).toBe(NONCE_1);

    // Group isolation: Charlie in GROUP_BETA is not blocked by Alice's quota in GROUP_ALPHA
    seedTwoGroupFixture(USER_CHARLIE);
    const charlieClient = createMockSupabaseClient();
    const charlieMsg = await sendGroupMessage(charlieClient, {
      groupId: GROUP_BETA,
      body: 'Charlie message in Beta',
      clientNonce: generateChatClientNonce(),
    });
    expect(charlieMsg.body).toBe('Charlie message in Beta');
  });
});
