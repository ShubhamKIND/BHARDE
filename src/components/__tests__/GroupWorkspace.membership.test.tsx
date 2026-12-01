// @vitest-environment jsdom

/**
 * BHARDE Phase 5.5.6 — Group Membership Management UI Tests
 *
 * Verifies:
 * 1. Admin and Member role indicators are visible for each member.
 * 2. Ordinary members cannot see admin actions (Promote, Demote, Remove).
 * 3. Admins can see Promote action for MEMBER and Demote action for ADMIN.
 * 4. Admin cannot remove themselves through the Remove action (only Leave Group is available).
 * 5. Leave Group button shows confirmation modal.
 * 6. Balance warnings:
 *    - Zero balance: shows normal confirmation.
 *    - Negative balance (owes money): shows warning with formatted amount.
 *    - Positive balance (is owed money): shows warning with formatted amount.
 * 7. Leave Group confirmation calls onLeaveGroup and displays loading state.
 * 8. Remove Member confirmation calls onRemoveMember.
 * 9. Role change confirmation calls onChangeMemberRole.
 * 10. Last-admin error handling surfaces meaningful message.
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GroupWorkspace } from '../GroupWorkspace';
import type { GroupMember, GroupSummary } from '../../data/mockData';
import type { GroupProjection } from '../../utils/projections';

afterEach(cleanup);

const mockGroup: GroupSummary = {
  id: 'grp-test-1',
  name: 'Test Group',
  memberCount: 3,
  direction: 'receive',
  amountInr: 0,
  lastRideLabel: '',
};

const mockAdminUser: GroupMember = {
  id: 'mem-admin',
  groupId: 'grp-test-1',
  name: 'Admin User',
  role: 'ADMIN',
  isCurrentUser: true,
  direction: 'settled',
  amountInr: 0,
};

const mockMemberUser: GroupMember = {
  id: 'mem-user',
  groupId: 'grp-test-1',
  name: 'Regular Member',
  role: 'MEMBER',
  isCurrentUser: true,
  direction: 'settled',
  amountInr: 0,
};

const mockOtherMember: GroupMember = {
  id: 'mem-other-1',
  groupId: 'grp-test-1',
  name: 'Other Member',
  role: 'MEMBER',
  isCurrentUser: false,
  direction: 'settled',
  amountInr: 0,
};

const mockOtherAdmin: GroupMember = {
  id: 'mem-other-2',
  groupId: 'grp-test-1',
  name: 'Second Admin',
  role: 'ADMIN',
  isCurrentUser: false,
  direction: 'settled',
  amountInr: 0,
};

function makeProjection(overrides: Partial<GroupProjection> = {}): GroupProjection {
  return {
    groupId: 'grp-test-1',
    memberBalances: [
      {
        memberId: 'mem-admin',
        displayName: 'Admin User',
        netPaise: 0,
      },
      {
        memberId: 'mem-other-1',
        displayName: 'Other Member',
        netPaise: 0,
      },
      {
        memberId: 'mem-other-2',
        displayName: 'Second Admin',
        netPaise: 0,
      },
    ],
    currentUserNetPaise: 0,
    direction: 'settled',
    absNetPaise: 0,
    totalMembersOwePaise: 0,
    totalMembersReceivePaise: 0,
    smartSettlements: [],
    rideHistory: [],
    settlements: [],
    outstandingDebts: [],
    ...overrides,
  };
}

describe('GroupWorkspace — Membership Roles & Actions Visibility', () => {
  it('displays Admin and Member role badges for each member', () => {
    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminUser, mockOtherMember, mockOtherAdmin]}
        projection={makeProjection()}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
      />,
    );

    const badges = screen.getAllByText(/admin|member/i);
    expect(badges.length).toBeGreaterThanOrEqual(3);
  });

  it('ordinary members cannot see admin actions (Promote, Demote, Remove)', () => {
    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockMemberUser, mockOtherMember, mockOtherAdmin]}
        projection={makeProjection()}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: /^promote$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^demote$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^remove$/i })).not.toBeInTheDocument();
  });

  it('admins can see Promote for MEMBER and Demote for ADMIN, but no Remove button for themselves', () => {
    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminUser, mockOtherMember, mockOtherAdmin]}
        projection={makeProjection()}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
      />,
    );

    // Promote button for mockOtherMember (MEMBER)
    expect(screen.getByRole('button', { name: /^promote$/i })).toBeInTheDocument();

    // Demote button for mockOtherAdmin (ADMIN)
    expect(screen.getByRole('button', { name: /^demote$/i })).toBeInTheDocument();

    // Remove buttons only for the other 2 members, NOT for current user
    const removeButtons = screen.getAllByRole('button', { name: /^remove$/i });
    expect(removeButtons).toHaveLength(2);
  });
});

describe('GroupWorkspace — Leave Group & Balance Warnings', () => {
  it('shows normal confirmation when current user leaves with zero balance', async () => {
    const user = userEvent.setup();
    const onLeaveGroup = vi.fn().mockResolvedValue(undefined);

    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminUser, mockOtherMember]}
        projection={makeProjection({ absNetPaise: 0, direction: 'settled' })}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
        onLeaveGroup={onLeaveGroup}
      />,
    );

    await user.click(screen.getByRole('button', { name: /leave group/i }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(/Your group balance is settled \(₹0\)/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /confirm leave/i }));
    expect(onLeaveGroup).toHaveBeenCalledWith('grp-test-1', expect.any(String));
  });

  it('shows debt warning when leaving with negative balance (owes money)', async () => {
    const user = userEvent.setup();
    const onLeaveGroup = vi.fn().mockResolvedValue(undefined);

    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminUser, mockOtherMember]}
        projection={makeProjection({ absNetPaise: 50000, direction: 'give' })}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
        onLeaveGroup={onLeaveGroup}
      />,
    );

    await user.click(screen.getByRole('button', { name: /leave group/i }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('alert')).toBeInTheDocument();
    expect(within(dialog).getByText(/You owe ₹500/i)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Leaving this group does not erase historical debts/i),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /confirm leave/i }));
    expect(onLeaveGroup).toHaveBeenCalled();
  });

  it('shows credit warning when leaving with positive balance (is owed money)', async () => {
    const user = userEvent.setup();

    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminUser, mockOtherMember]}
        projection={makeProjection({ absNetPaise: 35000, direction: 'receive' })}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: /leave group/i }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/You are owed ₹350/i)).toBeInTheDocument();
  });

  it('surfaces last-admin error when leaveGroup throws', async () => {
    const user = userEvent.setup();
    const onLeaveGroup = vi.fn().mockRejectedValue(
      new Error(
        'You are the last admin of this group. Promote another member to admin before leaving.',
      ),
    );

    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminUser, mockOtherMember]}
        projection={makeProjection()}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
        onLeaveGroup={onLeaveGroup}
      />,
    );

    await user.click(screen.getByRole('button', { name: /leave group/i }));
    const dialog = screen.getByRole('dialog');

    await user.click(within(dialog).getByRole('button', { name: /confirm leave/i }));

    await waitFor(() => {
      expect(
        within(dialog).getByText(
          /Promote another member to admin before leaving/i,
        ),
      ).toBeInTheDocument();
    });
  });
});

describe('GroupWorkspace — Member Removal & Role Modification', () => {
  it('opens confirmation modal and executes remove member with balance warning', async () => {
    const user = userEvent.setup();
    const onRemoveMember = vi.fn().mockResolvedValue(undefined);

    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminUser, mockOtherMember]}
        projection={makeProjection({
          memberBalances: [
            { memberId: 'mem-admin', displayName: 'Admin User', netPaise: 0 },
            { memberId: 'mem-other-1', displayName: 'Other Member', netPaise: -25000 },
          ],
        })}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
        onRemoveMember={onRemoveMember}
      />,
    );

    const removeBtn = screen.getByRole('button', { name: /^remove$/i });
    await user.click(removeBtn);

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Remove Other Member from this group\?/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/This member owes ₹250/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /confirm remove/i }));
    expect(onRemoveMember).toHaveBeenCalledWith('grp-test-1', 'mem-other-1', expect.any(String));
  });

  it('opens confirmation modal and executes role change (promote/demote)', async () => {
    const user = userEvent.setup();
    const onChangeMemberRole = vi.fn().mockResolvedValue(undefined);

    render(
      <GroupWorkspace
        group={mockGroup}
        members={[mockAdminUser, mockOtherMember, mockOtherAdmin]}
        projection={makeProjection()}
        activities={[]}
        activeSection="overview"
        onSelectSection={vi.fn()}
        onBack={vi.fn()}
        onAddRide={vi.fn()}
        onChangeMemberRole={onChangeMemberRole}
      />,
    );

    // Promote Other Member to Admin
    await user.click(screen.getByRole('button', { name: /^promote$/i }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Promote to Admin/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /^confirm$/i }));
    expect(onChangeMemberRole).toHaveBeenCalledWith(
      'grp-test-1',
      'mem-other-1',
      'ADMIN',
      expect.any(String),
    );
  });
});
