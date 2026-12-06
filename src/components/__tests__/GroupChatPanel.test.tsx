/**
 * @vitest-environment jsdom
 *
 * BHARDE — Phase C5.4: GroupChatPanel Component Tests
 *
 * Covers required component & UI behaviors:
 *  1. Empty conversation state
 *  2. Initial loading state
 *  3. Persisted messages rendered in chronological order
 *  4. Current user's messages visually distinguished
 *  5. Other members' messages display sender names
 *  6. Long messages wrap without layout overflow & preserve line breaks
 *  7. Blank/whitespace messages cannot be sent
 *  8. Messages > 2,000 characters cannot be sent
 *  9. Successful send calls hook action and clears composer (no optimistic fake message)
 * 10. Failed send preserves draft and surfaces error
 * 11. Duplicate sends prevented while sending
 * 12. Enter sends and Shift+Enter inserts a newline
 * 13. Older-message loading invokes hook action
 * 15. Group switch clears draft & shows new group's feed
 * 16. Disabled hook state when Chat tab is inactive
 * 18. Realtime / recovery error preserves loaded messages
 * 19. Retry behavior works for initial history failures
 */

import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupChatPanel } from '../GroupChatPanel';
import type { UseGroupChatResult } from '../../hooks/useGroupChat';
import * as useGroupChatModule from '../../hooks/useGroupChat';
import type { ChatMessage } from '../../lib/chatService';
import type { GroupMember } from '../../data/mockData';

const GROUP_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_SELF = '11111111-1111-4111-8111-111111111111';
const USER_MEERA = '22222222-2222-4222-8222-222222222222';
const MEM_SELF = 'aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEM_MEERA = 'aaaa2222-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const SAMPLE_MEMBERS: GroupMember[] = [
  {
    id: MEM_SELF,
    userId: USER_SELF,
    groupId: GROUP_1,
    name: 'Shubham',
    role: 'ADMIN',
    isCurrentUser: true,
    direction: 'settled',
    amountInr: 0,
  },
  {
    id: MEM_MEERA,
    userId: USER_MEERA,
    groupId: GROUP_1,
    name: 'Meera',
    role: 'MEMBER',
    isCurrentUser: false,
    direction: 'settled',
    amountInr: 0,
  },
];

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg-1',
    groupId: GROUP_1,
    senderUserId: USER_MEERA,
    senderMemberId: MEM_MEERA,
    senderName: 'Meera',
    body: 'Auto is waiting near Gate 2',
    clientNonce: null,
    createdAt: '2026-12-06T10:00:00.000Z',
    ...overrides,
  };
}

function makeHookResult(
  overrides: Partial<UseGroupChatResult> = {},
): UseGroupChatResult {
  return {
    messages: [],
    status: 'empty',
    error: null,
    errorKind: null,
    hasMore: false,
    isLoadingOlder: false,
    loadOlderError: null,
    isSending: false,
    sendError: null,
    sendErrorKind: null,
    realtimeStatus: 'subscribed',
    realtimeError: null,
    isRefreshing: false,
    loadOlder: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(makeMessage()),
    clearSendError: vi.fn(),
    retry: vi.fn(),
    refreshLatest: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('GroupChatPanel — Phase C5.4 Component & Composer Tests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('1. renders the empty conversation state without fake messages', () => {
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({ status: 'empty', messages: [] }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        currentUserMemberId={MEM_SELF}
        members={SAMPLE_MEMBERS}
        enabled={true}
      />,
    );

    expect(screen.getByText(/No messages yet/i)).toBeInTheDocument();
    expect(
      screen.getByText(/Send a message below to start the conversation in College Friends/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: /Messages/i })).not.toBeInTheDocument();
  });

  it('2. renders the initial loading state while history is fetching', () => {
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({
        status: 'loading',
        realtimeStatus: 'connecting',
        messages: [],
      }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const statuses = screen.getAllByRole('status');
    expect(
      statuses.some((el) => /Loading group messages/i.test(el.textContent ?? '')),
    ).toBe(true);
  });

  it('3, 4 & 5. renders persisted messages chronologically, distinguishes current user, displays other sender names, and hides UUIDs', () => {
    const msg1 = makeMessage({
      id: '33333333-1111-4111-8111-111111111111',
      senderUserId: USER_MEERA,
      senderMemberId: MEM_MEERA,
      senderName: 'Meera',
      body: 'First message from Meera',
      createdAt: '2026-12-06T09:00:00.000Z',
    });
    const msg2 = makeMessage({
      id: '33333333-2222-4222-8222-222222222222',
      senderUserId: USER_SELF,
      senderMemberId: MEM_SELF,
      senderName: 'Shubham',
      body: 'Second message from me',
      createdAt: '2026-12-06T09:05:00.000Z',
    });

    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({
        status: 'success',
        messages: [msg1, msg2],
      }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        currentUserMemberId={MEM_SELF}
        members={SAMPLE_MEMBERS}
        enabled={true}
      />,
    );

    const list = screen.getByRole('list', { name: /Messages/i });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);

    // Chronological order & sender distinction
    expect(items[0]).toHaveAttribute('data-sender', 'other');
    expect(items[0]).toHaveTextContent('Meera');
    expect(items[0]).toHaveTextContent('First message from Meera');

    expect(items[1]).toHaveAttribute('data-sender', 'self');
    expect(items[1]).toHaveTextContent('Second message from me');
    expect(items[1]).not.toHaveTextContent('Shubham');

    // Internal UUIDs must not be displayed
    expect(list.textContent).not.toContain(GROUP_1);
    expect(list.textContent).not.toContain(USER_SELF);
    expect(list.textContent).not.toContain(USER_MEERA);
    expect(list.textContent).not.toContain(msg1.id);
  });

  it('6. wraps long unbroken messages without layout overflow and preserves line breaks', () => {
    const longToken = 'x'.repeat(180);
    const multilineBody = `Line one\n${longToken}\nLine three`;
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({
        status: 'success',
        messages: [makeMessage({ body: multilineBody })],
      }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const bodyEl = screen.getByText(/Line one/);
    expect(bodyEl).toHaveClass('whitespace-pre-wrap', 'break-words');
    expect(bodyEl.textContent).toBe(multilineBody);
  });

  it('7. prevents sending empty or whitespace-only messages', async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn();
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({ sendMessage }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const sendButton = screen.getByRole('button', { name: /Send message/i });
    const input = screen.getByLabelText(/Message College Friends/i);

    expect(sendButton).toBeDisabled();

    await user.type(input, '   \n\t  ');
    expect(sendButton).toBeDisabled();

    await user.keyboard('{Enter}');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('8. blocks sending messages longer than 2,000 characters and displays validation feedback', async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn();
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({ sendMessage }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const input = screen.getByLabelText(/Message College Friends/i);
    const sendButton = screen.getByRole('button', { name: /Send message/i });

    fireEvent.change(input, { target: { value: 'a'.repeat(2001) } });

    expect(sendButton).toBeDisabled();
    expect(screen.getByText(/2,001 \/ 2,000/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/2,000 characters/i);

    input.focus();
    await user.keyboard('{Enter}');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('9. calls hook sendMessage with trimmed text and clears composer only after success', async () => {
    const user = userEvent.setup();
    let resolveSend!: (msg: ChatMessage) => void;
    const sendMessage = vi.fn(
      () =>
        new Promise<ChatMessage>((resolve) => {
          resolveSend = resolve;
        }),
    );

    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({ sendMessage, status: 'empty', messages: [] }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const input = screen.getByLabelText(
      /Message College Friends/i,
    ) as HTMLTextAreaElement;
    await user.type(input, '  Outside Gate 2  ');
    await user.click(screen.getByRole('button', { name: /Send message/i }));

    expect(sendMessage).toHaveBeenCalledWith(
      'Outside Gate 2',
      expect.any(String),
    );
    // No optimistic message rendered before resolution
    expect(screen.queryByRole('list', { name: /Messages/i })).not.toBeInTheDocument();
    // Draft stays until promise resolves
    expect(input.value).toBe('  Outside Gate 2  ');

    resolveSend(
      makeMessage({
        id: 'sent-1',
        senderUserId: USER_SELF,
        body: 'Outside Gate 2',
      }),
    );

    await waitFor(() => {
      expect(input.value).toBe('');
    });
  });

  it('10. preserves draft and surfaces send error when send fails', async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn().mockRejectedValue(new Error('Network down'));
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({
        sendMessage,
        sendError: 'Network error while sending message. You can safely retry.',
      }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const input = screen.getByLabelText(
      /Message College Friends/i,
    ) as HTMLTextAreaElement;
    await user.type(input, 'Important ride update');
    await user.click(screen.getByRole('button', { name: /Send message/i }));

    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalledWith(
        'Important ride update',
        expect.any(String),
      );
    });

    expect(input.value).toBe('Important ride update');
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Network error while sending message/i,
    );
  });

  it('11. prevents duplicate sends while isSending is true', async () => {
    const user = userEvent.setup();
    const sendMessage = vi.fn();
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({
        isSending: true,
        sendMessage,
      }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const input = screen.getByLabelText(/Message College Friends/i);
    await user.type(input, 'Hello');

    const sendButton = screen.getByRole('button', { name: /Sending message/i });
    expect(sendButton).toBeDisabled();

    await user.click(sendButton);
    await user.keyboard('{Enter}');

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('12. Enter sends message while Shift+Enter inserts a newline', async () => {
    const user = userEvent.setup();
    const sendMessage = vi
      .fn()
      .mockResolvedValue(makeMessage({ senderUserId: USER_SELF, body: 'Line 1\nLine 2' }));
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({ sendMessage }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const input = screen.getByLabelText(
      /Message College Friends/i,
    ) as HTMLTextAreaElement;

    await user.type(input, 'Line 1{Shift>}{Enter}{/Shift}Line 2');
    expect(sendMessage).not.toHaveBeenCalled();
    expect(input.value).toBe('Line 1\nLine 2');

    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(
        'Line 1\nLine 2',
        expect.any(String),
      );
    });
  });

  it('13. loads older messages via hook loadOlder action and displays loading state', async () => {
    const user = userEvent.setup();
    const loadOlder = vi.fn().mockResolvedValue(undefined);
    const hookSpy = vi
      .spyOn(useGroupChatModule, 'useGroupChat')
      .mockReturnValue(
        makeHookResult({
          status: 'success',
          hasMore: true,
          isLoadingOlder: false,
          messages: [makeMessage()],
          loadOlder,
        }),
      );

    const { rerender } = render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const loadOlderBtn = screen.getByRole('button', {
      name: /Load older messages/i,
    });
    await user.click(loadOlderBtn);
    expect(loadOlder).toHaveBeenCalledTimes(1);

    hookSpy.mockReturnValue(
      makeHookResult({
        status: 'success',
        hasMore: true,
        isLoadingOlder: true,
        messages: [makeMessage()],
        loadOlder,
      }),
    );

    rerender(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    expect(
      screen.getByRole('button', { name: /Loading older messages/i }),
    ).toBeDisabled();
  });

  it('15. switching to another group clears draft and never displays previous group messages', async () => {
    const user = userEvent.setup();
    const g1Msg = makeMessage({
      id: 'g1-msg',
      groupId: GROUP_1,
      body: 'Group 1 secret message',
    });
    const g2Msg = makeMessage({
      id: 'g2-msg',
      groupId: GROUP_2,
      body: 'Group 2 welcome',
    });

    vi.spyOn(useGroupChatModule, 'useGroupChat').mockImplementation(
      ({ groupId }) =>
        makeHookResult({
          status: 'success',
          messages: groupId === GROUP_1 ? [g1Msg] : [g2Msg],
        }),
    );

    const { rerender } = render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="Group One"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const input = screen.getByLabelText(
      /Message Group One/i,
    ) as HTMLTextAreaElement;
    await user.type(input, 'Draft for group one');
    expect(screen.getByText('Group 1 secret message')).toBeInTheDocument();

    rerender(
      <GroupChatPanel
        groupId={GROUP_2}
        groupName="Group Two"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    expect(
      screen.queryByText('Group 1 secret message'),
    ).not.toBeInTheDocument();
    expect(screen.getByText('Group 2 welcome')).toBeInTheDocument();
    expect(
      (screen.getByLabelText(/Message Group Two/i) as HTMLTextAreaElement).value,
    ).toBe('');
  });

  it('16. passes enabled={false} to useGroupChat when Chat tab is inactive', () => {
    const hookSpy = vi
      .spyOn(useGroupChatModule, 'useGroupChat')
      .mockReturnValue(
        makeHookResult({
          status: 'idle',
          realtimeStatus: 'idle',
          messages: [],
        }),
      );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={false}
      />,
    );

    expect(hookSpy).toHaveBeenCalledWith({
      groupId: GROUP_1,
      currentUserId: USER_SELF,
      enabled: false,
    });
  });

  it('18. retains loaded messages when Realtime disconnects or recovery fails', () => {
    const retry = vi.fn();
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({
        status: 'success',
        messages: [makeMessage({ body: 'Persisted before outage' })],
        realtimeStatus: 'error',
        realtimeError: 'Realtime connection error. Live updates paused.',
        retry,
      }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    expect(screen.getByText('Persisted before outage')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      /Realtime connection error/i,
    );
    expect(screen.getByRole('button', { name: /Retry/i })).toBeInTheDocument();
  });

  it('19. displays initial history error and invokes retry action', async () => {
    const user = userEvent.setup();
    const retry = vi.fn();
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({
        status: 'error',
        error: 'You do not have access to messages in this group.',
        errorKind: 'permission',
        messages: [],
        retry,
      }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(
      /You do not have access to messages in this group/i,
    );

    await user.click(screen.getByRole('button', { name: /Retry/i }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('20. preserves scroll position across async commit when older messages are prepended', async () => {
    const user = userEvent.setup();
    let resolveLoadOlder!: () => void;
    const loadOlder = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoadOlder = resolve;
        }),
    );

    const m10 = makeMessage({
      id: 'msg-10',
      body: 'Message 10',
      createdAt: '2026-12-06T09:10:00.000Z',
    });
    const m11 = makeMessage({
      id: 'msg-11',
      body: 'Message 11',
      createdAt: '2026-12-06T09:11:00.000Z',
    });
    const m1 = makeMessage({
      id: 'msg-1',
      body: 'Older message 1',
      createdAt: '2026-12-06T08:01:00.000Z',
    });
    const m2 = makeMessage({
      id: 'msg-2',
      body: 'Older message 2',
      createdAt: '2026-12-06T08:02:00.000Z',
    });

    const hookSpy = vi
      .spyOn(useGroupChatModule, 'useGroupChat')
      .mockReturnValue(
        makeHookResult({
          status: 'success',
          hasMore: true,
          isLoadingOlder: false,
          messages: [m10, m11],
          loadOlder,
        }),
      );

    const { rerender } = render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const scrollEl = screen.getByLabelText(/College Friends message history/i);
    let currentScrollHeight = 500;
    let currentScrollTop = 500;
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => currentScrollHeight,
    });
    Object.defineProperty(scrollEl, 'clientHeight', {
      configurable: true,
      get: () => 300,
    });
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
    });

    // User scrolls up away from the bottom before loading older history
    currentScrollTop = 40;
    fireEvent.scroll(scrollEl);

    await user.click(screen.getByRole('button', { name: /Load older messages/i }));
    expect(loadOlder).toHaveBeenCalledTimes(1);

    // Loading state renders while messages are not yet prepended
    hookSpy.mockReturnValue(
      makeHookResult({
        status: 'success',
        hasMore: true,
        isLoadingOlder: true,
        messages: [m10, m11],
        loadOlder,
      }),
    );
    rerender(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );
    expect(currentScrollTop).toBe(40);

    // Resolve loadOlder() BEFORE React commits prepended DOM nodes (reproduces React batching order)
    await act(async () => {
      resolveLoadOlder();
    });
    expect(currentScrollTop).toBe(40);

    // React commits newly prepended messages and scrollHeight increases from 500 -> 920
    currentScrollHeight = 920;
    hookSpy.mockReturnValue(
      makeHookResult({
        status: 'success',
        hasMore: true,
        isLoadingOlder: false,
        messages: [m1, m2, m10, m11],
        loadOlder,
      }),
    );
    rerender(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    expect(currentScrollTop).toBe(40 + (920 - 500));
  });

  it('21. clears pending scroll snapshot when older-message pagination fails without prepending', async () => {
    const user = userEvent.setup();
    const loadOlder = vi.fn().mockRejectedValue(new Error('Pagination failed'));

    const m10 = makeMessage({
      id: 'msg-10',
      body: 'Message 10',
      createdAt: '2026-12-06T09:10:00.000Z',
    });
    const m11 = makeMessage({
      id: 'msg-11',
      body: 'Message 11',
      createdAt: '2026-12-06T09:11:00.000Z',
    });
    const m12 = makeMessage({
      id: 'msg-12',
      body: 'Tail message 12',
      createdAt: '2026-12-06T09:12:00.000Z',
    });

    const hookSpy = vi
      .spyOn(useGroupChatModule, 'useGroupChat')
      .mockReturnValue(
        makeHookResult({
          status: 'success',
          hasMore: true,
          isLoadingOlder: false,
          messages: [m10, m11],
          loadOlder,
        }),
      );

    const { rerender } = render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const scrollEl = screen.getByLabelText(/College Friends message history/i);
    let currentScrollHeight = 500;
    let currentScrollTop = 40;
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => currentScrollHeight,
    });
    Object.defineProperty(scrollEl, 'clientHeight', {
      configurable: true,
      get: () => 300,
    });
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
    });

    fireEvent.scroll(scrollEl);
    await user.click(screen.getByRole('button', { name: /Load older messages/i }));
    expect(loadOlder).toHaveBeenCalledTimes(1);

    hookSpy.mockReturnValue(
      makeHookResult({
        status: 'success',
        hasMore: true,
        isLoadingOlder: false,
        loadOlderError: 'Could not load earlier messages.',
        messages: [m10, m11],
        loadOlder,
      }),
    );
    rerender(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(
      /Could not load earlier messages/i,
    );
    expect(currentScrollTop).toBe(40);

    // Later tail message arrival increases scrollHeight, but stale snapshot must NOT shift scrollTop
    currentScrollHeight = 650;
    hookSpy.mockReturnValue(
      makeHookResult({
        status: 'success',
        hasMore: true,
        isLoadingOlder: false,
        loadOlderError: null,
        messages: [m10, m11, m12],
        loadOlder,
      }),
    );
    rerender(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    expect(currentScrollTop).toBe(40);
  });

  it('22. displays New messages affordance when scrolled up and scrolls to latest when clicked', async () => {
    const user = userEvent.setup();
    const m1 = makeMessage({
      id: 'msg-1',
      senderUserId: USER_MEERA,
      body: 'Initial message 1',
      createdAt: '2026-12-06T09:00:00.000Z',
    });
    const m2 = makeMessage({
      id: 'msg-2',
      senderUserId: USER_MEERA,
      body: 'Initial message 2',
      createdAt: '2026-12-06T09:01:00.000Z',
    });
    const m3 = makeMessage({
      id: 'msg-3',
      senderUserId: USER_MEERA,
      body: 'New arrival while scrolled up',
      createdAt: '2026-12-06T09:02:00.000Z',
    });

    const hookSpy = vi
      .spyOn(useGroupChatModule, 'useGroupChat')
      .mockReturnValue(
        makeHookResult({
          status: 'success',
          messages: [m1, m2],
        }),
      );

    const { rerender } = render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const scrollEl = screen.getByLabelText(/College Friends message history/i);
    let currentScrollHeight = 1000;
    let currentScrollTop = 1000;
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => currentScrollHeight,
    });
    Object.defineProperty(scrollEl, 'clientHeight', {
      configurable: true,
      get: () => 300,
    });
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
    });

    // User scrolls well above the bottom threshold
    currentScrollTop = 200;
    fireEvent.scroll(scrollEl);
    expect(
      screen.queryByRole('button', { name: /New messages/i }),
    ).not.toBeInTheDocument();

    // Another member sends a new message
    currentScrollHeight = 1080;
    hookSpy.mockReturnValue(
      makeHookResult({
        status: 'success',
        messages: [m1, m2, m3],
      }),
    );
    rerender(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    expect(currentScrollTop).toBe(200);
    const newMessagesButton = screen.getByRole('button', {
      name: /New messages/i,
    });
    expect(newMessagesButton).toBeInTheDocument();

    await user.click(newMessagesButton);

    expect(currentScrollTop).toBe(1080);
    expect(
      screen.queryByRole('button', { name: /New messages/i }),
    ).not.toBeInTheDocument();
  });

  it('23. ignores Enter during IME composition, supports Shift+Enter newline, and sends on normal Enter', async () => {
    const user = userEvent.setup();
    const sendMessage = vi
      .fn()
      .mockResolvedValue(makeMessage({ senderUserId: USER_SELF, body: 'こんにちは\nLine 2' }));
    vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
      makeHookResult({ sendMessage }),
    );

    render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const input = screen.getByLabelText(
      /Message College Friends/i,
    ) as HTMLTextAreaElement;

    await user.type(input, 'こんにちは');

    const imeEnter = createEvent.keyDown(input, { key: 'Enter' });
    Object.defineProperty(imeEnter, 'isComposing', { value: true });
    fireEvent(input, imeEnter);
    expect(sendMessage).not.toHaveBeenCalled();

    await user.type(input, '{Shift>}{Enter}{/Shift}Line 2');
    expect(sendMessage).not.toHaveBeenCalled();
    expect(input.value).toBe('こんにちは\nLine 2');

    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(
        'こんにちは\nLine 2',
        expect.any(String),
      );
    });
  });

  it('24. switching currentUserId on the same group clears draft and passes the new identity to useGroupChat', async () => {
    const user = userEvent.setup();
    const user1Msg = makeMessage({
      id: 'u1-msg',
      senderUserId: USER_SELF,
      body: 'User 1 message',
    });
    const user2Msg = makeMessage({
      id: 'u2-msg',
      senderUserId: USER_MEERA,
      body: 'User 2 message',
    });

    const hookSpy = vi
      .spyOn(useGroupChatModule, 'useGroupChat')
      .mockImplementation(({ currentUserId }) =>
        makeHookResult({
          status: 'success',
          messages: currentUserId === USER_SELF ? [user1Msg] : [user2Msg],
        }),
      );

    const { rerender } = render(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_SELF}
        enabled={true}
      />,
    );

    const input = screen.getByLabelText(
      /Message College Friends/i,
    ) as HTMLTextAreaElement;
    await user.type(input, 'Old user draft');
    expect(screen.getByText('User 1 message')).toBeInTheDocument();

    rerender(
      <GroupChatPanel
        groupId={GROUP_1}
        groupName="College Friends"
        currentUserId={USER_MEERA}
        enabled={true}
      />,
    );

    expect(hookSpy).toHaveBeenLastCalledWith({
      groupId: GROUP_1,
      currentUserId: USER_MEERA,
      enabled: true,
    });
    expect(screen.queryByText('User 1 message')).not.toBeInTheDocument();
    expect(screen.getByText('User 2 message')).toBeInTheDocument();
    expect(
      (screen.getByLabelText(/Message College Friends/i) as HTMLTextAreaElement)
        .value,
    ).toBe('');
  });

  describe('Draft-level clientNonce retry safety & rate limiting (Phase C7)', () => {
    it('generates a valid UUID nonce on first send and reuses the exact same nonce when retrying that failed draft', async () => {
      const user = userEvent.setup();
      const sendMessage = vi.fn().mockRejectedValue(new Error('Network timeout'));

      vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
        makeHookResult({
          sendMessage,
          sendError: 'Network error while sending message. You can safely retry.',
          status: 'empty',
        }),
      );

      render(
        <GroupChatPanel
          groupId={GROUP_1}
          groupName="College Friends"
          currentUserId={USER_SELF}
          enabled={true}
        />,
      );

      const input = screen.getByLabelText(
        /Message College Friends/i,
      ) as HTMLTextAreaElement;
      await user.type(input, 'Wait for me at Gate 1');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      // First attempt: called with trimmed text and a valid UUID nonce
      expect(sendMessage).toHaveBeenCalledTimes(1);
      const firstNonce = sendMessage.mock.calls[0][1];
      expect(firstNonce).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(sendMessage).toHaveBeenLastCalledWith(
        'Wait for me at Gate 1',
        firstNonce,
      );

      // Draft is preserved in input
      expect(input.value).toBe('Wait for me at Gate 1');

      // Retry without editing the draft text
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      // Second attempt: must reuse the exact same nonce!
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage.mock.calls[1][0]).toBe('Wait for me at Gate 1');
      expect(sendMessage.mock.calls[1][1]).toBe(firstNonce);
    });

    it('clears the pending nonce upon successful send so the next message receives a fresh nonce', async () => {
      const user = userEvent.setup();
      const sendMessage = vi
        .fn()
        .mockResolvedValue(makeMessage({ senderUserId: USER_SELF, body: 'Msg 1' }));

      vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
        makeHookResult({
          sendMessage,
          status: 'empty',
        }),
      );

      render(
        <GroupChatPanel
          groupId={GROUP_1}
          groupName="College Friends"
          currentUserId={USER_SELF}
          enabled={true}
        />,
      );

      const input = screen.getByLabelText(
        /Message College Friends/i,
      ) as HTMLTextAreaElement;

      // Send first message
      await user.type(input, 'First message');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      expect(sendMessage).toHaveBeenCalledTimes(1);
      const firstNonce = sendMessage.mock.calls[0][1];

      // After success, input clears
      await waitFor(() => {
        expect(input.value).toBe('');
      });

      // Type and send a second message
      await user.type(input, 'Second message');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      expect(sendMessage).toHaveBeenCalledTimes(2);
      const secondNonce = sendMessage.mock.calls[1][1];
      expect(secondNonce).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(secondNonce).not.toBe(firstNonce);
    });

    it('invalidates the pending nonce when the failed draft is edited and generates a new nonce', async () => {
      const user = userEvent.setup();
      const sendMessage = vi.fn().mockRejectedValue(new Error('Network drop'));

      vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
        makeHookResult({
          sendMessage,
          sendError: 'Network error while sending message. You can safely retry.',
          status: 'empty',
        }),
      );

      render(
        <GroupChatPanel
          groupId={GROUP_1}
          groupName="College Friends"
          currentUserId={USER_SELF}
          enabled={true}
        />,
      );

      const input = screen.getByLabelText(
        /Message College Friends/i,
      ) as HTMLTextAreaElement;

      // Submit initial draft -> fails
      await user.type(input, 'Original draft');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      expect(sendMessage).toHaveBeenCalledTimes(1);
      const firstNonce = sendMessage.mock.calls[0][1];

      // User edits the draft to add more info
      await user.type(input, ' with extra detail');
      expect(input.value).toBe('Original draft with extra detail');

      // Submit edited draft
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      expect(sendMessage).toHaveBeenCalledTimes(2);
      const editedNonce = sendMessage.mock.calls[1][1];
      expect(editedNonce).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(editedNonce).not.toBe(firstNonce);
      expect(sendMessage.mock.calls[1][0]).toBe(
        'Original draft with extra detail',
      );
    });

    it('does not reuse a nonce across group switches', async () => {
      const user = userEvent.setup();
      const sendMessage = vi.fn().mockRejectedValue(new Error('Failed'));

      vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
        makeHookResult({
          sendMessage,
          sendError: 'Network error',
          status: 'empty',
        }),
      );

      const { rerender } = render(
        <GroupChatPanel
          groupId={GROUP_1}
          groupName="Group One"
          currentUserId={USER_SELF}
          enabled={true}
        />,
      );

      const input1 = screen.getByLabelText(
        /Message Group One/i,
      ) as HTMLTextAreaElement;
      await user.type(input1, 'Message in Group 1');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      expect(sendMessage).toHaveBeenCalledTimes(1);
      const group1Nonce = sendMessage.mock.calls[0][1];

      // Switch to Group 2
      rerender(
        <GroupChatPanel
          groupId={GROUP_2}
          groupName="Group Two"
          currentUserId={USER_SELF}
          enabled={true}
        />,
      );

      const input2 = screen.getByLabelText(
        /Message Group Two/i,
      ) as HTMLTextAreaElement;
      expect(input2.value).toBe('');

      // Type message in Group 2 and send
      await user.type(input2, 'Message in Group 2');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      expect(sendMessage).toHaveBeenCalledTimes(2);
      const group2Nonce = sendMessage.mock.calls[1][1];
      expect(group2Nonce).not.toBe(group1Nonce);
    });

    it('does not reuse a nonce across user account switches', async () => {
      const user = userEvent.setup();
      const sendMessage = vi.fn().mockRejectedValue(new Error('Failed'));

      vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
        makeHookResult({
          sendMessage,
          sendError: 'Network error',
          status: 'empty',
        }),
      );

      const { rerender } = render(
        <GroupChatPanel
          groupId={GROUP_1}
          groupName="College Friends"
          currentUserId={USER_SELF}
          enabled={true}
        />,
      );

      const input1 = screen.getByLabelText(
        /Message College Friends/i,
      ) as HTMLTextAreaElement;
      await user.type(input1, 'Draft from User 1');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      expect(sendMessage).toHaveBeenCalledTimes(1);
      const user1Nonce = sendMessage.mock.calls[0][1];

      // Switch account to USER_MEERA
      rerender(
        <GroupChatPanel
          groupId={GROUP_1}
          groupName="College Friends"
          currentUserId={USER_MEERA}
          enabled={true}
        />,
      );

      const input2 = screen.getByLabelText(
        /Message College Friends/i,
      ) as HTMLTextAreaElement;
      expect(input2.value).toBe('');

      await user.type(input2, 'Draft from User 2');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      expect(sendMessage).toHaveBeenCalledTimes(2);
      const user2Nonce = sendMessage.mock.calls[1][1];
      expect(user2Nonce).not.toBe(user1Nonce);
    });

    it('handles duplicate nonce recovery without appending a duplicate message in the UI', async () => {
      const existingMessage = makeMessage({
        id: 'msg-recovered-1',
        senderUserId: USER_SELF,
        body: 'Already saved on server',
        clientNonce: '99999999-1111-4111-8111-111111111111',
      });

      // Hook already holds the message recovered from DB
      const sendMessage = vi.fn().mockResolvedValue(existingMessage);

      vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
        makeHookResult({
          messages: [existingMessage],
          status: 'success',
          sendMessage,
        }),
      );

      render(
        <GroupChatPanel
          groupId={GROUP_1}
          groupName="College Friends"
          currentUserId={USER_SELF}
          currentUserMemberId={MEM_SELF}
          members={SAMPLE_MEMBERS}
          enabled={true}
        />,
      );

      const list = screen.getByRole('list', { name: /Messages/i });
      expect(within(list).getAllByRole('listitem')).toHaveLength(1);
      expect(screen.getByText('Already saved on server')).toBeInTheDocument();
    });

    it('surfaces rate limit error clearly when send fails due to rate_limit', async () => {
      const user = userEvent.setup();
      const rateLimitError =
        'You are sending messages too quickly. Please wait a moment before sending another message.';
      const sendMessage = vi.fn().mockRejectedValue(new Error(rateLimitError));

      vi.spyOn(useGroupChatModule, 'useGroupChat').mockReturnValue(
        makeHookResult({
          sendMessage,
          sendError: rateLimitError,
          sendErrorKind: 'rate_limit',
          status: 'empty',
        }),
      );

      render(
        <GroupChatPanel
          groupId={GROUP_1}
          groupName="College Friends"
          currentUserId={USER_SELF}
          enabled={true}
        />,
      );

      const input = screen.getByLabelText(
        /Message College Friends/i,
      ) as HTMLTextAreaElement;
      await user.type(input, 'Rapid message 21');
      await user.click(screen.getByRole('button', { name: /Send message/i }));

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(
          /You are sending messages too quickly/i,
        );
      });

      // Draft is preserved so the member can retry once cooldown expires
      expect(input.value).toBe('Rapid message 21');
    });
  });
});
