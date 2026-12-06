// @vitest-environment jsdom

/**
 * BHARDE — Stage 4: Two-Account UPI Configuration Verification Tests
 *
 * Verifies recipient payment experience using the two real Oyee account configurations:
 * - Pushpa: UPI ID only (pushpa@ybl)
 * - Shubhu Kinderjoy: QR image only (upi-qr-codes/96b465b6-.../qr.png)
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

// Live Oyee Member Configuration Fixtures
const PUSHPA_USER_ID = '5fe7a792-2df7-419b-9a2c-98e6178457e4';
const PUSHPA_MEMBER_ID = '2d82dc3a-7435-4597-8e45-7f1dcfb3d2b5';
const PUSHPA_UPI_ID = 'pushpa@ybl';

const SHUBHU_USER_ID = '96b465b6-9b27-4d0a-b593-3bb30937f6f7';
const SHUBHU_MEMBER_ID = '266ffcd0-ce19-41c4-8d08-04bbcf165c14';
const SHUBHU_QR_PATH = '96b465b6-9b27-4d0a-b593-3bb30937f6f7/qr-1796473703891-f876b326-ae1.png';
const SHUBHU_QR_SIGNED_URL =
  'https://kofhqrljewzcplsmetdn.supabase.co/storage/v1/object/sign/upi-qr-codes/96b465b6/qr.png?token=mocked-jwt';

const OYEE_GROUP_ID = 'fde98dfe-0a63-4f85-9827-498fb4207d75';

const OYEE_MEMBERS: GroupMember[] = [
  {
    id: PUSHPA_MEMBER_ID,
    userId: PUSHPA_USER_ID,
    groupId: OYEE_GROUP_ID,
    name: 'Pushpa',
    role: 'ADMIN',
    direction: 'settled',
    amountInr: 0,
  },
  {
    id: SHUBHU_MEMBER_ID,
    userId: SHUBHU_USER_ID,
    groupId: OYEE_GROUP_ID,
    name: 'Shubhu Kinderjoy',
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

  describe('Direction 1: Pushpa as Recipient (Payer: Shubhu Kinderjoy)', () => {
    const debtToPushpa: OutstandingDebtSummary = {
      debtorMemberId: SHUBHU_MEMBER_ID,
      debtorDisplayName: 'Shubhu Kinderjoy',
      creditorMemberId: PUSHPA_MEMBER_ID,
      creditorDisplayName: 'Pushpa',
      availablePaise: 40000, // ₹400
      confirmedPaidPaise: 0,
      pendingReservedPaise: 0,
    };

    it('displays Pushpa UPI ID in Manual UPI mode and supports copying', async () => {
      vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
        [PUSHPA_USER_ID]: {
          userId: PUSHPA_USER_ID,
          upiId: PUSHPA_UPI_ID,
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
          groupId={OYEE_GROUP_ID}
          groupName="Oyee"
          debt={debtToPushpa}
          members={OYEE_MEMBERS}
          mode="MANUAL_RECORD"
          onClose={vi.fn()}
          onSubmit={vi.fn()}
        />,
      );

      // Select Manual UPI
      await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));

      // Recipient name and UPI ID are visible
      expect(screen.getByText('Pushpa')).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByText(PUSHPA_UPI_ID)).toBeInTheDocument();
      });

      // QR image is NOT rendered since Pushpa has no QR
      expect(screen.queryByAltText("Pushpa's UPI QR")).not.toBeInTheDocument();

      // Copy UPI ID
      const copyBtn = screen.getByRole('button', { name: /Copy/i });
      await user.click(copyBtn);
      expect(writeTextMock).toHaveBeenCalledWith(PUSHPA_UPI_ID);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Copied!/i })).toBeInTheDocument();
      });
    });

    it('enables Direct UPI Intent with correct recipient and amount, and preserves confirmation rules', async () => {
      vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
        [PUSHPA_USER_ID]: {
          userId: PUSHPA_USER_ID,
          upiId: PUSHPA_UPI_ID,
          upiQrPath: null,
          qrSignedUrl: null,
        },
      });

      const onSubmitMock = vi.fn();
      let launchedUri: string | null = null;

      render(
        <RecordPaymentModal
          groupId={OYEE_GROUP_ID}
          groupName="Oyee"
          debt={debtToPushpa}
          members={OYEE_MEMBERS}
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
      expect(u.searchParams.get('pa')).toBe(PUSHPA_UPI_ID);
      expect(u.searchParams.get('pn')).toBe('Pushpa');
      expect(u.searchParams.get('am')).toBe('400.00');
      expect(u.searchParams.get('cu')).toBe('INR');
      expect(u.searchParams.get('tn')).toBe('BHARDE settlement: Oyee');

      // Enters return prompt: external return is not automatic proof
      expect(
        screen.getByText(/Did you successfully complete the UPI payment of ₹400 to Pushpa\?/i),
      ).toBeInTheDocument();

      // Click "No, I didn't pay"
      await user.click(screen.getByText("No, I didn't pay"));
      expect(onSubmitMock).not.toHaveBeenCalled();

      // Launch again and click "Yes, I made the payment"
      await user.click(screen.getByRole('button', { name: /Pay ₹400 via UPI/i }));
      await user.click(screen.getByText('Yes, I made the payment'));

      // Submits payment report for Pushpa to confirm
      expect(onSubmitMock).toHaveBeenCalledWith({
        groupId: OYEE_GROUP_ID,
        payerMemberId: SHUBHU_MEMBER_ID,
        recipientMemberId: PUSHPA_MEMBER_ID,
        amountPaise: 40000,
        paymentMethod: 'MANUAL_UPI',
        note: undefined,
        transactionReference: undefined,
      });
    });
  });

  describe('Direction 2: Shubhu Kinderjoy as Recipient (Payer: Pushpa)', () => {
    const debtToShubhu: OutstandingDebtSummary = {
      debtorMemberId: PUSHPA_MEMBER_ID,
      debtorDisplayName: 'Pushpa',
      creditorMemberId: SHUBHU_MEMBER_ID,
      creditorDisplayName: 'Shubhu Kinderjoy',
      availablePaise: 60000, // ₹600
      confirmedPaidPaise: 0,
      pendingReservedPaise: 0,
    };

    it('renders Shubhu QR image in Manual UPI mode and indicates no UPI ID', async () => {
      vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
        [SHUBHU_USER_ID]: {
          userId: SHUBHU_USER_ID,
          upiId: null,
          upiQrPath: SHUBHU_QR_PATH,
          qrSignedUrl: SHUBHU_QR_SIGNED_URL,
        },
      });

      render(
        <RecordPaymentModal
          groupId={OYEE_GROUP_ID}
          groupName="Oyee"
          debt={debtToShubhu}
          members={OYEE_MEMBERS}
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
      const qrImg = screen.getByAltText("Shubhu Kinderjoy's UPI QR");
      expect(qrImg).toBeInTheDocument();
      expect(qrImg).toHaveAttribute('src', SHUBHU_QR_SIGNED_URL);
    });

    it('disables Direct UPI intent for QR-only recipient, shows fallback guidance, and allows manual report', async () => {
      vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
        [SHUBHU_USER_ID]: {
          userId: SHUBHU_USER_ID,
          upiId: null,
          upiQrPath: SHUBHU_QR_PATH,
          qrSignedUrl: SHUBHU_QR_SIGNED_URL,
        },
      });

      const onSubmitMock = vi.fn();

      render(
        <RecordPaymentModal
          groupId={OYEE_GROUP_ID}
          groupName="Oyee"
          debt={debtToShubhu}
          members={OYEE_MEMBERS}
          mode="DIRECT_UPI"
          onClose={vi.fn()}
          onSubmit={onSubmitMock}
        />,
      );

      // Wait for details to load
      await waitFor(() => {
        expect(screen.getByText(/QR-Only Recipient/i)).toBeInTheDocument();
      });

      // Fallback banner explaining that Shubhu has provided a QR but no UPI ID
      expect(
        screen.getByText(
          /Shubhu Kinderjoy has provided a QR code but no UPI ID\. Scan the QR code above with any UPI app to pay, then submit your payment report below\./i,
        ),
      ).toBeInTheDocument();

      // QR Image is rendered
      const qrImg = screen.getByAltText("Shubhu Kinderjoy's UPI QR");
      expect(qrImg).toBeInTheDocument();
      expect(qrImg).toHaveAttribute('src', SHUBHU_QR_SIGNED_URL);

      // Direct UPI button ("Pay via UPI") is NOT available
      expect(screen.queryByRole('button', { name: /Pay via UPI/i })).not.toBeInTheDocument();

      // Submit Payment Report button IS available
      const submitBtn = screen.getByRole('button', { name: /Submit Payment Report/i });
      expect(submitBtn).toBeInTheDocument();

      // Submit payment report
      await user.click(submitBtn);

      expect(onSubmitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          groupId: OYEE_GROUP_ID,
          payerMemberId: PUSHPA_MEMBER_ID,
          recipientMemberId: SHUBHU_MEMBER_ID,
          amountPaise: 60000,
        }),
      );
    });
  });
});
