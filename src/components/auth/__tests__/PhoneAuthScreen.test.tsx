/**
 * @vitest-environment jsdom
 *
 * BHARDE Phase 5.4 — PhoneAuthScreen Component Tests
 *
 * All Supabase auth calls are fully mocked. No network contact.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneAuthScreen } from '../PhoneAuthScreen';

// ---- Mocks ----------------------------------------------------------------

const mockSignInWithOtp = vi.fn();
const mockVerifyOtp = vi.fn();

vi.mock('../../../lib/supabase', () => ({
  supabase: {
    auth: {
      signInWithOtp: (...args: unknown[]) => mockSignInWithOtp(...args),
      verifyOtp: (...args: unknown[]) => mockVerifyOtp(...args),
    },
  },
}));

// ---- Helpers ---------------------------------------------------------------

function fillPhone(value: string) {
  fireEvent.change(screen.getByLabelText(/mobile number/i), {
    target: { value },
  });
}

function fillOtp(value: string) {
  fireEvent.change(screen.getByLabelText(/one-time code/i), {
    target: { value },
  });
}

function submitPhone() {
  fireEvent.click(screen.getByRole('button', { name: /send otp/i }));
}

function submitOtp() {
  fireEvent.click(screen.getByRole('button', { name: /verify/i }));
}

// ---- Suite -----------------------------------------------------------------

describe('PhoneAuthScreen', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders phone entry step initially', () => {
    render(<PhoneAuthScreen />);
    expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/mobile number/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /send otp/i })).toBeInTheDocument();
  });

  // ── Phone validation ────────────────────────────────────────────────────

  describe('phone number validation', () => {
    beforeEach(() => {
      render(<PhoneAuthScreen />);
    });

    it('shows error for empty phone submission', async () => {
      submitPhone();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/enter/i);
      });
      expect(mockSignInWithOtp).not.toHaveBeenCalled();
    });

    it('shows error for a number starting with 5', async () => {
      fillPhone('5123456789');
      submitPhone();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/6, 7, 8, or 9/i);
      });
      expect(mockSignInWithOtp).not.toHaveBeenCalled();
    });

    it('shows error for a number shorter than 10 digits', async () => {
      fillPhone('987654321');
      submitPhone();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/10 digits/i);
      });
    });

    it('shows error for non-numeric input', async () => {
      fillPhone('9876ABCDE0');
      submitPhone();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/digits only/i);
      });
    });

    it('clears phone error when user edits the input', async () => {
      submitPhone();
      await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
      fillPhone('9');
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });
  });

  // ── OTP request ─────────────────────────────────────────────────────────

  describe('OTP request', () => {
    it('calls signInWithOtp with E.164 number on valid submission', async () => {
      mockSignInWithOtp.mockResolvedValue({ error: null });
      render(<PhoneAuthScreen />);
      fillPhone('9876543210');
      submitPhone();
      await waitFor(() => {
        expect(mockSignInWithOtp).toHaveBeenCalledWith({ phone: '+919876543210' });
      });
    });

    it('advances to OTP step on successful OTP send', async () => {
      mockSignInWithOtp.mockResolvedValue({ error: null });
      render(<PhoneAuthScreen />);
      fillPhone('9876543210');
      submitPhone();
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: /enter code/i })).toBeInTheDocument();
      });
      // Shows masked phone in confirmation copy
      expect(screen.getByText(/98765 43210/)).toBeInTheDocument();
    });

    it('shows user-friendly error on signInWithOtp failure', async () => {
      mockSignInWithOtp.mockResolvedValue({
        error: { message: 'rate limit exceeded' },
      });
      render(<PhoneAuthScreen />);
      fillPhone('9876543210');
      submitPhone();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/too many/i);
      });
      // Stays on phone step
      expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    });

    it('shows error on network failure (thrown exception)', async () => {
      mockSignInWithOtp.mockRejectedValue(new Error('fetch failed'));
      render(<PhoneAuthScreen />);
      fillPhone('9876543210');
      submitPhone();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/network error/i);
      });
    });

    it('prevents duplicate submission while sending', async () => {
      let resolveSend!: (val: { error: null }) => void;
      mockSignInWithOtp.mockReturnValue(
        new Promise<{ error: null }>((resolve) => { resolveSend = resolve; })
      );
      render(<PhoneAuthScreen />);
      fillPhone('9876543210');
      // Grab the submit button before it becomes disabled
      const sendBtn = screen.getByRole('button', { name: /send otp/i });
      fireEvent.click(sendBtn); // First submission — sets isSending=true
      fireEvent.click(sendBtn); // Second click on same (now disabled) button
      resolveSend({ error: null });
      await waitFor(() => {
        expect(mockSignInWithOtp).toHaveBeenCalledTimes(1);
      });
    });
  });

  // ── OTP verification ────────────────────────────────────────────────────

  describe('OTP verification', () => {
    async function advanceToOtpStep() {
      mockSignInWithOtp.mockResolvedValue({ error: null });
      render(<PhoneAuthScreen />);
      fillPhone('9876543210');
      submitPhone();
      await waitFor(() => screen.getByRole('heading', { name: /enter code/i }));
    }

    it('shows error for empty OTP submission', async () => {
      await advanceToOtpStep();
      submitOtp();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/6-digit/i);
      });
      expect(mockVerifyOtp).not.toHaveBeenCalled();
    });

    it('shows error for OTP shorter than 6 digits', async () => {
      await advanceToOtpStep();
      fillOtp('12345');
      submitOtp();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/6 digits/i);
      });
    });

    it('calls verifyOtp with correct params on valid submission', async () => {
      mockVerifyOtp.mockResolvedValue({ error: null });
      await advanceToOtpStep();
      fillOtp('123456');
      submitOtp();
      await waitFor(() => {
        expect(mockVerifyOtp).toHaveBeenCalledWith({
          phone: '+919876543210',
          token: '123456',
          type: 'sms',
        });
      });
    });

    it('shows user-friendly error for expired/invalid OTP', async () => {
      mockVerifyOtp.mockResolvedValue({
        error: { message: 'Token has expired or is invalid' },
      });
      await advanceToOtpStep();
      fillOtp('000000');
      submitOtp();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/incorrect or has expired/i);
      });
    });

    it('shows error on verifyOtp network failure', async () => {
      mockVerifyOtp.mockRejectedValue(new Error('failed to fetch'));
      await advanceToOtpStep();
      fillOtp('123456');
      submitOtp();
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(/network error/i);
      });
    });

    it('prevents duplicate submission while verifying', async () => {
      let resolveVerify!: (val: { error: null }) => void;
      mockVerifyOtp.mockReturnValue(
        new Promise<{ error: null }>((resolve) => { resolveVerify = resolve; })
      );
      await advanceToOtpStep();
      fillOtp('123456');
      submitOtp();
      submitOtp(); // Second click while pending
      resolveVerify({ error: null });
      await waitFor(() => {
        expect(mockVerifyOtp).toHaveBeenCalledTimes(1);
      });
    });

    it('clears OTP error when user edits the input', async () => {
      await advanceToOtpStep();
      submitOtp(); // triggers empty error
      await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
      fillOtp('1');
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });
  });

  // ── Resend cooldown ──────────────────────────────────────────────────────

  describe('resend cooldown', () => {
    it('shows resend button after OTP is sent', async () => {
      mockSignInWithOtp.mockResolvedValue({ error: null });
      render(<PhoneAuthScreen />);
      fillPhone('9876543210');
      submitPhone();
      await waitFor(() => screen.getByRole('heading', { name: /enter code/i }));
      expect(screen.getByRole('button', { name: /resend/i })).toBeInTheDocument();
    });

    it('resend button is disabled during cooldown', async () => {
      mockSignInWithOtp.mockResolvedValue({ error: null });
      render(<PhoneAuthScreen />);
      fillPhone('9876543210');
      submitPhone();
      await waitFor(() => screen.getByRole('heading', { name: /enter code/i }));
      const resendBtn = screen.getByRole('button', { name: /resend/i });
      expect(resendBtn).toBeDisabled();
    });
  });

  // ── Change number ────────────────────────────────────────────────────────

  it('allows navigating back to phone step via "Change number"', async () => {
    mockSignInWithOtp.mockResolvedValue({ error: null });
    render(<PhoneAuthScreen />);
    fillPhone('9876543210');
    submitPhone();
    await waitFor(() => screen.getByRole('heading', { name: /enter code/i }));
    fireEvent.click(screen.getByRole('button', { name: /change number/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    });
  });
});
