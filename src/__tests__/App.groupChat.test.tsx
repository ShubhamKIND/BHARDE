/**
 * @vitest-environment jsdom
 *
 * BHARDE — Phase C5.4: App + GroupWorkspace + useGroupChat Integration Tests
 *
 * Verifies real integration through App -> GroupWorkspace -> GroupChatPanel -> useGroupChat:
 * - Static "Chat is unavailable" placeholder is replaced by real persisted chat.
 * - Hook & Realtime subscription remain inactive until the Chat tab is opened (Test 16).
 * - Realtime INSERT events appear live without a full page reload (Test 14).
 * - Switching away from Chat removes the active Realtime subscription (Test 17).
 * - Switching between groups does not show the previous group's messages (Test 15).
 * - Mobile floating Add Ride FAB does not overlap Chat while header Add Ride stays intact.
 */

import '@testing-library/jest-dom/vitest';
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { GroupWorkspace } from '../components/GroupWorkspace';
import { AuthProvider } from '../context/AuthContext';
import * as groupService from '../lib/groupService';
import * as chatService from '../lib/chatService';
import type { DbGroupMessageRow } from '../lib/chatService';
import type { GroupProjection } from '../utils/projections';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const USER_2_ID = '22222222-2222-4222-8222-222222222222';
const GROUP_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GROUP_2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const mockGetSession = vi.fn();
const mockOnAuthStateChange = vi.fn();
const mockSignOut = vi.fn();
const mockFrom = vi.fn();
const mockChannelSpy = vi.fn();
const mockRemoveChannelSpy = vi.fn();

interface FakeChannelController {
  name: string;
  channelObj: Record<string, unknown>;
  emitStatus: (status: string, err?: Error) => void;
  emitInsert: (row: DbGroupMessageRow) => void;
}

let createdChannels: FakeChannelController[] = [];

vi.mock('../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      onAuthStateChange: (...args: unknown[]) => mockOnAuthStateChange(...args),
      signOut: (...args: unknown[]) => mockSignOut(...args),
      getUserIdentities: vi
        .fn()
        .mockResolvedValue({ data: { identities: [] }, error: null }),
    },
    from: (table: string, ...args: unknown[]) => mockFrom(table, ...args),
    rpc: vi.fn(),
    channel: (name: string) => mockChannelSpy(name),
    removeChannel: (ch: unknown) => mockRemoveChannelSpy(ch),
  },
}));

const testGroups: groupService.GroupsWithMembers = {
  groups: [
    {
      id: GROUP_1_ID,
      name: 'College Friends',
      memberCount: 2,
      direction: 'receive',
      amountInr: 0,
      lastRideLabel: '',
    },
    {
      id: GROUP_2_ID,
      name: 'Daily Commute',
      memberCount: 2,
      direction: 'give',
      amountInr: 0,
      lastRideLabel: '',
    },
  ],
  members: [
    {
      id: 'mem-g1-self',
      userId: USER_ID,
      groupId: GROUP_1_ID,
      name: 'Shubham',
      isCurrentUser: true,
      role: 'ADMIN',
      direction: 'settled',
      amountInr: 0,
    },
    {
      id: 'mem-g1-other',
      userId: USER_2_ID,
      groupId: GROUP_1_ID,
      name: 'Meera',
      isCurrentUser: false,
      role: 'MEMBER',
      direction: 'settled',
      amountInr: 0,
    },
    {
      id: 'mem-g2-self',
      userId: USER_ID,
      groupId: GROUP_2_ID,
      name: 'Shubham',
      isCurrentUser: true,
      role: 'ADMIN',
      direction: 'settled',
      amountInr: 0,
    },
    {
      id: 'mem-g2-other',
      userId: USER_2_ID,
      groupId: GROUP_2_ID,
      name: 'Rohan',
      isCurrentUser: false,
      role: 'MEMBER',
      direction: 'settled',
      amountInr: 0,
    },
  ],
};

function makeEmptyFinancials(groupId: string): groupService.GroupFinancials {
  return {
    groupId,
    rides: [],
    entries: [],
    settlements: [],
    refunds: [],
    notifications: [],
  };
}

function makeEmptyProjection(groupId: string): GroupProjection {
  return {
    groupId,
    memberBalances: [],
    direction: 'settled',
    absNetPaise: 0,
    totalMembersOwePaise: 0,
    totalMembersReceivePaise: 0,
    smartSettlements: [],
    rideHistory: [],
    settlements: [],
    outstandingDebts: [],
    refunds: [],
    refundObligations: [],
  };
}

describe('App + GroupWorkspace + GroupChatPanel — C5.4 Integration Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createdChannels = [];

    mockRemoveChannelSpy.mockResolvedValue('ok');
    mockChannelSpy.mockImplementation((name: string) => {
      let statusCb: ((status: string, err?: Error) => void) | null = null;
      let insertCb: ((payload: { new: DbGroupMessageRow }) => void) | null = null;

      const channelObj: Record<string, unknown> = {
        on: vi.fn(
          (
            type: string,
            _filterObj: Record<string, unknown>,
            cb: (payload: { new: DbGroupMessageRow }) => void,
          ) => {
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

      createdChannels.push({
        name,
        channelObj,
        emitStatus(status, err) {
          statusCb?.(status, err);
        },
        emitInsert(row) {
          insertCb?.({ new: row });
        },
      });
      return channelObj;
    });

    mockOnAuthStateChange.mockImplementation(() => ({
      data: { subscription: { unsubscribe: vi.fn() } },
    }));
    mockGetSession.mockResolvedValue({
      data: { session: { user: { id: USER_ID } } as Session },
      error: null,
    });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: USER_ID, display_name: 'Shubham' },
            error: null,
          }),
        }),
      }),
    });

    vi.spyOn(groupService, 'fetchGroupsWithMembers').mockResolvedValue(
      testGroups,
    );
    vi.spyOn(groupService, 'fetchGroupFinancials').mockImplementation(
      async (_client, groupId) => makeEmptyFinancials(groupId),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('14, 16 & 17. activates subscription only on Chat tab, renders live Realtime INSERT, and cleans up on tab switch', async () => {
    const user = userEvent.setup();
    const fetchChatSpy = vi
      .spyOn(chatService, 'fetchGroupMessages')
      .mockResolvedValue({
        messages: [
          {
            id: 'msg-init-1',
            groupId: GROUP_1_ID,
            senderUserId: USER_2_ID,
            senderMemberId: 'mem-g1-other',
            senderName: 'Meera',
            body: 'Already at the metro gate',
            clientNonce: null,
            createdAt: '2026-12-06T09:00:00.000Z',
          },
        ],
        hasMore: false,
        nextCursor: null,
      });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    // Select College Friends on Home screen
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: 'College Friends' }),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('heading', { name: 'College Friends' }));

    // Initially on Overview tab: chat channel & chat fetch must NOT be active
    expect(screen.getByRole('tab', { name: 'Chat' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(mockChannelSpy).not.toHaveBeenCalled();
    expect(fetchChatSpy).not.toHaveBeenCalled();
    // Sidebar + GroupWorkspace header + Mobile FAB
    expect(screen.getAllByRole('button', { name: /Add Ride/i })).toHaveLength(3);
    expect(document.querySelector('.fab-safe')).toBeInTheDocument();

    // Open Chat tab
    await user.click(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.queryByText(/Chat is unavailable/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('group-chat-panel')).toBeInTheDocument();
    // Duplicate mobile floating Add Ride FAB is suppressed in Chat tab; sidebar + header Add Ride stay present
    expect(screen.getAllByRole('button', { name: /Add Ride/i })).toHaveLength(2);
    expect(document.querySelector('.fab-safe')).not.toBeInTheDocument();

    expect(mockChannelSpy).toHaveBeenCalledTimes(1);
    const ch1 = createdChannels[0]!;
    expect(ch1.name).toContain(`group-chat:${GROUP_1_ID}:`);

    await act(async () => {
      ch1.emitStatus('SUBSCRIBED');
    });

    await waitFor(() => {
      expect(screen.getByText('Already at the metro gate')).toBeInTheDocument();
    });
    expect(fetchChatSpy).toHaveBeenCalledTimes(1);

    // 14. Realtime INSERT arrives live without reload
    await act(async () => {
      ch1.emitInsert({
        id: 'msg-rt-1',
        group_id: GROUP_1_ID,
        sender_user_id: USER_2_ID,
        sender_member_id: 'mem-g1-other',
        sender_name_snapshot: 'Meera',
        body: 'Just got into auto #42',
        client_nonce: '99999999-1111-4111-8111-111111111111',
        created_at: '2026-12-06T09:05:00.000Z',
      });
    });

    expect(screen.getByText('Just got into auto #42')).toBeInTheDocument();

    // 17. Switch away from Chat -> removes active subscription
    await user.click(screen.getByRole('tab', { name: 'Overview' }));
    await waitFor(() => {
      expect(mockRemoveChannelSpy).toHaveBeenCalledWith(ch1.channelObj);
    });
    // Mobile floating Add Ride FAB returns on non-chat tabs
    expect(screen.getAllByRole('button', { name: /Add Ride/i })).toHaveLength(3);
    expect(document.querySelector('.fab-safe')).toBeInTheDocument();
  });

  it('15. switching groups clears previous group conversation and loads only the newly selected group', async () => {
    const user = userEvent.setup();
    vi.spyOn(chatService, 'fetchGroupMessages').mockImplementation(
      async (_client, input) => {
        if (input.groupId === GROUP_1_ID) {
          return {
            messages: [
              {
                id: 'g1-only',
                groupId: GROUP_1_ID,
                senderUserId: USER_2_ID,
                senderMemberId: 'mem-g1-other',
                senderName: 'Meera',
                body: 'Private College Friends note',
                clientNonce: null,
                createdAt: '2026-12-06T09:00:00.000Z',
              },
            ],
            hasMore: false,
            nextCursor: null,
          };
        }
        return {
          messages: [
            {
              id: 'g2-only',
              groupId: GROUP_2_ID,
              senderUserId: USER_2_ID,
              senderMemberId: 'mem-g2-other',
              senderName: 'Rohan',
              body: 'Private Daily Commute note',
              clientNonce: null,
              createdAt: '2026-12-06T10:00:00.000Z',
            },
          ],
          hasMore: false,
          nextCursor: null,
        };
      },
    );

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: 'College Friends' }),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('heading', { name: 'College Friends' }));
    await user.click(screen.getByRole('tab', { name: 'Chat' }));
    await act(async () => {
      createdChannels[0]!.emitStatus('SUBSCRIBED');
    });

    await waitFor(() => {
      expect(
        screen.getByText('Private College Friends note'),
      ).toBeInTheDocument();
    });

    // Return to groups list and open Daily Commute
    await user.click(screen.getByRole('button', { name: /Back to groups/i }));
    await user.click(screen.getByRole('heading', { name: 'Daily Commute' }));
    await user.click(screen.getByRole('tab', { name: 'Chat' }));

    expect(
      screen.queryByText('Private College Friends note'),
    ).not.toBeInTheDocument();

    await act(async () => {
      createdChannels[1]!.emitStatus('SUBSCRIBED');
    });

    await waitFor(() => {
      expect(screen.getByText('Private Daily Commute note')).toBeInTheDocument();
    });
    expect(
      screen.queryByText('Private College Friends note'),
    ).not.toBeInTheDocument();
  });

  it('25. switching currentUserId while Chat tab stays open on the same group resets draft, clears old messages, cleans up old channel, and uses new identity', async () => {
    const user = userEvent.setup();
    const fetchChatSpy = vi
      .spyOn(chatService, 'fetchGroupMessages')
      .mockResolvedValue({
        messages: [
          {
            id: 'shared-msg-1',
            groupId: GROUP_1_ID,
            senderUserId: USER_ID,
            senderMemberId: 'mem-g1-self',
            senderName: 'Shubham',
            body: 'From Shubham account',
            clientNonce: null,
            createdAt: '2026-12-06T09:00:00.000Z',
          },
          {
            id: 'shared-msg-2',
            groupId: GROUP_1_ID,
            senderUserId: USER_2_ID,
            senderMemberId: 'mem-g1-other',
            senderName: 'Meera',
            body: 'From Meera account',
            clientNonce: null,
            createdAt: '2026-12-06T09:01:00.000Z',
          },
        ],
        hasMore: false,
        nextCursor: null,
      });

    const user1Members = testGroups.members.filter((m) => m.groupId === GROUP_1_ID);
    const user2Members = user1Members.map((m) => ({
      ...m,
      isCurrentUser: m.userId === USER_2_ID,
    }));

    const { rerender } = render(
      <GroupWorkspace
        group={testGroups.groups[0]!}
        currentUserId={USER_ID}
        isGroupAccessible={true}
        members={user1Members}
        projection={makeEmptyProjection(GROUP_1_ID)}
        activities={[]}
        activeSection="chat"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
      />,
    );

    const ch1 = createdChannels[0]!;
    await act(async () => {
      ch1.emitStatus('SUBSCRIBED');
    });

    await waitFor(() => {
      expect(screen.getByText('From Shubham account')).toBeInTheDocument();
    });

    // Under User 1, Shubham's message is "self" and Meera's is "other"
    expect(
      screen.getByText('From Shubham account').closest('li'),
    ).toHaveAttribute('data-sender', 'self');
    expect(
      screen.getByText('From Meera account').closest('li'),
    ).toHaveAttribute('data-sender', 'other');

    const input = screen.getByLabelText(
      /Message College Friends/i,
    ) as HTMLTextAreaElement;
    await user.type(input, 'Draft from account 1');
    expect(input.value).toBe('Draft from account 1');

    // Switch authenticated account to USER_2_ID while staying on the same group & Chat tab
    fetchChatSpy.mockResolvedValueOnce({
      messages: [
        {
          id: 'u2-fresh-1',
          groupId: GROUP_1_ID,
          senderUserId: USER_2_ID,
          senderMemberId: 'mem-g1-other',
          senderName: 'Meera',
          body: 'Freshly loaded for account 2',
          clientNonce: null,
          createdAt: '2026-12-06T11:00:00.000Z',
        },
      ],
      hasMore: false,
      nextCursor: null,
    });

    rerender(
      <GroupWorkspace
        group={testGroups.groups[0]!}
        currentUserId={USER_2_ID}
        isGroupAccessible={true}
        members={user2Members}
        projection={makeEmptyProjection(GROUP_1_ID)}
        activities={[]}
        activeSection="chat"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
      />,
    );

    // Old draft & old conversation immediately gone, old Realtime channel removed
    expect(
      screen.queryByText('From Shubham account'),
    ).not.toBeInTheDocument();
    expect(
      (screen.getByLabelText(/Message College Friends/i) as HTMLTextAreaElement)
        .value,
    ).toBe('');
    await waitFor(() => {
      expect(mockRemoveChannelSpy).toHaveBeenCalledWith(ch1.channelObj);
    });

    expect(createdChannels).toHaveLength(2);
    const ch2 = createdChannels[1]!;
    await act(async () => {
      ch2.emitStatus('SUBSCRIBED');
    });

    await waitFor(() => {
      expect(screen.getByText('Freshly loaded for account 2')).toBeInTheDocument();
    });
    expect(
      screen.getByText('Freshly loaded for account 2').closest('li'),
    ).toHaveAttribute('data-sender', 'self');
  });

  it('26. App auth identity switch while Chat tab is open cleans up channel and prevents old user chat or draft from persisting', async () => {
    const user = userEvent.setup();
    let authStateCallback:
      | ((event: AuthChangeEvent, session: Session | null) => void)
      | null = null;
    mockOnAuthStateChange.mockImplementation((cb) => {
      authStateCallback = cb;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    });

    mockFrom.mockImplementation(() => ({
      select: vi.fn().mockReturnValue({
        eq: vi.fn((_col: string, id: string) => ({
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id,
              display_name: id === USER_ID ? 'Shubham' : 'Meera',
            },
            error: null,
          }),
        })),
      }),
    }));

    vi.spyOn(chatService, 'fetchGroupMessages').mockResolvedValue({
      messages: [
        {
          id: 'acct1-msg',
          groupId: GROUP_1_ID,
          senderUserId: USER_ID,
          senderMemberId: 'mem-g1-self',
          senderName: 'Shubham',
          body: 'Account 1 conversation',
          clientNonce: null,
          createdAt: '2026-12-06T09:00:00.000Z',
        },
      ],
      hasMore: false,
      nextCursor: null,
    });

    render(
      <AuthProvider>
        <App />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: 'College Friends' }),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('heading', { name: 'College Friends' }));
    await user.click(screen.getByRole('tab', { name: 'Chat' }));

    const ch1 = createdChannels[0]!;
    await act(async () => {
      ch1.emitStatus('SUBSCRIBED');
    });

    await waitFor(() => {
      expect(screen.getByText('Account 1 conversation')).toBeInTheDocument();
    });

    const input = screen.getByLabelText(
      /Message College Friends/i,
    ) as HTMLTextAreaElement;
    await user.type(input, 'Unsent draft from account 1');

    // Switch authenticated user via Supabase auth state change while Chat tab is open
    await act(async () => {
      authStateCallback?.('SIGNED_IN', {
        user: { id: USER_2_ID },
      } as Session);
    });

    await waitFor(() => {
      expect(mockRemoveChannelSpy).toHaveBeenCalledWith(ch1.channelObj);
    });
    expect(screen.queryByText('Account 1 conversation')).not.toBeInTheDocument();
    expect(
      screen.queryByDisplayValue('Unsent draft from account 1'),
    ).not.toBeInTheDocument();
  });
});
