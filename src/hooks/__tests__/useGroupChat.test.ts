/**
 * @vitest-environment jsdom
 *
 * BHARDE — Phase C5.3: useGroupChat Hook & Realtime Synchronization Tests
 *
 * Covers all 21 required behaviors deterministically with controlled promises
 * and a controllable fake RealtimeChannel (zero live network calls):
 *  1. No fetch or subscription when disabled
 *  2. No fetch or subscription without valid group/user identity
 *  3. Initial fetch runs only after SUBSCRIBED confirmation
 *  4. Realtime INSERT adds message to the feed with group filter
 *  5. Realtime events from another group are rejected
 *  6. Duplicate message IDs are deduplicated
 *  7. Duplicate (senderUserId, clientNonce) combinations are deduplicated
 *  8. Realtime message arriving during in-flight initial fetch is preserved
 *  9. Group switching clears/invalidates previous group's feed synchronously
 * 10. Old async responses from Group A cannot overwrite Group B's feed
 * 11. User switching / sign-out invalidates previous session's data & slow responses
 * 12. Older pagination merges using composite (createdAt, id) cursor
 * 13. Pagination preserves chronological order, deduplication & concurrency lock
 * 14. Sending uses C5.2 chatService.sendGroupMessage (no direct table inserts)
 * 15. Successful send + Realtime echo never create duplicates
 * 16. Reconnect (second SUBSCRIBED) triggers safe catch-up
 * 17. Returning to foreground (visibilitychange) & online event trigger catch-up
 * 18. Failed recovery retains already loaded messages
 * 19. Subscription errors (CHANNEL_ERROR / TIMED_OUT / CLOSED) surface accurately
 * 20. Cleanup removes exact channel and browser event listeners
 * 21. Repeated activation does not leak or duplicate subscriptions
 */

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../types/database.types';
import * as chatService from '../../lib/chatService';
import type {
  ChatMessage,
  DbGroupMessageRow,
  FetchGroupMessagesResult,
} from '../../lib/chatService';
import { mergeChatMessages, useGroupChat } from '../useGroupChat';

vi.mock('../../lib/supabase', () => ({
  supabase: {
    channel: vi.fn(),
    removeChannel: vi.fn(),
  },
}));

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const GROUP_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MEM_A1 = 'aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NONCE_1 = '99999999-1111-4111-8111-111111111111';
const NONCE_2 = '99999999-2222-4222-8222-222222222222';

function makeChatMsg(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    groupId: GROUP_1,
    senderUserId: USER_A,
    senderMemberId: MEM_A1,
    senderName: 'Alice',
    body: 'Hello group',
    clientNonce: null,
    createdAt: '2026-12-06T10:00:00.000Z',
    ...overrides,
  };
}

function makeDbRow(
  overrides: Partial<DbGroupMessageRow> = {},
): DbGroupMessageRow {
  return {
    id: '00000000-0000-4000-8000-000000000002',
    group_id: GROUP_1,
    sender_user_id: USER_B,
    sender_member_id: 'aaaa2222-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sender_name_snapshot: 'Bob',
    body: 'Realtime message',
    client_nonce: NONCE_2,
    created_at: '2026-12-06T10:01:00.000Z',
    ...overrides,
  };
}

interface FakeChannelController {
  readonly name: string;
  readonly channelObj: Record<string, unknown>;
  readonly onCalls: Array<{
    type: string;
    filterObj: Record<string, unknown>;
  }>;
  emitStatus: (status: string, err?: Error) => void;
  emitInsert: (row: DbGroupMessageRow) => void;
}

function createFakeRealtimeClient() {
  const createdChannels: FakeChannelController[] = [];
  const removeChannelSpy = vi.fn(async () => 'ok');
  const fromSpy = vi.fn(() => {
    throw new Error('useGroupChat must use chatService, not direct .from()');
  });

  const channelSpy = vi.fn((name: string) => {
    let statusCb: ((status: string, err?: Error) => void) | null = null;
    let insertCb: ((payload: { new: DbGroupMessageRow }) => void) | null = null;
    const onCalls: Array<{ type: string; filterObj: Record<string, unknown> }> =
      [];

    const channelObj: Record<string, unknown> = {
      on: vi.fn(
        (
          type: string,
          filterObj: Record<string, unknown>,
          cb: (payload: { new: DbGroupMessageRow }) => void,
        ) => {
          onCalls.push({ type, filterObj });
          if (type === 'postgres_changes') {
            insertCb = cb;
          }
          return channelObj;
        },
      ),
      subscribe: vi.fn((cb?: (status: string, err?: Error) => void) => {
        statusCb = cb ?? null;
        return channelObj;
      }),
      unsubscribe: vi.fn(async () => 'ok'),
    };

    const controller: FakeChannelController = {
      name,
      channelObj,
      onCalls,
      emitStatus(status: string, err?: Error) {
        statusCb?.(status, err);
      },
      emitInsert(row: DbGroupMessageRow) {
        insertCb?.({ new: row });
      },
    };
    createdChannels.push(controller);
    return channelObj;
  });

  const client = {
    channel: channelSpy,
    removeChannel: removeChannelSpy,
    from: fromSpy,
  } as unknown as SupabaseClient<Database>;

  return {
    client,
    createdChannels,
    channelSpy,
    removeChannelSpy,
    fromSpy,
    latestChannel(): FakeChannelController {
      const ch = createdChannels[createdChannels.length - 1];
      if (!ch) throw new Error('No fake channel created yet');
      return ch;
    },
  };
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useGroupChat — C5.3 Hook & Realtime Synchronization', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('1. does not fetch or subscribe when enabled is false', () => {
    const fake = createFakeRealtimeClient();
    const fetchSpy = vi.spyOn(chatService, 'fetchGroupMessages');

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: false,
        client: fake.client,
      }),
    );

    expect(result.current.status).toBe('idle');
    expect(result.current.realtimeStatus).toBe('idle');
    expect(result.current.messages).toEqual([]);
    expect(fake.channelSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('2. does not fetch or subscribe without valid groupId or currentUserId', () => {
    const fake = createFakeRealtimeClient();
    const fetchSpy = vi.spyOn(chatService, 'fetchGroupMessages');

    const { result: missingGroup } = renderHook(() =>
      useGroupChat({
        groupId: null,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );
    const { result: missingUser } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: '   ',
        enabled: true,
        client: fake.client,
      }),
    );

    expect(missingGroup.current.status).toBe('idle');
    expect(missingUser.current.status).toBe('idle');
    expect(fake.channelSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('3. performs initial fetch only AFTER SUBSCRIBED confirmation', async () => {
    const fake = createFakeRealtimeClient();
    const msg = makeChatMsg();
    const fetchSpy = vi
      .spyOn(chatService, 'fetchGroupMessages')
      .mockResolvedValue({
        messages: [msg],
        hasMore: false,
        nextCursor: null,
      });

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    // Before SUBSCRIBED fires: still connecting, fetch has NOT run yet
    expect(fake.channelSpy).toHaveBeenCalledTimes(1);
    expect(result.current.realtimeStatus).toBe('connecting');
    expect(result.current.status).toBe('loading');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Emit SUBSCRIBED
    await act(async () => {
      fake.latestChannel().emitStatus('SUBSCRIBED');
    });

    await waitFor(() => {
      expect(result.current.status).toBe('success');
    });
    expect(result.current.realtimeStatus).toBe('subscribed');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(fake.client, {
      groupId: GROUP_1,
      limit: chatService.DEFAULT_CHAT_PAGE_SIZE,
    });
    expect(result.current.messages).toEqual([msg]);
  });

  it('4 & 5. subscribes with group_id=eq.<groupId>, adds INSERT to feed, and rejects events from another group', async () => {
    const fake = createFakeRealtimeClient();
    vi.spyOn(chatService, 'fetchGroupMessages').mockResolvedValue({
      messages: [],
      hasMore: false,
      nextCursor: null,
    });

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    const ch = fake.latestChannel();
    expect(ch.name).toContain(`group-chat:${GROUP_1}:`);
    expect(ch.onCalls).toEqual([
      {
        type: 'postgres_changes',
        filterObj: {
          event: 'INSERT',
          schema: 'public',
          table: 'group_messages',
          filter: `group_id=eq.${GROUP_1}`,
        },
      },
    ]);

    await act(async () => {
      ch.emitStatus('SUBSCRIBED');
    });
    await waitFor(() => expect(result.current.status).toBe('empty'));

    const validRow = makeDbRow({ group_id: GROUP_1, body: 'Valid group msg' });
    const crossGroupRow = makeDbRow({
      id: '00000000-0000-4000-8000-000000000099',
      group_id: GROUP_2,
      body: 'Intruder from group 2',
    });

    await act(async () => {
      ch.emitInsert(crossGroupRow);
      ch.emitInsert(validRow);
    });

    expect(result.current.status).toBe('success');
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]?.body).toBe('Valid group msg');
  });

  it('6 & 7. deduplicates repeated message IDs and (senderUserId, clientNonce) pairs', async () => {
    const fake = createFakeRealtimeClient();
    const initialMsg = makeChatMsg({
      id: 'msg-id-1',
      senderUserId: USER_A,
      clientNonce: NONCE_1,
      body: 'No dupes please',
    });
    vi.spyOn(chatService, 'fetchGroupMessages').mockResolvedValue({
      messages: [initialMsg],
      hasMore: false,
      nextCursor: null,
    });

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    await act(async () => {
      fake.latestChannel().emitStatus('SUBSCRIBED');
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    await act(async () => {
      // Duplicate by ID
      fake.latestChannel().emitInsert(
        makeDbRow({
          id: 'msg-id-1',
          group_id: GROUP_1,
          sender_user_id: USER_A,
          client_nonce: NONCE_1,
          body: 'No dupes please',
          created_at: initialMsg.createdAt,
        }),
      );
      // Duplicate by (senderUserId, clientNonce)
      fake.latestChannel().emitInsert(
        makeDbRow({
          id: 'msg-id-1-echo',
          group_id: GROUP_1,
          sender_user_id: USER_A,
          client_nonce: NONCE_1,
          body: 'No dupes please',
          created_at: initialMsg.createdAt,
        }),
      );
    });

    expect(result.current.messages).toHaveLength(1);

    // Also verify pure mergeChatMessages preserves different users with same nonce
    const otherUserSameNonce = makeChatMsg({
      id: 'msg-id-2',
      senderUserId: USER_B,
      clientNonce: NONCE_1,
      createdAt: '2026-12-06T10:02:00.000Z',
    });
    const merged = mergeChatMessages([initialMsg], [otherUserSameNonce]);
    expect(merged).toHaveLength(2);
  });

  it('8. preserves Realtime messages arriving while initial fetch is still in flight', async () => {
    const fake = createFakeRealtimeClient();
    const pendingFetch = deferred<FetchGroupMessagesResult>();
    vi.spyOn(chatService, 'fetchGroupMessages').mockReturnValueOnce(
      pendingFetch.promise,
    );

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    await act(async () => {
      fake.latestChannel().emitStatus('SUBSCRIBED');
    });

    // Realtime delivers Msg 2 BEFORE initial fetch (containing only Msg 1) finishes
    const rtRow = makeDbRow({
      id: '00000000-0000-4000-8000-000000000002',
      group_id: GROUP_1,
      body: 'Arrived via Realtime mid-fetch',
      created_at: '2026-12-06T10:02:00.000Z',
    });
    await act(async () => {
      fake.latestChannel().emitInsert(rtRow);
    });

    expect(result.current.messages.map((m) => m.body)).toEqual([
      'Arrived via Realtime mid-fetch',
    ]);

    const olderDbMsg = makeChatMsg({
      id: '00000000-0000-4000-8000-000000000001',
      body: 'Older persisted message',
      createdAt: '2026-12-06T10:00:00.000Z',
    });
    await act(async () => {
      pendingFetch.resolve({
        messages: [olderDbMsg],
        hasMore: false,
        nextCursor: null,
      });
    });

    await waitFor(() => expect(result.current.isRefreshing).toBe(false));
    expect(result.current.messages.map((m) => m.body)).toEqual([
      'Older persisted message',
      'Arrived via Realtime mid-fetch',
    ]);
  });

  it('9 & 10. clears Group 1 immediately on group switch and ignores stale Group 1 response', async () => {
    const fake = createFakeRealtimeClient();
    const slowGroup1 = deferred<FetchGroupMessagesResult>();
    const fastGroup2 = deferred<FetchGroupMessagesResult>();

    const fetchSpy = vi
      .spyOn(chatService, 'fetchGroupMessages')
      .mockImplementation((_client, input) =>
        input.groupId === GROUP_1 ? slowGroup1.promise : fastGroup2.promise,
      );

    let groupId: string | null = GROUP_1;
    const { result, rerender } = renderHook(() =>
      useGroupChat({
        groupId,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    const ch1 = fake.createdChannels[0]!;
    await act(async () => {
      ch1.emitStatus('SUBSCRIBED');
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Switch to Group 2 before Group 1 fetch resolves
    groupId = GROUP_2;
    rerender();

    expect(result.current.messages).toEqual([]);
    expect(result.current.status).toBe('loading');
    expect(fake.removeChannelSpy).toHaveBeenCalledWith(ch1.channelObj);

    const ch2 = fake.createdChannels[1]!;
    await act(async () => {
      ch2.emitStatus('SUBSCRIBED');
    });

    const g2Msg = makeChatMsg({
      id: 'g2-msg-1',
      groupId: GROUP_2,
      body: 'Group 2 hello',
    });
    await act(async () => {
      fastGroup2.resolve({
        messages: [g2Msg],
        hasMore: false,
        nextCursor: null,
      });
    });
    await waitFor(() => expect(result.current.status).toBe('success'));
    expect(result.current.messages).toEqual([g2Msg]);

    // Now stale Group 1 fetch resolves and stale ch1 emits an INSERT: neither touches Group 2
    await act(async () => {
      slowGroup1.resolve({
        messages: [makeChatMsg({ groupId: GROUP_1, body: 'Stale Group 1' })],
        hasMore: false,
        nextCursor: null,
      });
      ch1.emitInsert(
        makeDbRow({ group_id: GROUP_1, body: 'Late ch1 realtime' }),
      );
    });

    expect(result.current.messages).toEqual([g2Msg]);
  });

  it('11. invalidates previous user data on sign-out and user switch', async () => {
    const fake = createFakeRealtimeClient();
    const slowUserA = deferred<FetchGroupMessagesResult>();

    vi.spyOn(chatService, 'fetchGroupMessages')
      .mockReturnValueOnce(slowUserA.promise)
      .mockResolvedValueOnce({
        messages: [
          makeChatMsg({
            id: 'user-b-msg',
            senderUserId: USER_B,
            body: 'User B view',
          }),
        ],
        hasMore: false,
        nextCursor: null,
      });

    let currentUserId: string | null = USER_A;
    const { result, rerender } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId,
        enabled: true,
        client: fake.client,
      }),
    );

    await act(async () => {
      fake.createdChannels[0]!.emitStatus('SUBSCRIBED');
    });

    // Sign out
    currentUserId = null;
    rerender();
    expect(result.current.status).toBe('idle');
    expect(result.current.messages).toEqual([]);

    // Sign in as User B
    currentUserId = USER_B;
    rerender();
    await act(async () => {
      fake.createdChannels[1]!.emitStatus('SUBSCRIBED');
    });

    await waitFor(() => expect(result.current.status).toBe('success'));
    expect(result.current.messages.map((m) => m.body)).toEqual(['User B view']);

    // Stale User A promise resolves late — must be ignored
    await act(async () => {
      slowUserA.resolve({
        messages: [makeChatMsg({ body: 'Stale User A message' })],
        hasMore: false,
        nextCursor: null,
      });
    });

    expect(result.current.messages.map((m) => m.body)).toEqual(['User B view']);
  });

  it('12 & 13. loads older messages with keyset cursor, preserves chronological order, deduplicates, and blocks concurrent calls', async () => {
    const fake = createFakeRealtimeClient();
    const msg3 = makeChatMsg({
      id: 'msg-3',
      body: 'Msg 3',
      createdAt: '2026-12-06T10:03:00.000Z',
    });
    const msg4 = makeChatMsg({
      id: 'msg-4',
      body: 'Msg 4',
      createdAt: '2026-12-06T10:04:00.000Z',
    });
    const msg1 = makeChatMsg({
      id: 'msg-1',
      body: 'Msg 1',
      createdAt: '2026-12-06T10:01:00.000Z',
    });
    const msg2 = makeChatMsg({
      id: 'msg-2',
      body: 'Msg 2',
      createdAt: '2026-12-06T10:02:00.000Z',
    });

    const olderDeferred = deferred<FetchGroupMessagesResult>();
    const fetchSpy = vi
      .spyOn(chatService, 'fetchGroupMessages')
      .mockResolvedValueOnce({
        messages: [msg3, msg4],
        hasMore: true,
        nextCursor: { createdAt: msg3.createdAt, id: msg3.id },
      })
      .mockReturnValueOnce(olderDeferred.promise);

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        pageSize: 2,
        client: fake.client,
      }),
    );

    await act(async () => {
      fake.latestChannel().emitStatus('SUBSCRIBED');
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    expect(result.current.hasMore).toBe(true);

    // Fire two concurrent loadOlder calls; second must be ignored while first is in flight
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.loadOlder();
      p2 = result.current.loadOlder();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenLastCalledWith(fake.client, {
      groupId: GROUP_1,
      limit: 2,
      before: { createdAt: msg3.createdAt, id: msg3.id },
    });

    await act(async () => {
      // Include msg3 overlap intentionally to verify deduplication
      olderDeferred.resolve({
        messages: [msg1, msg2, msg3],
        hasMore: false,
        nextCursor: null,
      });
      await Promise.all([p1, p2]);
    });

    expect(result.current.hasMore).toBe(false);
    expect(result.current.isLoadingOlder).toBe(false);
    expect(result.current.messages.map((m) => m.id)).toEqual([
      'msg-1',
      'msg-2',
      'msg-3',
      'msg-4',
    ]);
  });

  it('14 & 15. sends via C5.2 sendGroupMessage (no direct .from) and deduplicates Realtime echo', async () => {
    const fake = createFakeRealtimeClient();
    vi.spyOn(chatService, 'fetchGroupMessages').mockResolvedValue({
      messages: [],
      hasMore: false,
      nextCursor: null,
    });

    const sentMsg = makeChatMsg({
      id: 'persisted-send-1',
      senderUserId: USER_A,
      clientNonce: NONCE_1,
      body: 'Sent via service',
      createdAt: '2026-12-06T10:05:00.000Z',
    });
    const sendDeferred = deferred<ChatMessage>();
    const sendSpy = vi
      .spyOn(chatService, 'sendGroupMessage')
      .mockReturnValueOnce(sendDeferred.promise);

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    await act(async () => {
      fake.latestChannel().emitStatus('SUBSCRIBED');
    });
    await waitFor(() => expect(result.current.status).toBe('empty'));

    let sendPromise!: Promise<ChatMessage>;
    act(() => {
      sendPromise = result.current.sendMessage('Sent via service', NONCE_1);
    });
    expect(result.current.isSending).toBe(true);
    expect(sendSpy).toHaveBeenCalledWith(fake.client, {
      groupId: GROUP_1,
      body: 'Sent via service',
      clientNonce: NONCE_1,
    });
    expect(fake.fromSpy).not.toHaveBeenCalled();

    // Realtime echo arrives BEFORE sendGroupMessage resolves, and again AFTER
    await act(async () => {
      fake.latestChannel().emitInsert(
        makeDbRow({
          id: sentMsg.id,
          group_id: GROUP_1,
          sender_user_id: USER_A,
          sender_member_id: sentMsg.senderMemberId,
          sender_name_snapshot: sentMsg.senderName,
          body: sentMsg.body,
          client_nonce: NONCE_1,
          created_at: sentMsg.createdAt,
        }),
      );
      sendDeferred.resolve(sentMsg);
      await sendPromise;
    });

    expect(result.current.isSending).toBe(false);
    expect(result.current.messages).toEqual([sentMsg]);
  });

  it('surfaces rate_limit send errors with classified sendErrorKind and user-readable message', async () => {
    const fake = createFakeRealtimeClient();
    vi.spyOn(chatService, 'fetchGroupMessages').mockResolvedValue({
      messages: [],
      hasMore: false,
      nextCursor: null,
    });
    vi.spyOn(chatService, 'sendGroupMessage').mockRejectedValueOnce(
      new chatService.ChatServiceError(
        'rate_limit',
        'send_message',
        'You are sending messages too quickly. Please wait a moment before sending another message.',
        'P0429',
      ),
    );

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    await act(async () => {
      fake.latestChannel().emitStatus('SUBSCRIBED');
    });

    await act(async () => {
      await expect(
        result.current.sendMessage('Fast message', NONCE_1),
      ).rejects.toThrow();
    });

    expect(result.current.isSending).toBe(false);
    expect(result.current.sendErrorKind).toBe('rate_limit');
    expect(result.current.sendError).toBe(
      'You are sending messages too quickly. Please wait a moment before sending another message.',
    );

    act(() => {
      result.current.clearSendError();
    });
    expect(result.current.sendError).toBeNull();
    expect(result.current.sendErrorKind).toBeNull();
  });

  it('16, 17 & 18. triggers catch-up on reconnect, visibilitychange, and online, while retaining messages on failed recovery', async () => {
    const fake = createFakeRealtimeClient();
    const initialMsg = makeChatMsg({ id: 'm1', body: 'Initial' });
    const reconnectMsg = makeChatMsg({
      id: 'm2',
      body: 'Missed during disconnect',
      createdAt: '2026-12-06T10:02:00.000Z',
    });
    const foregroundMsg = makeChatMsg({
      id: 'm3',
      body: 'Missed in background',
      createdAt: '2026-12-06T10:03:00.000Z',
    });

    const fetchSpy = vi
      .spyOn(chatService, 'fetchGroupMessages')
      .mockResolvedValueOnce({
        messages: [initialMsg],
        hasMore: false,
        nextCursor: null,
      })
      .mockResolvedValueOnce({
        messages: [initialMsg, reconnectMsg],
        hasMore: false,
        nextCursor: null,
      })
      .mockResolvedValueOnce({
        messages: [initialMsg, reconnectMsg, foregroundMsg],
        hasMore: false,
        nextCursor: null,
      })
      .mockRejectedValueOnce(
        new chatService.ChatServiceError(
          'network',
          'fetch_messages',
          'Network error while loading group messages.',
        ),
      );

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    const ch = fake.latestChannel();
    await act(async () => {
      ch.emitStatus('SUBSCRIBED');
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    // 16. Reconnect triggers catch-up
    await act(async () => {
      ch.emitStatus('CLOSED');
      ch.emitStatus('SUBSCRIBED');
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(2));

    // 17. Returning to foreground triggers catch-up
    const prevVisibilityDescriptor = Object.getOwnPropertyDescriptor(
      document,
      'visibilityState',
    );
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => expect(result.current.messages).toHaveLength(3));

      // 18. Online recovery fails -> retains already-loaded 3 messages
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(4));
      await waitFor(() => expect(result.current.error).toMatch(/network error/i));

      expect(result.current.status).toBe('success');
      expect(result.current.messages.map((m) => m.body)).toEqual([
        'Initial',
        'Missed during disconnect',
        'Missed in background',
      ]);
    } finally {
      if (prevVisibilityDescriptor) {
        Object.defineProperty(
          document,
          'visibilityState',
          prevVisibilityDescriptor,
        );
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState;
      }
    }
  });

  it('19. surfaces CHANNEL_ERROR, TIMED_OUT, and CLOSED accurately without falsely reporting subscribed', async () => {
    const fake = createFakeRealtimeClient();
    vi.spyOn(chatService, 'fetchGroupMessages').mockResolvedValue({
      messages: [makeChatMsg()],
      hasMore: false,
      nextCursor: null,
    });

    const { result } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled: true,
        client: fake.client,
      }),
    );

    const ch = fake.latestChannel();
    await act(async () => {
      ch.emitStatus('CHANNEL_ERROR', new Error('Socket blocked'));
    });

    expect(result.current.realtimeStatus).toBe('error');
    expect(result.current.realtimeError).toBe('Socket blocked');
    // Fallback initial fetch still loads persisted history
    await waitFor(() => expect(result.current.status).toBe('success'));

    await act(async () => {
      ch.emitStatus('TIMED_OUT');
    });
    expect(result.current.realtimeStatus).toBe('timed_out');

    await act(async () => {
      ch.emitStatus('CLOSED');
    });
    expect(result.current.realtimeStatus).toBe('closed');
  });

  it('20 & 21. removes exact channel & browser listeners on cleanup and prevents duplicate subscriptions across repeated activations', async () => {
    const fake = createFakeRealtimeClient();
    vi.spyOn(chatService, 'fetchGroupMessages').mockResolvedValue({
      messages: [],
      hasMore: false,
      nextCursor: null,
    });

    const addDocSpy = vi.spyOn(document, 'addEventListener');
    const removeDocSpy = vi.spyOn(document, 'removeEventListener');
    const addWinSpy = vi.spyOn(window, 'addEventListener');
    const removeWinSpy = vi.spyOn(window, 'removeEventListener');

    let enabled = true;
    const { rerender, unmount } = renderHook(() =>
      useGroupChat({
        groupId: GROUP_1,
        currentUserId: USER_A,
        enabled,
        client: fake.client,
      }),
    );

    expect(fake.channelSpy).toHaveBeenCalledTimes(1);
    const ch1 = fake.createdChannels[0]!;

    // Disable -> removes ch1 and listeners
    enabled = false;
    rerender();
    expect(fake.removeChannelSpy).toHaveBeenCalledTimes(1);
    expect(fake.removeChannelSpy).toHaveBeenCalledWith(ch1.channelObj);

    // Re-enable -> creates ch2 cleanly
    enabled = true;
    rerender();
    expect(fake.channelSpy).toHaveBeenCalledTimes(2);
    const ch2 = fake.createdChannels[1]!;

    // Unmount -> removes ch2 and all visibilitychange/online listeners
    unmount();
    expect(fake.removeChannelSpy).toHaveBeenCalledTimes(2);
    expect(fake.removeChannelSpy).toHaveBeenCalledWith(ch2.channelObj);

    const visibilityAdds = addDocSpy.mock.calls.filter(
      ([ev]) => ev === 'visibilitychange',
    ).length;
    const visibilityRemoves = removeDocSpy.mock.calls.filter(
      ([ev]) => ev === 'visibilitychange',
    ).length;
    const onlineAdds = addWinSpy.mock.calls.filter(
      ([ev]) => ev === 'online',
    ).length;
    const onlineRemoves = removeWinSpy.mock.calls.filter(
      ([ev]) => ev === 'online',
    ).length;

    expect(visibilityAdds).toBe(2);
    expect(visibilityRemoves).toBe(2);
    expect(onlineAdds).toBe(2);
    expect(onlineRemoves).toBe(2);
  });
});
