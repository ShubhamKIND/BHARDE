// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockIsNativePlatform,
  mockGetPlatform,
  mockCanOpenUrl,
  mockOpenUrl,
  mockOpenChooser,
} = vi.hoisted(() => ({
  mockIsNativePlatform: vi.fn(() => false),
  mockGetPlatform: vi.fn(() => 'web'),
  mockCanOpenUrl: vi.fn(),
  mockOpenUrl: vi.fn(),
  mockOpenChooser: vi.fn(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mockIsNativePlatform(),
    getPlatform: () => mockGetPlatform(),
  },
  registerPlugin: (name: string) => {
    if (name === 'UpiChooser') {
      return {
        openChooser: (options: { url: string; title?: string }) => mockOpenChooser(options),
      };
    }
    return {};
  },
}));

vi.mock('@capacitor/app-launcher', () => ({
  AppLauncher: {
    canOpenUrl: (options: { url: string }) => mockCanOpenUrl(options),
    openUrl: (options: { url: string }) => mockOpenUrl(options),
  },
}));

import type { GroupMember } from '../../data/mockData';
import * as paymentService from '../../lib/paymentDetailsService';
import type { OutstandingDebtSummary } from '../../utils/projections';
import { RecordPaymentModal } from '../RecordPaymentModal';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const mockDebt: OutstandingDebtSummary = {
  debtorMemberId: 'mem-debtor-1',
  debtorDisplayName: 'Shubham',
  creditorMemberId: 'mem-creditor-2',
  creditorDisplayName: 'Pushpa',
  availablePaise: 1000, // ₹10.00
  confirmedPaidPaise: 0,
  pendingReservedPaise: 0,
};

const mockMembers: GroupMember[] = [
  {
    id: 'mem-debtor-1',
    userId: 'user-debtor-id',
    groupId: 'grp-1',
    name: 'Shubham',
    role: 'MEMBER',
    isCurrentUser: true,
    direction: 'give',
    amountInr: 10,
  },
  {
    id: 'mem-creditor-2',
    userId: 'user-creditor-id',
    groupId: 'grp-1',
    name: 'Pushpa',
    role: 'MEMBER',
    isCurrentUser: false,
    direction: 'receive',
    amountInr: 10,
  },
];

describe('RecordPaymentModal — Recipient UPI & QR Data Flow Verification', () => {
  let user: ReturnType<typeof userEvent.setup>;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    user = userEvent.setup();
  });

  it('resolves creditor userId and renders recipient UPI ID and QR when available', async () => {
    const fetchSpy = vi
      .spyOn(paymentService, 'fetchCoMemberPaymentDetails')
      .mockResolvedValue({
        'user-creditor-id': {
          userId: 'user-creditor-id',
          upiId: 'pushpa@okhdfcbank',
          upiQrPath: 'user-creditor-id/qr.png',
          qrSignedUrl: 'https://storage.supabase.co/qr-signed-url.png',
        },
      });

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    // Verify lookup was called with the creditor's mapped userId
    expect(fetchSpy).toHaveBeenCalledWith(['user-creditor-id']);

    // Recipient name and outstanding amount
    expect(screen.getByText('Pushpa')).toBeInTheDocument();
    expect(screen.getByText('₹10')).toBeInTheDocument();

    // Recipient UPI ID is displayed
    await waitFor(() => {
      expect(screen.getByText('pushpa@okhdfcbank')).toBeInTheDocument();
    });

    // QR code is rendered with signed URL
    const qrImage = screen.getByAltText("Pushpa's UPI QR");
    expect(qrImage).toBeInTheDocument();
    expect(qrImage).toHaveAttribute(
      'src',
      'https://storage.supabase.co/qr-signed-url.png',
    );

    // Pay via UPI button communicates amount and is visible
    expect(
      screen.getByRole('button', { name: /Pay ₹10 via UPI/i }),
    ).toBeInTheDocument();
  });

  it('copies recipient UPI ID when Copy button is clicked', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: 'pushpa@okhdfcbank',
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
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('pushpa@okhdfcbank')).toBeInTheDocument();
    });

    const copyBtn = screen.getByRole('button', { name: /Copy/i });
    await user.click(copyBtn);

    expect(writeTextMock).toHaveBeenCalledWith('pushpa@okhdfcbank');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Copied!/i })).toBeInTheDocument();
    });
  });

  it('distinguishes query failure from missing UPI ID', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockRejectedValue(
      new Error('Network timeout connecting to database'),
    );

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Network timeout connecting to database/i),
      ).toBeInTheDocument();
    });

    // Should NOT falsely claim "Not provided"
    expect(
      screen.queryByText(/Not provided \(use Cash or Manual UPI\)/i),
    ).not.toBeInTheDocument();
  });

  it('displays "Not provided" gracefully when member has no configured UPI ID', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: null,
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Not provided \(use Cash or Manual UPI\)/i),
      ).toBeInTheDocument();
    });

    // QR alternative is not rendered
    expect(screen.queryByAltText("Pushpa's UPI QR")).not.toBeInTheDocument();

    // Default action is to Submit Payment Report
    expect(
      screen.getByRole('button', { name: /Submit Payment Report/i }),
    ).toBeInTheDocument();
  });

  it('navigates through the complete UPI Intent launch and return flow', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: 'pushpa@okhdfcbank',
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });

    const onSubmitMock = vi.fn();
    const user = userEvent.setup();

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('pushpa@okhdfcbank')).toBeInTheDocument();
    });

    // Launch UPI Intent
    await user.click(screen.getByRole('button', { name: /Pay ₹10 via UPI/i }));

    // Enters return-to-BHARDE confirmation screen
    expect(
      screen.getByText(/Did you successfully complete the UPI payment/i),
    ).toBeInTheDocument();
    expect(screen.getByText("No, I didn't pay")).toBeInTheDocument();
    expect(screen.getByText('Yes, I made the payment')).toBeInTheDocument();

    // Clicking "No" goes back without reporting
    await user.click(screen.getByText("No, I didn't pay"));
    expect(onSubmitMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: /Pay ₹10 via UPI/i }),
    ).toBeInTheDocument();

    // Launch again and click "Yes"
    await user.click(screen.getByRole('button', { name: /Pay ₹10 via UPI/i }));
    await user.click(screen.getByText('Yes, I made the payment'));

    expect(onSubmitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'grp-1',
        payerMemberId: 'mem-debtor-1',
        recipientMemberId: 'mem-creditor-2',
        amountPaise: 1000,
        paymentMethod: 'MANUAL_UPI',
      }),
    );
  });

  it('supports MANUAL_RECORD mode with Cash and Manual UPI reporting', async () => {
    const onSubmitMock = vi.fn();
    const user = userEvent.setup();

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="MANUAL_RECORD"
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    expect(screen.getByText('Record Payment')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Submit Payment Report/i })).toBeInTheDocument();

    // Defaults to Cash
    expect(screen.getByRole('radio', { name: /Cash/i })).toHaveAttribute('aria-checked', 'true');

    // Select Manual UPI
    await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));
    expect(screen.getByRole('radio', { name: /Manual UPI/i })).toHaveAttribute('aria-checked', 'true');

    await user.click(screen.getByRole('button', { name: /Submit Payment Report/i }));

    expect(onSubmitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'grp-1',
        payerMemberId: 'mem-debtor-1',
        recipientMemberId: 'mem-creditor-2',
        amountPaise: 1000,
        paymentMethod: 'MANUAL_UPI',
      }),
    );
  });

  it('validates partial payment amount, updates remaining balance preview, and rejects invalid amounts', async () => {
    const user = userEvent.setup();

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="MANUAL_RECORD"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    // Initial remaining balance is ₹0 (10 - 10)
    expect(screen.getByText('Estimated remaining balance:')).toBeInTheDocument();
    expect(screen.getByText('₹0')).toBeInTheDocument();

    const amountInput = screen.getByLabelText(/Amount \(INR\)/i);

    // Type partial amount ₹4
    await user.clear(amountInput);
    await user.type(amountInput, '4');
    expect(screen.getByText('₹6')).toBeInTheDocument();

    // Type ₹0 (invalid)
    await user.clear(amountInput);
    await user.type(amountInput, '0');
    await user.click(screen.getByRole('button', { name: /Submit Payment Report/i }));
    expect(screen.getByText(/Enter a valid payment amount greater than ₹0/i)).toBeInTheDocument();

    // Type amount exceeding balance (e.g. ₹15 when available is ₹10)
    await user.clear(amountInput);
    await user.type(amountInput, '15');
    await user.click(screen.getByRole('button', { name: /Submit Payment Report/i }));
    expect(screen.getByText(/Amount cannot exceed outstanding debt \(₹10\)/i)).toBeInTheDocument();
  });

  it('allows switching between Direct UPI and Manual Record modes', async () => {
    const user = userEvent.setup();

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="DIRECT_UPI"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.getByText('Pay via UPI')).toBeInTheDocument();

    // Switch to manual mode
    await user.click(screen.getByText(/Need to record an offline or cash payment instead\?/i));
    expect(screen.getByText('Record Payment')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Submit Payment Report/i })).toBeInTheDocument();

    // Switch back to Direct UPI
    await user.click(screen.getByText(/Pay directly via UPI instead/i));
    expect(screen.getByText('Pay via UPI')).toBeInTheDocument();
  });

  it('handles all 4 recipient configurations (UPI only, QR only, Both, Neither) and QR errors correctly', async () => {
    // 1. UPI ID only in Manual UPI
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: 'pushpa@ybl',
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });

    const { unmount } = render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="MANUAL_RECORD"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));
    await waitFor(() => {
      expect(screen.getByText('pushpa@ybl')).toBeInTheDocument();
    });
    expect(screen.queryByAltText("Pushpa's UPI QR")).not.toBeInTheDocument();
    unmount();

    // 2. QR only
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: null,
        upiQrPath: 'user-creditor-id/qr.png',
        qrSignedUrl: 'https://storage.supabase.co/qr.png',
      },
    });

    const { unmount: unmount2 } = render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="MANUAL_RECORD"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));
    await waitFor(() => {
      expect(screen.getByAltText("Pushpa's UPI QR")).toBeInTheDocument();
    });
    unmount2();

    // 3. Both UPI ID and QR
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: 'pushpa@ybl',
        upiQrPath: 'user-creditor-id/qr.png',
        qrSignedUrl: 'https://storage.supabase.co/qr.png',
      },
    });

    const { unmount: unmount3 } = render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="MANUAL_RECORD"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));
    await waitFor(() => {
      expect(screen.getByText('pushpa@ybl')).toBeInTheDocument();
      expect(screen.getByAltText("Pushpa's UPI QR")).toBeInTheDocument();
    });
    unmount3();

    // 4. Neither
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: null,
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });

    const { unmount: unmount4 } = render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="MANUAL_RECORD"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));
    await waitFor(() => {
      expect(screen.getByText(/Not provided \(use Cash or Manual UPI\)/i)).toBeInTheDocument();
    });
    unmount4();

    // 5. QR signed URL failure error state
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockRejectedValue(
      new Error('Failed to generate signed URL'),
    );

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="MANUAL_RECORD"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('radio', { name: /Manual UPI/i }));
    await waitFor(() => {
      expect(screen.getByText(/Failed to generate signed URL/i)).toBeInTheDocument();
    });
  });

  it('prevents direct UPI intent when recipient is QR-only but allows submitting payment report', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: null,
        upiQrPath: 'user-creditor-id/qr.png',
        qrSignedUrl: 'https://storage.supabase.co/qr.png',
      },
    });

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        mode="DIRECT_UPI"
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/QR-Only Recipient/i)).toBeInTheDocument();
      expect(screen.getByAltText("Pushpa's UPI QR")).toBeInTheDocument();
    });

    // Pay via UPI button is not rendered; Submit Payment Report is rendered instead
    expect(screen.queryByRole('button', { name: /Pay via UPI/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Submit Payment Report/i })).toBeInTheDocument();
  });
});

describe('RecordPaymentModal — UPI-1 Native Android Async Launch & Fallback', () => {
  let user: ReturnType<typeof userEvent.setup>;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockIsNativePlatform.mockReturnValue(true);
    mockGetPlatform.mockReturnValue('android');
    user = userEvent.setup();
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: 'pushpa@okhdfcbank',
        upiQrPath: null,
        qrSignedUrl: null,
      },
    });
  });

  afterEach(() => {
    mockIsNativePlatform.mockReturnValue(false);
    mockGetPlatform.mockReturnValue('web');
  });

  it('awaits native Android launch, transitions to return_prompt only on success, and never auto-submits on return', async () => {
    let resolveOpen!: (value: { completed: boolean }) => void;
    mockCanOpenUrl.mockResolvedValue({ value: true });
    mockOpenChooser.mockImplementation(
      () =>
        new Promise<{ completed: boolean }>((resolve) => {
          resolveOpen = resolve;
        }),
    );

    const onSubmitMock = vi.fn();

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    const payBtn = await screen.findByRole('button', { name: /Pay ₹10 via UPI/i });
    await user.click(payBtn);

    // While launch is awaiting resolution, button is disabled and duplicate taps are blocked
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Opening UPI app/i })).toBeDisabled();
    });
    await user.click(screen.getByRole('button', { name: /Opening UPI app/i }));
    expect(mockOpenChooser).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByText(/Did you successfully complete the UPI payment/i),
    ).not.toBeInTheDocument();

    // Resolve native openChooser -> transitions to return_prompt
    resolveOpen({ completed: true });
    await waitFor(() => {
      expect(
        screen.getByText(/Did you successfully complete the UPI payment of ₹10 to Pushpa\?/i),
      ).toBeInTheDocument();
    });

    // Returning to app (focus/visibilitychange) does NOT auto-submit payment report
    fireEvent(window, new Event('focus'));
    fireEvent(document, new Event('visibilitychange'));
    expect(onSubmitMock).not.toHaveBeenCalled();
  });

  it('stays on payment form with actionable error and preserves manual/copy fallbacks when no UPI app exists', async () => {
    mockCanOpenUrl.mockResolvedValue({ value: false });
    const onSubmitMock = vi.fn();

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    const payBtn = await screen.findByRole('button', { name: /Pay ₹10 via UPI/i });
    await user.click(payBtn);

    await waitFor(() => {
      expect(
        screen.getByText(/No compatible UPI app was found on this device/i),
      ).toBeInTheDocument();
    });

    expect(mockOpenChooser).not.toHaveBeenCalled();
    expect(mockOpenUrl).not.toHaveBeenCalled();
    expect(onSubmitMock).not.toHaveBeenCalled();
    expect(
      screen.queryByText(/Did you successfully complete the UPI payment/i),
    ).not.toBeInTheDocument();

    // Preserves Copy UPI ID, retry button, and manual Cash/UPI switch
    expect(screen.getByRole('button', { name: /Copy/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Pay ₹10 via UPI/i })).toBeEnabled();
    expect(
      screen.getByText(/Need to record an offline or cash payment instead\?/i),
    ).toBeInTheDocument();
  });

  it('stays on payment form and displays error if canOpenUrl succeeds but openChooser fails', async () => {
    mockCanOpenUrl.mockResolvedValue({ value: true });
    mockOpenChooser.mockResolvedValue({ completed: false });
    const onSubmitMock = vi.fn();

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={onSubmitMock}
      />,
    );

    const payBtn = await screen.findByRole('button', { name: /Pay ₹10 via UPI/i });
    await user.click(payBtn);

    await waitFor(() => {
      expect(
        screen.getByText(/Could not open UPI app chooser/i),
      ).toBeInTheDocument();
    });

    expect(onSubmitMock).not.toHaveBeenCalled();
    expect(
      screen.queryByText(/Did you successfully complete the UPI payment/i),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Pay ₹10 via UPI/i })).toBeEnabled();
  });

  it('displays mandatory QR warning, renders strictly as non-link img with error fallback, and never auto-launches navigation or UPI', async () => {
    const assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });

    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: 'pushpa@okhdfcbank',
        upiQrPath: 'user-creditor-id/f47ac10b-58cc-4372-a567-0e02b2c3d479.png',
        qrSignedUrl: 'https://storage.supabase.co/qr-signed-url.png',
      },
    });

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    const qrImage = await screen.findByAltText("Pushpa's UPI QR");
    expect(qrImage.tagName).toBe('IMG');
    expect(qrImage.closest('a')).toBeNull();
    expect(qrImage).toHaveAttribute('referrerpolicy', 'no-referrer');

    expect(
      screen.getByText(
        "Only scan this QR using your trusted UPI app. Verify the recipient's UPI ID and payment amount before paying. Never enter your UPI PIN outside your UPI app.",
      ),
    ).toBeInTheDocument();

    expect(assignSpy).not.toHaveBeenCalled();
    expect(mockCanOpenUrl).not.toHaveBeenCalled();
    expect(mockOpenChooser).not.toHaveBeenCalled();

    fireEvent.error(qrImage);
    await waitFor(() => {
      expect(
        screen.getByText(/QR code preview could not be loaded/i),
      ).toBeInTheDocument();
    });
  });

  it('blocks unsafe non-HTTPS QR URL schemes such as javascript: or SVG data URLs', async () => {
    vi.spyOn(paymentService, 'fetchCoMemberPaymentDetails').mockResolvedValue({
      'user-creditor-id': {
        userId: 'user-creditor-id',
        upiId: 'pushpa@okhdfcbank',
        upiQrPath: 'user-creditor-id/qr.png',
        qrSignedUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      },
    });

    render(
      <RecordPaymentModal
        groupId="grp-1"
        groupName="Metro Commuters"
        debt={mockDebt}
        members={mockMembers}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('pushpa@okhdfcbank')).toBeInTheDocument();
    });
    expect(screen.queryByAltText("Pushpa's UPI QR")).not.toBeInTheDocument();
  });
});
