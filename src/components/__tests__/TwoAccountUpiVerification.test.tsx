// @vitest-environment jsdom

/**
 * BHARDE — Stage 4: Two-Account UPI Configuration Verification Tests
 *
 * Verifies recipient payment experience using two synthetic account configurations:
 * - Member One: UPI ID only (recipient-one@exampleupi)
 * - Member Two: QR image only (upi-qr-codes/00000000-.../qr-fixture.png)
 */

import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupMember } from '../../data/mockData';
import * as paymentService from '../../lib/paymentDetailsService';
import type { OutstandingDebtSummary } from '../../utils/projections';
import { RecordPaymentModal } from '../RecordPaymentModal';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// Synthetic Two-Account Configuration Fixtures
const MEMBER_ONE_USER_ID = '00000000-0000-4000-8000-000000000101';
const MEMBER_ONE_MEMBER_ID = '00000000-0000-4000-8000-000000000201';
const MEMBER_ONE_UPI_ID = 'recipient-one@exampleupi';

const MEMBER_TWO_USER_ID = '00000000-0000-4000-8000-000000000102';
const MEMBER_TWO_MEMBER_ID = '00000000-0000-4000-8000-000000000202';
const MEMBER_TWO_QR_PATH = '00000000-0000-4000-8000-000000000102/qr-fixture.png';
const MEMBER_TWO_QR_SIGNED_URL =
  'https://storage.example.test/v1/object/sign/upi-qr-codes/00000000-0000-4000-8000-000000000102/qr-fixture.png?token=synthetic-test-token';

const TEST_GROUP_ID = '00000000-0000-4000-8000-000000000301';

const TEST_MEMBERS: GroupMember[] = [
  {
    id: MEMBER_ONE_MEMBER_ID,
    userId: MEMBER_ONE_USER_ID,
    groupId: TEST_GROUP_ID,
    name: 'Member One',
    role: 'ADMIN',
    direction: 'settled',
    amountInr: 0,
  },
  {
    id: MEMBER_TWO_MEMBER_ID,
    userId: MEMBER_TWO_USER_ID,
    groupId: TEST_GROUP_ID,
    name: 'Member Two',
    role: 'MEMBER',
    direction: 'settled',
    amountInr: 0,
  },
];

describe('Stage 4 — Two-Account UPI Configuration Verification', () => {
  let user: ReturnType<typeof userEvent.setup>;

  beforeEach(() => {
    vi.clearAllMocks();
    user = userEvent.setup();
  });

  describe('Direction 1: Member One as Recipient (Payer: Member Two)', () => {
    const debtToMemberOne: OutstandingDebtSummary = {
      debtorMemberId: MEMBER_TWO_MEMBER_ID,
      debtorDisplayName: 'Member Two',
      creditorMemberId: MEMBER_ONE_MEMBER_ID,
      creditorDisplayName: 'Member One',
      availablePaise: 40000, // ₹400
      confirmedPaidPaise: 0,
      pendingReservedPaise: 0,
    };

    it('displays Member One UPI ID in Manual UPI mode and supports copying', async () => {
      vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
        [MEMBER_ONE_USER_ID]: {
          userId: MEMBER_ONE_USER_ID,
          upiId: MEMBER_ONE_UPI_ID,
          upiQrPath: null,
          qrSignedUrl: null,
        },
      });

      const writeTextMock = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: writeTextMock },
        configurable: true,
        writable: true,
      });

      render(
        <RecordPaymentModal
          groupId={TEST_GROUP_ID}
          groupName="Sample Commuter Group"
          debt={debtToMemberOne}
          members={TEST_MEMBERS}
          mode="MANUAL_RECORD"
          onClose={vi.fn()}
          onSubmit={vi.fn()}
        />,
      );

      // Select Manual UPI
      await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));

      // Recipient name and UPI ID are visible
      expect(screen.getByText('Member One')).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByText(MEMBER_ONE_UPI_ID)).toBeInTheDocument();
      });

      // QR image is NOT rendered since Member One has no QR
      expect(screen.queryByAltText("Member One's UPI QR")).not.toBeInTheDocument();

      // Copy UPI ID
      const copyBtn = screen.getByRole('button', { name: /Copy/i });
      await user.click(copyBtn);
      expect(writeTextMock).toHaveBeenCalledWith(MEMBER_ONE_UPI_ID);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Copied!/i })).toBeInTheDocument();
      });
    });

    it('enables Direct UPI Intent with correct recipient and amount, and preserves confirmation rules', async () => {
      vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
        [MEMBER_ONE_USER_ID]: {
          userId: MEMBER_ONE_USER_ID,
          upiId: MEMBER_ONE_UPI_ID,
          upiQrPath: null,
          qrSignedUrl: null,
        },
      });

      const onSubmitMock = vi.fn();
      let launchedUri: string | null = null;

      render(
        <RecordPaymentModal
          groupId={TEST_GROUP_ID}
          groupName="Sample Commuter Group"
          debt={debtToMemberOne}
          members={TEST_MEMBERS}
          mode="DIRECT_UPI"
          onClose={vi.fn()}
          onSubmit={onSubmitMock}
          onLaunchUpiUri={(uri) => {
            launchedUri = uri;
          }}
        />,
      );

      // Direct UPI action is available
      const payButton = await screen.findByRole('button', { name: /Pay ₹400 via UPI/i });
      expect(payButton).toBeInTheDocument();

      // Launch UPI
      await user.click(payButton);

      // Verify generated intent URI parameters
      expect(launchedUri).toBeTruthy();
      const u = new URL(launchedUri!);
      expect(u.protocol).toBe('upi:');
      expect(u.searchParams.get('pa')).toBe(MEMBER_ONE_UPI_ID);
      expect(u.searchParams.get('pn')).toBe('Member One');
      expect(u.searchParams.get('am')).toBe('400.00');
      expect(u.searchParams.get('cu')).toBe('INR');
      expect(u.searchParams.has('tn')).toBe(false);

      // Enters return prompt: external return is not automatic proof
      expect(
        screen.getByText(/Did you successfully complete the UPI payment of ₹400 to Member One\?/i),
      ).toBeInTheDocument();

      // Click "No, I didn't pay"
      await user.click(screen.getByText("No, I didn't pay"));
      expect(onSubmitMock).not.toHaveBeenCalled();

      // Launch again and click "Yes, I made the payment"
      await user.click(screen.getByRole('button', { name: /Pay ₹400 via UPI/i }));
      await user.click(screen.getByText('Yes, I made the payment'));

      // Submits payment report for Member One to confirm
      expect(onSubmitMock).toHaveBeenCalledWith({
        groupId: TEST_GROUP_ID,
        payerMemberId: MEMBER_TWO_MEMBER_ID,
        recipientMemberId: MEMBER_ONE_MEMBER_ID,
        amountPaise: 40000,
        paymentMethod: 'MANUAL_UPI',
        note: undefined,
        transactionReference: undefined,
      });
    });
  });

  describe('Direction 2: Member Two as Recipient (Payer: Member One)', () => {
    const debtToMemberTwo: OutstandingDebtSummary = {
      debtorMemberId: MEMBER_ONE_MEMBER_ID,
      debtorDisplayName: 'Member One',
      creditorMemberId: MEMBER_TWO_MEMBER_ID,
      creditorDisplayName: 'Member Two',
      availablePaise: 60000, // ₹600
      confirmedPaidPaise: 0,
      pendingReservedPaise: 0,
    };

    it('renders Member Two QR image in Manual UPI mode and indicates no UPI ID', async () => {
      vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
        [MEMBER_TWO_USER_ID]: {
          userId: MEMBER_TWO_USER_ID,
          upiId: null,
          upiQrPath: MEMBER_TWO_QR_PATH,
          qrSignedUrl: MEMBER_TWO_QR_SIGNED_URL,
        },
      });

      render(
        <RecordPaymentModal
          groupId={TEST_GROUP_ID}
          groupName="Sample Commuter Group"
          debt={debtToMemberTwo}
          members={TEST_MEMBERS}
          mode="MANUAL_RECORD"
          onClose={vi.fn()}
          onSubmit={vi.fn()}
        />,
      );

      // Select Manual UPI
      await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));

      // Shows "Not provided" for UPI ID
      await waitFor(() => {
        expect(
          screen.getByText(/Not provided \(use Cash or Manual UPI\)/i),
        ).toBeInTheDocument();
      });

      // Shows QR image preview
      const qrImg = screen.getByAltText("Member Two's UPI QR");
      expect(qrImg).toBeInTheDocument();
      expect(qrImg).toHaveAttribute('src', MEMBER_TWO_QR_SIGNED_URL);
    });

    it('disables Direct UPI intent for QR-only recipient, shows fallback guidance, and allows manual report', async () => {
      vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
        [MEMBER_TWO_USER_ID]: {
          userId: MEMBER_TWO_USER_ID,
          upiId: null,
          upiQrPath: MEMBER_TWO_QR_PATH,
          qrSignedUrl: MEMBER_TWO_QR_SIGNED_URL,
        },
      });

      const onSubmitMock = vi.fn();

      render(
        <RecordPaymentModal
          groupId={TEST_GROUP_ID}
          groupName="Sample Commuter Group"
          debt={debtToMemberTwo}
          members={TEST_MEMBERS}
          mode="DIRECT_UPI"
          onClose={vi.fn()}
          onSubmit={onSubmitMock}
        />,
      );

      // Wait for details to load
      await waitFor(() => {
        expect(screen.getByText(/QR-Only Recipient/i)).toBeInTheDocument();
      });

      // Fallback banner explaining that Member Two has provided a QR but no UPI ID
      expect(
        screen.getByText(
          /Member Two has provided a QR code but no UPI ID\. Scan the QR code above with any UPI app to pay, then submit your payment report below\./i,
        ),
      ).toBeInTheDocument();

      // QR Image is rendered
      const qrImg = screen.getByAltText("Member Two's UPI QR");
      expect(qrImg).toBeInTheDocument();
      expect(qrImg).toHaveAttribute('src', MEMBER_TWO_QR_SIGNED_URL);

      // Direct UPI button ("Pay via UPI") is NOT available
      expect(screen.queryByRole('button', { name: /Pay via UPI/i })).not.toBeInTheDocument();

      // Submit Payment Report button IS available
      const submitBtn = screen.getByRole('button', { name: /Submit Payment Report/i });
      expect(submitBtn).toBeInTheDocument();

      // Submit payment report
      await user.click(submitBtn);

      expect(onSubmitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          groupId: TEST_GROUP_ID,
          payerMemberId: MEMBER_ONE_MEMBER_ID,
          recipientMemberId: MEMBER_TWO_MEMBER_ID,
          amountPaise: 60000,
        }),
      );
    });
  });
});
