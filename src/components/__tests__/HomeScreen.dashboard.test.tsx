// @vitest-environment jsdom

/**
 * BHARDE Task 2 — Compact Home Dashboard & Scrollable Activity Tests
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivityItem, GroupSummary } from '../../data/mockData';
import type { PaymentNotification } from '../../types/finance';
import type { HomeProjection } from '../../utils/projections';
import { HomeScreen, type HomeScreenProps } from '../HomeScreen';

afterEach(cleanup);

const SAMPLE_GROUP: GroupSummary = {
  id: 'grp-1',
  name: 'College Friends',
  memberCount: 4,
  direction: 'receive',
  amountInr: 120,
  lastRideLabel: 'Station to Campus',
};

const SAMPLE_PROJECTION: HomeProjection = {
  totalYouOwePaise: 0,
  totalYouGetPaise: 12000,
  oweGroupCount: 0,
  getGroupCount: 1,
  groupProjections: {
    'grp-1': {
      groupId: 'grp-1',
      memberBalances: [],
      currentUserNetPaise: 12000,
      direction: 'receive',
      absNetPaise: 12000,
      totalMembersOwePaise: 12000,
      totalMembersReceivePaise: 12000,
      smartSettlements: [],
      rideHistory: [],
      settlements: [],
      outstandingDebts: [],
    },
  },
};

function makeNotification(
  overrides: Partial<PaymentNotification> & { id: string },
): PaymentNotification {
  return {
    settlementId: `set-${overrides.id}`,
    groupId: 'grp-1',
    groupName: 'College Friends',
    payerMemberId: 'mem-payer',
    payerNameSnapshot: 'Aarav',
    recipientMemberId: 'mem-meera',
    recipientNameSnapshot: 'Meera',
    amountPaise: 4000,
    paymentMethod: 'MANUAL_UPI',
    status: 'PENDING_CONFIRMATION',
    createdAtIso: '2026-12-05T10:00:00.000Z',
    ...overrides,
  };
}

function makeActivities(count: number): ActivityItem[] {
  return Array.from({ length: count }, (_, idx) => {
    const order = idx + 1;
    const isReceive = order % 2 === 1;
    return {
      id: `act-${order}`,
      groupId: 'grp-1',
      type: isReceive ? 'Ride added' : 'Payment confirmed',
      detail: `Chronological event #${order}`,
      groupName: order % 3 === 0 ? 'Daily Commute' : 'College Friends',
      timestamp: `Dec ${20 - idx}, 9:00 AM`,
      amountInr: 10 * order,
      amountPaise: 1000 * order,
      direction: isReceive ? 'receive' : 'give',
    };
  });
}

function renderHome(overrides: Partial<HomeScreenProps> = {}) {
  const props: HomeScreenProps = {
    userName: 'Meera',
    groups: [SAMPLE_GROUP],
    groupsStatus: 'success',
    activities: [],
    homeProjection: SAMPLE_PROJECTION,
    financialStatuses: { 'grp-1': 'success' },
    notifications: [],
    currentUserMemberIdsByGroup: { 'grp-1': 'mem-meera' },
    onConfirmPayment: vi.fn(),
    onRejectPayment: vi.fn(),
    onConfirmRefund: vi.fn(),
    onRejectRefund: vi.fn(),
    onSelectGroup: vi.fn(),
    ...overrides,
  };
  return { ...render(<HomeScreen {...props} />), props };
}

describe('HomeScreen — Compact Payment Requests & Scrollable Recent Activity', () => {
  it('separates pending requests from confirmed payment history with accurate pending count and independent scroll container', () => {
    const notifications: PaymentNotification[] = [
      makeNotification({
        id: 'n-pend-1',
        payerNameSnapshot: 'Aarav',
        amountPaise: 4500,
        paymentMethod: 'CASH',
        status: 'PENDING_CONFIRMATION',
        createdAtIso: '2026-12-06T09:00:00.000Z',
      }),
      makeNotification({
        id: 'n-conf-1',
        payerNameSnapshot: 'Kabir',
        amountPaise: 3000,
        paymentMethod: 'MANUAL_UPI',
        status: 'CONFIRMED',
        createdAtIso: '2026-12-05T08:00:00.000Z',
        resolvedAtIso: '2026-12-05T08:15:00.000Z',
      }),
      makeNotification({
        id: 'n-conf-2',
        kind: 'REFUND',
        settlementId: undefined,
        refundId: 'ref-2',
        payerNameSnapshot: 'Rohan',
        amountPaise: 2500,
        status: 'CONFIRMED',
        createdAtIso: '2026-12-04T08:00:00.000Z',
        resolvedAtIso: '2026-12-04T09:00:00.000Z',
      }),
    ];

    renderHome({ notifications });

    expect(screen.getByText('1 pending')).toBeInTheDocument();
    expect(screen.getByText('1 awaiting')).toBeInTheDocument();
    expect(screen.getByText('2 confirmed')).toBeInTheDocument();

    const pendingRegion = screen.getByRole('region', {
      name: 'Pending payment requests',
    });
    const historyRegion = screen.getByRole('region', {
      name: 'Confirmed payment history',
    });

    // Pending section contains ONLY Aarav's pending request and its action buttons
    expect(within(pendingRegion).getByText('Aarav → Meera')).toBeInTheDocument();
    expect(within(pendingRegion).getByText('₹45')).toBeInTheDocument();
    expect(
      within(pendingRegion).getByRole('button', { name: /Confirm Received/i }),
    ).toBeInTheDocument();
    expect(within(pendingRegion).queryByText('Kabir → Meera')).toBeNull();
    expect(within(pendingRegion).queryByText('Rohan → Meera')).toBeNull();

    // Confirmed history section contains compact rows with payer, recipient, method, group, amount, status
    const historyList = within(historyRegion).getByTestId(
      'confirmed-payment-history-list',
    );
    expect(historyList).toHaveClass('overflow-y-auto', 'overscroll-contain');
    expect(within(historyList).getByText('Kabir → Meera')).toBeInTheDocument();
    expect(within(historyList).getByText('Rohan → Meera')).toBeInTheDocument();
    expect(within(historyList).getByText('Manual UPI')).toBeInTheDocument();
    expect(within(historyList).getByText('Refund')).toBeInTheDocument();
    expect(within(historyList).getAllByText('College Friends')).toHaveLength(2);
    expect(within(historyList).getByText('₹30')).toBeInTheDocument();
    expect(within(historyList).getByText('₹25')).toBeInTheDocument();
    expect(within(historyList).getAllByText('Confirmed')).toHaveLength(2);
    expect(within(historyList).queryByText('Aarav → Meera')).toBeNull();
    expect(
      within(historyList).queryByRole('button', { name: /Confirm Received/i }),
    ).toBeNull();
  });

  it('shows clean empty pending state when only confirmed payment history exists', () => {
    const notifications: PaymentNotification[] = [
      makeNotification({
        id: 'n-conf-only',
        payerNameSnapshot: 'Kabir',
        amountPaise: 5000,
        status: 'CONFIRMED',
        resolvedAtIso: '2026-12-05T08:15:00.000Z',
      }),
    ];

    renderHome({ notifications });

    expect(screen.getByText('0 pending')).toBeInTheDocument();
    expect(screen.getByText('0 awaiting')).toBeInTheDocument();

    const pendingRegion = screen.getByRole('region', {
      name: 'Pending payment requests',
    });
    expect(
      within(pendingRegion).getByText('No pending payment requests.'),
    ).toBeInTheDocument();
    expect(
      within(pendingRegion).queryByRole('button', { name: /Confirm Received/i }),
    ).toBeNull();

    const historyRegion = screen.getByRole('region', {
      name: 'Confirmed payment history',
    });
    expect(within(historyRegion).getByText('Kabir → Meera')).toBeInTheDocument();
    expect(within(historyRegion).getByText('₹50')).toBeInTheDocument();
  });

  it('shows clean empty confirmed payment history state when only pending requests exist', () => {
    const notifications: PaymentNotification[] = [
      makeNotification({
        id: 'n-pend-only',
        payerNameSnapshot: 'Aarav',
        amountPaise: 6000,
        status: 'PENDING_CONFIRMATION',
      }),
    ];

    renderHome({ notifications });

    expect(screen.getByText('1 pending')).toBeInTheDocument();
    expect(screen.getByText('0 confirmed')).toBeInTheDocument();

    const historyRegion = screen.getByRole('region', {
      name: 'Confirmed payment history',
    });
    expect(
      within(historyRegion).getByText('No confirmed payment history yet.'),
    ).toBeInTheDocument();

    const pendingRegion = screen.getByRole('region', {
      name: 'Pending payment requests',
    });
    expect(within(pendingRegion).getByText('Aarav → Meera')).toBeInTheDocument();
    expect(
      within(pendingRegion).getByRole('button', { name: /Confirm Received/i }),
    ).toBeInTheDocument();
  });

  it('preserves confirm and reject payment handlers inside pending payment requests', async () => {
    const user = userEvent.setup();
    const onConfirmPayment = vi.fn();
    const onRejectPayment = vi.fn();

    renderHome({
      notifications: [
        makeNotification({
          id: 'n-action-1',
          settlementId: 'set-action-1',
          groupId: 'grp-1',
          status: 'PENDING_CONFIRMATION',
        }),
      ],
      onConfirmPayment,
      onRejectPayment,
    });

    await user.click(screen.getByRole('button', { name: /Confirm Received/i }));
    expect(onConfirmPayment).toHaveBeenCalledWith(
      'grp-1',
      'set-action-1',
      'mem-meera',
    );

    await user.click(
      screen.getByRole('button', { name: /Reject \/ Not Received/i }),
    );
    expect(onRejectPayment).toHaveBeenCalledWith(
      'grp-1',
      'set-action-1',
      'mem-meera',
    );
  });

  it('shows only the 5 latest activities initially in chronological order and expands/collapses via View all', async () => {
    const user = userEvent.setup();
    const activities = makeActivities(8);

    renderHome({ activities });

    expect(screen.getByText('Latest 5 of 8')).toBeInTheDocument();
    const list = screen.getByTestId('recent-activity-list');
    expect(list).toHaveClass(
      'overflow-y-auto',
      'overscroll-contain',
      'max-h-72',
      'sm:max-h-80',
    );

    const initialItems = within(list).getAllByRole('listitem');
    expect(initialItems).toHaveLength(5);
    expect(initialItems[0]).toHaveTextContent('Chronological event #1');
    expect(initialItems[4]).toHaveTextContent('Chronological event #5');
    expect(within(list).queryByText(/Chronological event #6/)).toBeNull();

    // Directional styling and group/amount preservation
    expect(initialItems[0]).toHaveTextContent('+₹10');
    expect(initialItems[1]).toHaveTextContent('-₹20');
    expect(initialItems[0]).toHaveTextContent('College Friends');
    expect(initialItems[2]).toHaveTextContent('Daily Commute');

    // Expand to access older records
    const toggleBtn = screen.getByRole('button', { name: /View all \(8\)/i });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggleBtn);

    expect(screen.getByText('8 total')).toBeInTheDocument();
    const expandedItems = within(list).getAllByRole('listitem');
    expect(expandedItems).toHaveLength(8);
    expect(expandedItems[0]).toHaveTextContent('Chronological event #1');
    expect(expandedItems[7]).toHaveTextContent('Chronological event #8');

    // Collapse back to 5 latest
    const showLessBtn = screen.getByRole('button', { name: /Show less/i });
    expect(showLessBtn).toHaveAttribute('aria-expanded', 'true');
    await user.click(showLessBtn);

    expect(within(list).getAllByRole('listitem')).toHaveLength(5);
    expect(within(list).queryByText(/Chronological event #8/)).toBeNull();
  });

  it('omits View all toggle when there are 5 or fewer activities', () => {
    renderHome({ activities: makeActivities(5) });

    expect(screen.getByText('Latest 5 of 5')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('recent-activity-list')).getAllByRole('listitem'),
    ).toHaveLength(5);
    expect(screen.queryByRole('button', { name: /View all/i })).toBeNull();
  });

  it('preserves Recent activity loading, sync error, and empty states', () => {
    const { rerender } = renderHome({
      activities: [],
      groupsStatus: 'loading',
      financialStatuses: { 'grp-1': 'loading' },
    });
    expect(screen.getByText('Loading activity…')).toBeInTheDocument();

    rerender(
      <HomeScreen
        userName="Meera"
        groups={[SAMPLE_GROUP]}
        groupsStatus="success"
        activities={[]}
        homeProjection={SAMPLE_PROJECTION}
        financialStatuses={{ 'grp-1': 'error' }}
        onSelectGroup={vi.fn()}
      />,
    );
    expect(
      screen.getByText(
        'Activity is unavailable until the failed group sync succeeds.',
      ),
    ).toBeInTheDocument();

    rerender(
      <HomeScreen
        userName="Meera"
        groups={[SAMPLE_GROUP]}
        groupsStatus="success"
        activities={[]}
        homeProjection={SAMPLE_PROJECTION}
        financialStatuses={{ 'grp-1': 'success' }}
        onSelectGroup={vi.fn()}
      />,
    );
    expect(screen.getByText('No recent activity yet.')).toBeInTheDocument();
  });
});
