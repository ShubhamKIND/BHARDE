// @vitest-environment jsdom

/**
 * BHARDE Phase 5.9A Phase 4 — Direct UPI Entry Points, Intent Launch & Financial Lifecycle Tests
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useReducer } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupMember } from '../../data/mockData';
import * as paymentService from '../../lib/paymentDetailsService';
import {
  appFinancialReducer,
  createInitialAppState,
} from '../../utils/appReducer';
import { createEmptyFinancialState } from '../../utils/coordinator';
import { deriveGroupProjection, type GroupProjection } from '../../utils/projections';
import { GroupWorkspace } from '../GroupWorkspace';
import { PaymentNotificationsList } from '../PaymentNotificationsList';
import { RecordPaymentModal } from '../RecordPaymentModal';
import { clearPendingUpiIntent } from '../../utils/pendingUpiIntents';

const TEST_MEMBERS: GroupMember[] = [
  {
    id: 'mem-cf-1',
    userId: 'usr-shubham-1',
    groupId: 'college-friends',
    name: 'Shubham',
    role: 'MEMBER',
    isCurrentUser: true,
    direction: 'give',
    amountInr: 10,
  },
  {
    id: 'mem-cf-2',
    userId: 'usr-meera-2',
    groupId: 'college-friends',
    name: 'Meera',
    role: 'ADMIN',
    isCurrentUser: false,
    direction: 'receive',
    amountInr: 10,
  },
  {
    id: 'mem-cf-3',
    userId: 'usr-rohan-3',
    groupId: 'college-friends',
    name: 'Rohan',
    role: 'MEMBER',
    isCurrentUser: false,
    direction: 'settled',
    amountInr: 0,
  },
];

function DirectUpiHarness() {
  const [appState, dispatch] = useReducer(appFinancialReducer, undefined, () => {
    const base = createInitialAppState();
    const cleanBase = {
      ...base,
      financialStates: {
        ...base.financialStates,
        'college-friends': createEmptyFinancialState('college-friends'),
      },
      notifications: [],
      activities: [],
    };
    return appFinancialReducer(cleanBase, {
      type: 'ADD_RIDE',
      payload: {
        groupId: 'college-friends',
        totalPaise: 2000, // ₹20 ride paid by Meera -> Shubham owes ₹10
        paidByMemberId: 'mem-cf-2',
        paidByName: 'Meera',
        splitType: 'equal',
        shares: [
          { memberId: 'mem-cf-1', memberName: 'Shubham', amountPaise: 1000 },
          { memberId: 'mem-cf-2', memberName: 'Meera', amountPaise: 1000 },
        ],
        dateTimeIso: '2026-12-01T10:00:00.000Z',
        dateTimeLabel: 'Today, 10:00 AM',
        description: 'Campus Gate Auto',
      },
    });
  });

  const group = appState.groups.find((g) => g.id === 'college-friends')!;
  const projection = deriveGroupProjection(
    'college-friends',
    appState.financialStates['college-friends'],
    TEST_MEMBERS,
  );

  return (
    <div>
      <GroupWorkspace
        group={group}
        members={TEST_MEMBERS}
        projection={projection}
        activities={[...appState.activities]}
        notifications={[...appState.notifications]}
        activeSection="settlements"
        onSelectSection={() => {}}
        onBack={() => {}}
        onAddRide={() => {}}
        onReportPayment={(payload) => {
          dispatch({ type: 'REPORT_PAYMENT', ...payload });
          clearPendingUpiIntent('usr-shubham-1');
        }}
        onConfirmPayment={(groupId, settlementId, actorMemberId) =>
          dispatch({
            type: 'CONFIRM_PAYMENT',
            groupId,
            settlementId,
            actorMemberId,
          })
        }
        onRejectPayment={(groupId, settlementId, actorMemberId) =>
          dispatch({
            type: 'REJECT_PAYMENT',
            groupId,
            settlementId,
            actorMemberId,
          })
        }
      />

      <div data-testid="receiver-inbox">
        <PaymentNotificationsList
          notifications={appState.notifications}
          currentUserMemberIdsByGroup={{ 'college-friends': 'mem-cf-2' }}
          onConfirmPayment={(groupId, settlementId, actorMemberId) =>
            dispatch({
              type: 'CONFIRM_PAYMENT',
              groupId,
              settlementId,
              actorMemberId,
            })
          }
          onRejectPayment={(groupId, settlementId, actorMemberId) =>
            dispatch({
              type: 'REJECT_PAYMENT',
              groupId,
              settlementId,
              actorMemberId,
            })
          }
        />
      </div>
    </div>
  );
}

describe('Phase 5.9A Phase 4 — Payment Entry Points & UPI Intent Verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('1. Outstanding Debts Pay via UPI opens DIRECT_UPI modal with recipient UPI, QR, and amount', async () => {
    const fetchSpy = vi
      .spyOn(paymentService, 'fetchCoMemberPaymentDetails')
      .mockResolvedValue({
        'usr-meera-2': {
          userId: 'usr-meera-2',
          upiId: 'meera@okicici',
          upiQrPath: 'usr-meera-2/qr.png',
          qrSignedUrl: 'https://storage.example.com/meera-qr.png',
        },
      });

    const user = userEvent.setup();
    render(<DirectUpiHarness />);

    const payButtons = screen.getAllByRole('button', { name: /^Pay via UPI$/i });
    // First "Pay via UPI" button belongs to Outstanding Debts
    await user.click(payButtons[0]);

    expect(fetchSpy).toHaveBeenCalledWith(['usr-meera-2']);
    await waitFor(() => {
      expect(screen.getByText('meera@okicici')).toBeInTheDocument();
    });
    expect(screen.getByAltText("Meera's UPI QR")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Pay ₹10 via UPI/i })).toBeInTheDocument();
    // Should NOT render Manual Record radios initially in DIRECT_UPI mode
    expect(screen.queryByRole('radio', { name: /Cash/i })).not.toBeInTheDocument();
  });

  it('2. Smart Settlement Pay via UPI opens DIRECT_UPI modal, reports payment, and removes suggestion only after receiver confirmation', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'usr-meera-2': {
        userId: 'usr-meera-2',
        upiId: 'meera@okicici',
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });

    const user = userEvent.setup();
    render(<DirectUpiHarness />);

    // Both Outstanding Debts and Smart Settlement have Pay via UPI
    const payButtons = screen.getAllByRole('button', { name: /^Pay via UPI$/i });
    expect(payButtons).toHaveLength(2);

    // Click the Smart Settlement "Pay via UPI" button (second one)
    await user.click(payButtons[1]);

    await waitFor(() => {
      expect(screen.getByText('meera@okicici')).toBeInTheDocument();
    });

    // Launch UPI Intent -> transitions to return_prompt without updating ledger
    await user.click(screen.getByRole('button', { name: /Pay ₹10 via UPI/i }));
    expect(
      screen.getByText(/Did you successfully complete the UPI payment of ₹10 to Meera\?/i),
    ).toBeInTheDocument();

    // Ledger / outstanding debt is NOT prematurely reduced
    expect(screen.getByText(/Available: ₹10/i)).toBeInTheDocument();

    // Window focus / visibilitychange return does NOT auto-submit report
    fireEvent(window, new Event('focus'));
    fireEvent(document, new Event('visibilitychange'));
    expect(screen.queryByText(/Pending confirmation from Meera/i)).not.toBeInTheDocument();

    // Enter UTR and confirm "Yes, I made the payment"
    await user.type(screen.getByLabelText(/UPI Transaction Reference/i), 'UTR424242');
    await user.click(screen.getByRole('button', { name: /Yes, I made the payment/i }));

    // Now payment is PENDING: Available becomes ₹0 and Smart Settlement hides duplicate Pay button
    expect(screen.getAllByText(/Pending confirmation from Meera/i).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole('button', { name: /^Pay via UPI$/i })).not.toBeInTheDocument();
    // Smart settlement still displays Shubham -> Meera until receiver actually confirms
    const smartSettlementContainer = screen
      .getByRole('heading', { name: /Smart settlement/i })
      .closest('div')?.parentElement as HTMLElement;
    expect(within(smartSettlementContainer).getByText(/Shubham → Meera/i)).toBeInTheDocument();

    // Receiver (Meera) confirms actual receipt -> ledger updates & Smart Settlement settles!
    await user.click(screen.getByRole('button', { name: /Confirm Received/i }));

    expect(within(smartSettlementContainer).queryByText(/Shubham → Meera/i)).not.toBeInTheDocument();
    expect(screen.getByText(/All balances in College Friends are settled\./i)).toBeInTheDocument();
  });

  it('3. Smart Settlement suppresses Pay via UPI for indirect multi-party transfers with no direct ride debt', () => {
    const mockProjection: GroupProjection = {
      groupId: 'college-friends',
      memberBalances: [
        { memberId: 'mem-cf-1', displayName: 'Shubham', netPaise: -1000 },
        { memberId: 'mem-cf-2', displayName: 'Meera', netPaise: 0 },
        { memberId: 'mem-cf-3', displayName: 'Rohan', netPaise: 1000 },
      ],
      currentUserNetPaise: -1000,
      direction: 'give',
      absNetPaise: 1000,
      totalMembersOwePaise: 1000,
      totalMembersReceivePaise: 1000,
      // Multilateral net suggests Shubham -> Rohan, while direct ride debt is Shubham -> Meera
      smartSettlements: [
        {
          fromMemberId: 'mem-cf-1',
          fromDisplayName: 'Shubham',
          toMemberId: 'mem-cf-3',
          toDisplayName: 'Rohan',
          amountPaise: 1000,
        },
      ],
      rideHistory: [],
      settlements: [],
      outstandingDebts: [
        {
          debtorMemberId: 'mem-cf-1',
          debtorDisplayName: 'Shubham',
          creditorMemberId: 'mem-cf-2',
          creditorDisplayName: 'Meera',
          availablePaise: 1000,
          confirmedPaidPaise: 0,
          pendingReservedPaise: 0,
        },
      ],
    };

    render(
      <GroupWorkspace
        group={{
          id: 'college-friends',
          name: 'College Friends',
          memberCount: 3,
          direction: 'give',
          amountInr: 10,
          lastRideLabel: 'Today',
        }}
        members={TEST_MEMBERS}
        projection={mockProjection}
        activities={[]}
        notifications={[]}
        activeSection="settlements"
        onSelectSection={() => {}}
        onBack={() => {}}
        onAddRide={() => {}}
        onReportPayment={vi.fn()}
      />,
    );

    // Only Outstanding Debts (Shubham -> Meera) has Pay via UPI; Smart Settlement (Shubham -> Rohan) does not
    expect(screen.getAllByRole('button', { name: /^Pay via UPI$/i })).toHaveLength(1);
    expect(
      screen.getByText(/Net group transfer — settle direct ride debts above/i),
    ).toBeInTheDocument();
  });

  it('4. RecordPaymentModal uses buildUpiIntentUri, handles launch failure, guards duplicate submit, and checks stale balance', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'usr-meera-2': {
        userId: 'usr-meera-2',
        upiId: 'meera@okicici',
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });

    const failingLaunch = vi.fn(() => {
      throw new Error('No UPI handler');
    });
    const onSubmitMock = vi.fn();
    const user = userEvent.setup();

    const { rerender } = render(
      <RecordPaymentModal
        groupId="college-friends"
        groupName="College & Hostel"
        debt={{
          debtorMemberId: 'mem-cf-1',
          debtorDisplayName: 'Shubham',
          creditorMemberId: 'mem-cf-2',
          creditorDisplayName: 'Meera',
          availablePaise: 1500,
          confirmedPaidPaise: 0,
          pendingReservedPaise: 0,
        }}
        members={TEST_MEMBERS}
        initialAmountPaise={1050}
        onLaunchUpiUri={failingLaunch}
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('meera@okicici')).toBeInTheDocument();
    });

    // Launch fails -> stays on form and shows clear error instead of moving to return_prompt
    await user.click(screen.getByRole('button', { name: /Pay ₹10\.50 via UPI/i }));
    expect(failingLaunch).toHaveBeenCalledWith(
      'upi://pay?pa=meera%40okicici&pn=Meera&am=10.50&cu=INR',
    );
    expect(screen.getByText(/Could not open a compatible UPI app/i)).toBeInTheDocument();
    expect(
      screen.queryByText(/Did you successfully complete the UPI payment/i),
    ).not.toBeInTheDocument();

    // Now simulate successful launch
    const okLaunch = vi.fn();
    rerender(
      <RecordPaymentModal
        groupId="college-friends"
        groupName="College & Hostel"
        debt={{
          debtorMemberId: 'mem-cf-1',
          debtorDisplayName: 'Shubham',
          creditorMemberId: 'mem-cf-2',
          creditorDisplayName: 'Meera',
          availablePaise: 1500,
          confirmedPaidPaise: 0,
          pendingReservedPaise: 0,
        }}
        members={TEST_MEMBERS}
        initialAmountPaise={1050}
        onLaunchUpiUri={okLaunch}
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Pay ₹10\.50 via UPI/i }));
    expect(
      screen.getByText(/Did you successfully complete the UPI payment/i),
    ).toBeInTheDocument();

    // Simulate background balance drop below ₹10.50 while user was in UPI app
    rerender(
      <RecordPaymentModal
        groupId="college-friends"
        groupName="College & Hostel"
        debt={{
          debtorMemberId: 'mem-cf-1',
          debtorDisplayName: 'Shubham',
          creditorMemberId: 'mem-cf-2',
          creditorDisplayName: 'Meera',
          availablePaise: 500,
          confirmedPaidPaise: 1000,
          pendingReservedPaise: 0,
        }}
        members={TEST_MEMBERS}
        initialAmountPaise={1050}
        onLaunchUpiUri={okLaunch}
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    await user.click(screen.getByRole('button', { name: /Yes, I made the payment/i }));
    expect(onSubmitMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Outstanding balance changed to ₹5/i)).toBeInTheDocument();

    // Restore sufficient balance and double-click "Yes" rapidly -> submits strictly once
    rerender(
      <RecordPaymentModal
        groupId="college-friends"
        groupName="College & Hostel"
        debt={{
          debtorMemberId: 'mem-cf-1',
          debtorDisplayName: 'Shubham',
          creditorMemberId: 'mem-cf-2',
          creditorDisplayName: 'Meera',
          availablePaise: 1500,
          confirmedPaidPaise: 0,
          pendingReservedPaise: 0,
        }}
        members={TEST_MEMBERS}
        initialAmountPaise={1050}
        onLaunchUpiUri={okLaunch}
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    const yesBtn = screen.getByRole('button', { name: /Yes, I made the payment/i });
    await user.dblClick(yesBtn);
    expect(onSubmitMock).toHaveBeenCalledTimes(1);
    expect(onSubmitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaise: 1050,
        paymentMethod: 'MANUAL_UPI',
      }),
    );
  });

  it('5. Partial Direct UPI payment: rejection restores available debt without ledger change; confirmation updates remaining balance to ₹4', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'usr-meera-2': {
        userId: 'usr-meera-2',
        upiId: 'meera@okicici',
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });

    const user = userEvent.setup();
    render(<DirectUpiHarness />);

    const smartContainer = screen
      .getByRole('heading', { name: /Smart settlement/i })
      .closest('div')?.parentElement as HTMLElement;

    // 1. Open via Outstanding Debts Pay via UPI and make a partial ₹6 payment (out of ₹10)
    await user.click(screen.getAllByRole('button', { name: /^Pay via UPI$/i })[0]);
    await waitFor(() => {
      expect(screen.getByText('meera@okicici')).toBeInTheDocument();
    });

    const amountInput = screen.getByLabelText(/Amount \(INR\)/i);
    await user.clear(amountInput);
    await user.type(amountInput, '6');
    expect(screen.getByText(/Estimated remaining balance:/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Pay ₹6 via UPI/i }));
    await user.click(screen.getByRole('button', { name: /Yes, I made the payment/i }));

    // Pending reservation leaves Available: ₹4, Smart Settlement still shows ₹10
    expect(screen.getByText(/Available: ₹4/i)).toBeInTheDocument();
    expect(within(smartContainer).getByText('₹10')).toBeInTheDocument();

    // 2. Receiver rejects the ₹6 claim -> reserved balance returns to ₹10, net balance unchanged
    const receiverInbox = screen.getByTestId('receiver-inbox');
    await user.click(within(receiverInbox).getByRole('button', { name: /Reject/i }));
    expect(screen.getByText(/Available: ₹10/i)).toBeInTheDocument();
    expect(within(smartContainer).getByText('₹10')).toBeInTheDocument();

    // 3. Payer retries partial ₹6 via Smart Settlement Pay via UPI -> receiver confirms -> balance updates to ₹4
    await user.click(within(smartContainer).getByRole('button', { name: /^Pay via UPI$/i }));
    await waitFor(() => {
      expect(screen.getByText('meera@okicici')).toBeInTheDocument();
    });
    const retryInput = screen.getByLabelText(/Amount \(INR\)/i);
    await user.clear(retryInput);
    await user.type(retryInput, '6');
    await user.click(screen.getByRole('button', { name: /Pay ₹6 via UPI/i }));
    await user.click(screen.getByRole('button', { name: /Yes, I made the payment/i }));

    await user.click(within(receiverInbox).getByRole('button', { name: /Confirm Received/i }));
    expect(screen.getByText(/Available: ₹4/i)).toBeInTheDocument();
    expect(within(smartContainer).getByText('₹4')).toBeInTheDocument();
  });
});
