// @vitest-environment jsdom

/**
 * BHARDE Phase 5.5.5 — Invite Management UI Tests
 *
 * Verifies:
 * 1. Admin user (member with role: 'ADMIN' and isCurrentUser: true) sees "Manage Invites" button in GroupWorkspace.
 * 2. Non-admin member does NOT see "Manage Invites" button.
 * 3. Modal opens when button clicked and displays existing invites.
 * 4. Create invite form validation and submission.
 * 5. Created invite displays plaintext code once in role="status" banner with Copy button.
 * 6. Dismissing / closing created code clears plaintext code.
 * 7. ALREADY_CREATED replay shows explanation banner that original code cannot be recovered.
 * 8. Active invites show Revoke button; Revoke confirmation flow works.
 * 9. Non-active invites (REVOKED, EXPIRED, EXHAUSTED) do NOT show Revoke button.
 * 10. Copy button triggers clipboard write and shows "Copied!" feedback.
 * 11. Changing groupId loads invites for the new group.
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupWorkspace } from '../GroupWorkspace';
import { InviteManagementModal } from '../InviteManagementModal';
import * as groupService from '../../lib/groupService';
import type { GroupMember, GroupSummary } from '../../data/mockData';
import type { GroupProjection } from '../../utils/projections';

afterEach(cleanup);

// Mock groupService functions
vi.mock('../../lib/groupService', async (importOriginal) => {
  const actual = await importOriginal<typeof groupService>();
  return {
    ...actual,
    fetchGroupInvites: vi.fn(),
    createGroupInvite: vi.fn(),
    revokeGroupInvite: vi.fn(),
  };
});

// Mock supabase client used directly in InviteManagementModal
vi.mock('../../lib/supabase', () => ({
  supabase: {},
}));

const mockGroup: GroupSummary = {
  id: 'grp-test-1',
  name: 'Test Group',
  memberCount: 2,
  direction: 'receive',
  amountInr: 0,
  lastRideLabel: '',
};

const mockAdminMember: GroupMember = {
  id: 'mem-admin',
  groupId: 'grp-test-1',
  name: 'Admin User',
  role: 'ADMIN',
  isCurrentUser: true,
  direction: 'settled',
  amountInr: 0,
};

const mockRegularMember: GroupMember = {
  id: 'mem-user',
  groupId: 'grp-test-1',
  name: 'Regular User',
  role: 'MEMBER',
  isCurrentUser: true,
  direction: 'settled',
  amountInr: 0,
};

const mockOtherMember: GroupMember = {
  id: 'mem-other',
  groupId: 'grp-test-1',
  name: 'Other Member',
  role: 'MEMBER',
  isCurrentUser: false,
  direction: 'settled',
  amountInr: 0,
};

const mockProjection: GroupProjection = {
  groupId: 'grp-test-1',
  memberBalances: [
    {
      memberId: 'mem-admin',
      displayName: 'Admin User',
      netPaise: 0,
    },
    {
      memberId: 'mem-other',
      displayName: 'Other Member',
      netPaise: 0,
    },
  ],
  smartSettlements: [],
  rideHistory: [],
  settlements: [],
  outstandingDebts: [],
  currentUserNetPaise: 0,
  direction: 'settled',
  absNetPaise: 0,
  totalMembersOwePaise: 0,
  totalMembersReceivePaise: 0,
};

describe('GroupWorkspace — Invite Management Access', () => {
  it('renders "Manage Invites" button when current user is an ADMIN', () => {
    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminMember, mockOtherMember]}
        projection={mockProjection}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
      />,
    );

    const button = screen.getByRole('button', { name: /manage invites/i });
    expect(button).toBeInTheDocument();
  });

  it('does NOT render "Manage Invites" button when current user is a non-admin MEMBER', () => {
    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockRegularMember, mockOtherMember]}
        projection={mockProjection}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
      />,
    );

    expect(
      screen.queryByRole('button', { name: /manage invites/i }),
    ).not.toBeInTheDocument();
  });
});

describe('InviteManagementModal', () => {
  const mockFetchGroupInvites = vi.mocked(groupService.fetchGroupInvites);
  const mockCreateGroupInvite = vi.mocked(groupService.createGroupInvite);
  const mockRevokeGroupInvite = vi.mocked(groupService.revokeGroupInvite);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches and displays invitations on open', async () => {
    mockFetchGroupInvites.mockResolvedValue([
      {
        id: 'inv-1',
        groupId: 'grp-test-1',
        createdByMemberId: 'mem-admin',
        expiresAt: '2026-12-31T23:59:59Z',
        revokedAt: null,
        maxUses: 5,
        useCount: 2,
        createdAt: '2026-06-01T00:00:00Z',
        status: 'ACTIVE',
      },
      {
        id: 'inv-2',
        groupId: 'grp-test-1',
        createdByMemberId: 'mem-admin',
        expiresAt: null,
        revokedAt: '2026-06-02T00:00:00Z',
        maxUses: null,
        useCount: 1,
        createdAt: '2026-05-01T00:00:00Z',
        status: 'REVOKED',
      },
    ]);

    render(
      <InviteManagementModal
        isOpen={true}
        onClose={vi.fn()}
        groupId="grp-test-1"
      />,
    );

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(mockFetchGroupInvites).toHaveBeenCalledWith(expect.anything(), 'grp-test-1');

    await waitFor(() => {
      expect(screen.getByText('Active')).toBeInTheDocument();
      expect(screen.getByText('Revoked')).toBeInTheDocument();
      expect(screen.getByText(/Uses: 2 \/ 5/)).toBeInTheDocument();
      expect(screen.getByText(/Uses: 1 \/ unlimited/)).toBeInTheDocument();
    });
  });

  it('creates an invite and displays the plaintext code with copy capability', async () => {
    const user = userEvent.setup();
    mockFetchGroupInvites.mockResolvedValue([]);
    mockCreateGroupInvite.mockResolvedValue({
      inviteId: 'inv-new',
      groupId: 'grp-test-1',
      expiresAt: '2026-06-04T00:00:00Z',
      maxUses: 10,
      status: 'CREATED',
      inviteCode: '0123456789abcdef0123456789abcdef',
    });

    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
      writable: true,
    });

    render(
      <InviteManagementModal
        isOpen={true}
        onClose={vi.fn()}
        groupId="grp-test-1"
      />,
    );

    const dialog = screen.getByRole('dialog');
    const maxUsesInput = within(dialog).getByLabelText(/maximum uses/i);
    await user.type(maxUsesInput, '10');

    const submitBtn = within(dialog).getByRole('button', { name: /^create invite$/i });
    await user.click(submitBtn);

    expect(mockCreateGroupInvite).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupId: 'grp-test-1',
        expiresInHours: 72,
        maxUses: 10,
      }),
    );

    // Code banner displayed
    await waitFor(() => {
      expect(screen.getByRole('status', { name: /new invite created/i })).toBeInTheDocument();
      expect(screen.getByText('0123456789abcdef0123456789abcdef')).toBeInTheDocument();
    });

    // Copy button
    const copyBtn = within(dialog).getByRole('button', { name: /copy/i });
    await user.click(copyBtn);

    expect(writeTextSpy).toHaveBeenCalledWith('0123456789abcdef0123456789abcdef');
    expect(screen.getByText('Copied!')).toBeInTheDocument();

    // Dismissing code removes the banner
    const dismissBtn = within(dialog).getByRole('button', { name: /dismiss code/i });
    await user.click(dismissBtn);
    expect(screen.queryByText('0123456789abcdef0123456789abcdef')).not.toBeInTheDocument();
  });

  it('displays explanation banner for ALREADY_CREATED replay without code', async () => {
    const user = userEvent.setup();
    mockFetchGroupInvites.mockResolvedValue([]);
    mockCreateGroupInvite.mockResolvedValue({
      inviteId: 'inv-replay',
      groupId: 'grp-test-1',
      expiresAt: '2026-06-04T00:00:00Z',
      maxUses: null,
      status: 'ALREADY_CREATED',
      inviteCode: undefined,
    });

    render(
      <InviteManagementModal
        isOpen={true}
        onClose={vi.fn()}
        groupId="grp-test-1"
      />,
    );

    const dialog = screen.getByRole('dialog');
    const submitBtn = within(dialog).getByRole('button', { name: /^create invite$/i });
    await user.click(submitBtn);

    await waitFor(() => {
      expect(
        screen.getByRole('status', { name: /invite already created/i }),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/The original invite code cannot be displayed again/i),
      ).toBeInTheDocument();
    });
  });

  it('allows revoking an ACTIVE invite with confirmation flow', async () => {
    const user = userEvent.setup();
    mockFetchGroupInvites.mockResolvedValueOnce([
      {
        id: 'inv-active-1',
        groupId: 'grp-test-1',
        createdByMemberId: 'mem-admin',
        expiresAt: '2099-01-01T00:00:00Z',
        revokedAt: null,
        maxUses: null,
        useCount: 0,
        createdAt: '2026-06-01T00:00:00Z',
        status: 'ACTIVE',
      },
    ]);

    mockRevokeGroupInvite.mockResolvedValue({
      inviteId: 'inv-active-1',
      groupId: 'grp-test-1',
      status: 'REVOKED',
    });

    mockFetchGroupInvites.mockResolvedValueOnce([
      {
        id: 'inv-active-1',
        groupId: 'grp-test-1',
        createdByMemberId: 'mem-admin',
        expiresAt: '2099-01-01T00:00:00Z',
        revokedAt: '2026-06-01T01:00:00Z',
        maxUses: null,
        useCount: 0,
        createdAt: '2026-06-01T00:00:00Z',
        status: 'REVOKED',
      },
    ]);

    render(
      <InviteManagementModal
        isOpen={true}
        onClose={vi.fn()}
        groupId="grp-test-1"
      />,
    );

    const dialog = screen.getByRole('dialog');

    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: /^revoke$/i })).toBeInTheDocument();
    });

    // Click Revoke to enter confirmation state
    await user.click(within(dialog).getByRole('button', { name: /^revoke$/i }));

    expect(within(dialog).getByRole('button', { name: /^confirm revoke$/i })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /^cancel$/i })).toBeInTheDocument();

    // Confirm revocation
    await user.click(within(dialog).getByRole('button', { name: /^confirm revoke$/i }));

    expect(mockRevokeGroupInvite).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupId: 'grp-test-1',
        inviteId: 'inv-active-1',
      }),
    );

    // List refreshes and item is now Revoked (no Revoke button)
    await waitFor(() => {
      expect(screen.getByText('Revoked')).toBeInTheDocument();
      expect(within(dialog).queryByRole('button', { name: /^revoke$/i })).not.toBeInTheDocument();
    });
  });

  it('does NOT render Revoke button for EXPIRED, EXHAUSTED, or REVOKED invites', async () => {
    mockFetchGroupInvites.mockResolvedValue([
      {
        id: 'inv-exp',
        groupId: 'grp-test-1',
        createdByMemberId: 'mem-admin',
        expiresAt: '2020-01-01T00:00:00Z',
        revokedAt: null,
        maxUses: 10,
        useCount: 1,
        createdAt: '2020-01-01T00:00:00Z',
        status: 'EXPIRED',
      },
      {
        id: 'inv-exh',
        groupId: 'grp-test-1',
        createdByMemberId: 'mem-admin',
        expiresAt: null,
        revokedAt: null,
        maxUses: 5,
        useCount: 5,
        createdAt: '2026-01-01T00:00:00Z',
        status: 'EXHAUSTED',
      },
      {
        id: 'inv-rev',
        groupId: 'grp-test-1',
        createdByMemberId: 'mem-admin',
        expiresAt: null,
        revokedAt: '2026-01-01T00:00:00Z',
        maxUses: null,
        useCount: 0,
        createdAt: '2026-01-01T00:00:00Z',
        status: 'REVOKED',
      },
    ]);

    render(
      <InviteManagementModal
        isOpen={true}
        onClose={vi.fn()}
        groupId="grp-test-1"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Expired')).toBeInTheDocument();
      expect(screen.getByText('Exhausted')).toBeInTheDocument();
      expect(screen.getByText('Revoked')).toBeInTheDocument();
    });

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: /^revoke$/i })).not.toBeInTheDocument();
  });

  it('fetches new invites when groupId changes', async () => {
    mockFetchGroupInvites.mockResolvedValue([]);

    const { rerender } = render(
      <InviteManagementModal
        isOpen={true}
        onClose={vi.fn()}
        groupId="grp-1"
      />,
    );

    expect(mockFetchGroupInvites).toHaveBeenCalledWith(expect.anything(), 'grp-1');

    rerender(
      <InviteManagementModal
        isOpen={true}
        onClose={vi.fn()}
        groupId="grp-2"
      />,
    );

    expect(mockFetchGroupInvites).toHaveBeenCalledWith(expect.anything(), 'grp-2');
  });
});
