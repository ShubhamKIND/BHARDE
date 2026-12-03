// @vitest-environment jsdom

/**
 * BHARDE Phase 4.5 — Mounted UI Component Tests for Two-Party Offline Payments
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useReducer } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOCK_GROUP_MEMBERS } from '../../data/mockData';
import { appFinancialReducer, createInitialAppState } from '../../utils/appReducer';
import { deriveGroupProjection } from '../../utils/projections';
import { GroupWorkspace } from '../GroupWorkspace';
import { PaymentNotificationsList } from '../PaymentNotificationsList';

afterEach(() => {
  cleanup();
});

function OfflinePaymentUiHarness() {
  const [appState, dispatch] = useReducer(
    appFinancialReducer,
    undefined,
    () => {
      // Seed with a ride where Meera paid ₹200 for Shubham + Meera (Shubham owes ₹100)
      return appFinancialReducer(createInitialAppState(), {
        type: 'ADD_RIDE',
        payload: {
          groupId: 'college-friends',
          totalPaise: 20000,
          paidByMemberId: 'mem-cf-2',
          paidByName: 'Meera',
          splitType: 'equal',
          shares: [
            { memberId: 'mem-cf-1', memberName: 'Shubham', amountPaise: 10000 },
            { memberId: 'mem-cf-2', memberName: 'Meera', amountPaise: 10000 },
          ],
          dateTimeIso: '2026-11-28T13:00:00.000Z',
          dateTimeLabel: 'Today, 1:00 PM',
          description: 'Campus to Station',
        },
      });
    },
  );

  const group = appState.groups.find((g) => g.id === 'college-friends')!;
  const projection = deriveGroupProjection(
    'college-friends',
    appState.financialStates['college-friends'],
    MOCK_GROUP_MEMBERS,
  );

  return (
    <div>
      <GroupWorkspace
        group={group}
        members={MOCK_GROUP_MEMBERS}
        projection={projection}
        activities={[...appState.activities]}
        notifications={[...appState.notifications]}
        activeSection="settlements"
        onSelectSection={() => {}}
        onBack={() => {}}
        onAddRide={() => {}}
        onReportPayment={(payload) =>
          dispatch({ type: 'REPORT_PAYMENT', ...payload })
        }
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

      {/* Simulated receiver view for Meera (mem-cf-2) to test receiver confirmation */}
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

describe('Offline Payment UI Flow (Payer reports -> Receiver confirms/rejects)', () => {
  it('allows debtor to report a partial Cash payment, prevents payer self-confirm, and updates after receiver confirms', async () => {
    const user = userEvent.setup();
    render(<OfflinePaymentUiHarness />);

    // Debtor sees Record Payment button on outstanding debt
    await user.click(screen.getByRole('button', { name: /Record Payment/i }));

    // Fill partial ₹40 Cash payment with note
    const amountInput = screen.getByLabelText(/Amount \(INR\)/i);
    await user.clear(amountInput);
    await user.type(amountInput, '40');
    await user.type(screen.getByLabelText(/Note/i), 'Paid in cash');
    await user.click(
      screen.getByRole('button', { name: /Submit Payment Report/i }),
    );

    // Payer sees pending message, NOT Confirm Received
    expect(
      screen.getByText(/Pending confirmation from Meera/i),
    ).toBeVisible();

    // Receiver (Meera) confirms receipt in receiver inbox
    await user.click(screen.getByRole('button', { name: /Confirm Received/i }));

    // Remaining available debt drops from ₹100 to ₹60
    expect(screen.getByText(/Available: ₹60/i)).toBeVisible();
  });

  it('allows Manual UPI reporting and releases reservation when receiver rejects', async () => {
    const user = userEvent.setup();
    render(<OfflinePaymentUiHarness />);

    await user.click(screen.getByRole('button', { name: /Record Payment/i }));
    await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));
    await user.click(
      screen.getByRole('button', { name: /Submit Payment Report/i }),
    );

    await user.click(
      screen.getByRole('button', { name: /Reject \/ Not Received/i }),
    );

    expect(
      screen.getByText(/Marked as not received by Meera/i),
    ).toBeVisible();
    expect(screen.getByText(/Available: ₹100/i)).toBeVisible();
  });

  it('prevents duplicate confirmation actions while request is in flight and clears state on completion', async () => {
    const user = userEvent.setup();
    let resolveConfirm: () => void = () => {};
    const confirmPromise = new Promise<void>((resolve) => {
      resolveConfirm = resolve;
    });
    const confirmSpy = vi.fn().mockReturnValue(confirmPromise);

    const mockNotifs = [
      {
        id: 'notif-flight-1',
        settlementId: 'set-flight-1',
        groupId: 'college-friends',
        groupName: 'College Friends',
        payerMemberId: 'mem-cf-1',
        payerNameSnapshot: 'Shubham',
        recipientMemberId: 'mem-cf-2',
        recipientNameSnapshot: 'Meera',
        amountPaise: 4000,
        paymentMethod: 'CASH' as const,
        status: 'PENDING_CONFIRMATION' as const,
        createdAtIso: '2026-11-28T13:00:00.000Z',
      },
    ];

    render(
      <PaymentNotificationsList
        notifications={mockNotifs}
        currentUserMemberIdsByGroup={{ 'college-friends': 'mem-cf-2' }}
        onConfirmPayment={confirmSpy}
        onRejectPayment={vi.fn()}
      />,
    );

    const confirmBtn = screen.getByRole('button', { name: /Confirm Received/i });
    const rejectBtn = screen.getByRole('button', { name: /Reject \/ Not Received/i });

    // Click confirm once
    await user.click(confirmBtn);

    expect(confirmSpy).toHaveBeenCalledTimes(1);

    // Both buttons should now be disabled and show loading state
    expect(confirmBtn).toBeDisabled();
    expect(rejectBtn).toBeDisabled();
    expect(screen.getByText(/Confirming…/i)).toBeInTheDocument();

    // Click again while in-flight — should not call confirmSpy again
    await user.click(confirmBtn);
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    // Resolve the promise
    resolveConfirm();
    await waitFor(() => {
      expect(confirmBtn).not.toBeDisabled();
      expect(screen.queryByText(/Confirming…/i)).toBeNull();
    });
  });

  it('clears loading state via finally when action fails', async () => {
    const user = userEvent.setup();
    let rejectAction: (err: Error) => void = () => {};
    const rejectPromise = new Promise<void>((_, reject) => {
      rejectAction = reject;
    });
    const confirmSpy = vi.fn().mockReturnValue(rejectPromise);

    const mockNotifs = [
      {
        id: 'notif-flight-2',
        settlementId: 'set-flight-2',
        groupId: 'college-friends',
        groupName: 'College Friends',
        payerMemberId: 'mem-cf-1',
        payerNameSnapshot: 'Shubham',
        recipientMemberId: 'mem-cf-2',
        recipientNameSnapshot: 'Meera',
        amountPaise: 4000,
        paymentMethod: 'CASH' as const,
        status: 'PENDING_CONFIRMATION' as const,
        createdAtIso: '2026-11-28T13:00:00.000Z',
      },
    ];

    render(
      <PaymentNotificationsList
        notifications={mockNotifs}
        currentUserMemberIdsByGroup={{ 'college-friends': 'mem-cf-2' }}
        onConfirmPayment={confirmSpy}
        onRejectPayment={vi.fn()}
      />,
    );

    const confirmBtn = screen.getByRole('button', { name: /Confirm Received/i });
    await user.click(confirmBtn);

    expect(confirmBtn).toBeDisabled();
    expect(screen.getByText(/Confirming…/i)).toBeInTheDocument();

    // Reject the promise with an error
    rejectAction(new Error('Network error'));

    // Should clear loading and restore button
    await waitFor(() => {
      expect(confirmBtn).not.toBeDisabled();
      expect(screen.queryByText(/Confirming…/i)).toBeNull();
    });
  });
});
