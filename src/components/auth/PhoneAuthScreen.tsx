/**
 * BHARDE Phase 5.4 — Phone OTP Authentication Screen
 *
 * Two-step auth flow:
 *   Step 1: User enters Indian mobile number → triggers supabase.auth.signInWithOtp
 *   Step 2: User enters 6-digit OTP         → triggers supabase.auth.verifyOtp
 *
 * On successful verification the existing AuthContext picks up the session
 * via its onAuthStateChange subscription. No manual session management here.
 *
 * Security:
 * - Uses only the public anon key (via supabase singleton from lib/supabase.ts).
 * - Never logs OTP values.
 * - Prevents duplicate submissions via isSending ref guard.
 * - Resend cooldown of 30 seconds enforced client-side.
 */

import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { supabase } from '../../lib/supabase';
import {
  formatE164ForDisplay,
  validateIndianPhone,
  validateOtp,
} from '../../utils/phone';

type AuthStep = 'phone' | 'otp';

const RESEND_COOLDOWN_SECONDS = 30;

function LoadingSpinner() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4 animate-spin"
      fill="none"
      viewBox="0 0 24 24"
    >
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
      />
    </svg>
  );
}

export function PhoneAuthScreen() {
  const [step, setStep] = useState<AuthStep>('phone');
  const [phoneInput, setPhoneInput] = useState('');
  const [otpInput, setOtpInput] = useState('');
  const [e164Phone, setE164Phone] = useState('');

  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [otpError, setOtpError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const [isSending, setIsSending] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);

  const [resendCooldown, setResendCooldown] = useState(0);
  const cooldownRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Prevents double-submission if button is clicked rapidly
  const sendingRef = useRef(false);
  const verifyingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (cooldownRef.current) clearInterval(cooldownRef.current);
    };
  }, []);

  const startCooldown = useCallback(() => {
    setResendCooldown(RESEND_COOLDOWN_SECONDS);
    if (cooldownRef.current) clearInterval(cooldownRef.current);
    cooldownRef.current = setInterval(() => {
      setResendCooldown((prev) => {
        if (prev <= 1) {
          if (cooldownRef.current) clearInterval(cooldownRef.current);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  }, []);

  const sendOtp = useCallback(
    async (phone: string) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      setIsSending(true);
      setSubmitError(null);

      try {
        const { error } = await supabase.auth.signInWithOtp({ phone });
        if (error) {
          setSubmitError(friendlyAuthError(error.message));
          return;
        }
        setE164Phone(phone);
        setOtpInput('');
        setOtpError(null);
        setStep('otp');
        startCooldown();
      } catch {
        setSubmitError('Network error. Please check your connection and try again.');
      } finally {
        setIsSending(false);
        sendingRef.current = false;
      }
    },
    [startCooldown],
  );

  const handlePhoneSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSubmitError(null);

    const result = validateIndianPhone(phoneInput);
    if (!result.valid) {
      setPhoneError(result.error);
      return;
    }
    setPhoneError(null);
    await sendOtp(result.e164);
  };

  const handleResend = async () => {
    if (resendCooldown > 0 || sendingRef.current) return;
    setSubmitError(null);
    setOtpError(null);
    await sendOtp(e164Phone);
  };

  const handleVerifyOtp = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (verifyingRef.current) return;
    setSubmitError(null);

    const otpValidation = validateOtp(otpInput);
    if (!otpValidation.valid) {
      setOtpError(otpValidation.error);
      return;
    }
    setOtpError(null);

    verifyingRef.current = true;
    setIsVerifying(true);

    try {
      const { error } = await supabase.auth.verifyOtp({
        phone: e164Phone,
        token: otpInput.trim(),
        type: 'sms',
      });

      if (error) {
        setSubmitError(friendlyAuthError(error.message));
        return;
      }
      // AuthContext picks up the session via onAuthStateChange; nothing to do here.
    } catch {
      setSubmitError('Network error. Please check your connection and try again.');
    } finally {
      setIsVerifying(false);
      verifyingRef.current = false;
    }
  };

  const handleChangeNumber = () => {
    if (cooldownRef.current) clearInterval(cooldownRef.current);
    setStep('phone');
    setOtpInput('');
    setOtpError(null);
    setSubmitError(null);
    setResendCooldown(0);
  };

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-[var(--bg-page)] px-4 py-12">
      <div className="w-full max-w-sm">
        {/* Brand */}
        <div className="mb-10 text-center">
          <span className="font-[var(--font-heading)] text-4xl font-extrabold tracking-tight text-[var(--text-primary)]">
            BHARDE.
          </span>
          <p className="mt-2 text-sm text-[var(--text-secondary)]">
            Shared rides, simplified.
          </p>
        </div>

        <div className="editorial-card p-6 sm:p-8">
          {step === 'phone' ? (
            <form onSubmit={handlePhoneSubmit} noValidate className="space-y-5">
              <div>
                <h1 className="font-[var(--font-heading)] text-xl font-bold text-[var(--text-primary)]">
                  Sign in
                </h1>
                <p className="mt-1 text-sm text-[var(--text-secondary)]">
                  We'll send a one-time code to your mobile number.
                </p>
              </div>

              <div>
                <label
                  htmlFor="phone-input"
                  className="block text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]"
                >
                  Mobile number
                </label>
                <div className="mt-1.5 flex items-center gap-2">
                  <span
                    className="inline-flex min-h-12 items-center rounded-[var(--radius-input)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3.5 text-sm font-semibold text-[var(--text-secondary)] select-none"
                    aria-label="India country code"
                  >
                    +91
                  </span>
                  <input
                    id="phone-input"
                    type="tel"
                    inputMode="numeric"
                    autoComplete="tel-national"
                    value={phoneInput}
                    onChange={(ev) => {
                      setPhoneInput(ev.target.value);
                      if (phoneError) setPhoneError(null);
                      if (submitError) setSubmitError(null);
                    }}
                    placeholder="98765 43210"
                    className="min-h-12 flex-1 px-3.5 py-2.5 text-sm"
                    aria-describedby={phoneError ? 'phone-error' : undefined}
                    autoFocus
                    disabled={isSending}
                  />
                </div>
                {phoneError && (
                  <p
                    id="phone-error"
                    role="alert"
                    className="mt-1.5 text-xs font-medium text-[var(--color-to-give)]"
                  >
                    {phoneError}
                  </p>
                )}
              </div>

              {submitError && (
                <p
                  role="alert"
                  className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-to-give)]"
                >
                  {submitError}
                </p>
              )}

              <button
                type="submit"
                disabled={isSending}
                className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-3 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {isSending ? (
                  <>
                    <LoadingSpinner />
                    <span>Sending code…</span>
                  </>
                ) : (
                  'Send OTP'
                )}
              </button>
            </form>
          ) : (
            <form onSubmit={handleVerifyOtp} noValidate className="space-y-5">
              <div>
                <h1 className="font-[var(--font-heading)] text-xl font-bold text-[var(--text-primary)]">
                  Enter code
                </h1>
                <p className="mt-1 text-sm text-[var(--text-secondary)]">
                  Sent to{' '}
                  <span className="font-semibold text-[var(--text-primary)]">
                    {formatE164ForDisplay(e164Phone)}
                  </span>
                </p>
              </div>

              <div>
                <label
                  htmlFor="otp-input"
                  className="block text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]"
                >
                  One-time code
                </label>
                <input
                  id="otp-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={otpInput}
                  onChange={(ev) => {
                    // Allow digits only, max 6
                    const val = ev.target.value.replace(/\D/g, '').slice(0, 6);
                    setOtpInput(val);
                    if (otpError) setOtpError(null);
                    if (submitError) setSubmitError(null);
                  }}
                  placeholder="123456"
                  maxLength={6}
                  className="mt-1.5 min-h-12 w-full px-3.5 py-2.5 text-sm tracking-widest"
                  aria-describedby={otpError ? 'otp-error' : undefined}
                  autoFocus
                  disabled={isVerifying}
                />
                {otpError && (
                  <p
                    id="otp-error"
                    role="alert"
                    className="mt-1.5 text-xs font-medium text-[var(--color-to-give)]"
                  >
                    {otpError}
                  </p>
                )}
              </div>

              {submitError && (
                <p
                  role="alert"
                  className="rounded-[var(--radius-input)] border border-[var(--color-to-give)]/30 bg-[var(--bg-to-give)] px-3.5 py-2.5 text-xs font-medium text-[var(--color-to-give)]"
                >
                  {submitError}
                </p>
              )}

              <button
                type="submit"
                disabled={isVerifying}
                className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-[var(--radius-button)] bg-[var(--color-ink-black)] px-5 py-3 text-sm font-semibold text-[var(--color-card-white)] transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {isVerifying ? (
                  <>
                    <LoadingSpinner />
                    <span>Verifying…</span>
                  </>
                ) : (
                  'Verify & Sign In'
                )}
              </button>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-4">
                <button
                  type="button"
                  onClick={handleChangeNumber}
                  disabled={isVerifying}
                  className="text-xs font-medium text-[var(--text-secondary)] underline-offset-2 hover:text-[var(--text-primary)] hover:underline disabled:opacity-50"
                >
                  Change number
                </button>

                <button
                  type="button"
                  onClick={handleResend}
                  disabled={resendCooldown > 0 || isSending || isVerifying}
                  className="text-xs font-medium text-[var(--text-secondary)] underline-offset-2 hover:text-[var(--text-primary)] hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isSending
                    ? 'Sending…'
                    : resendCooldown > 0
                      ? `Resend in ${resendCooldown}s`
                      : 'Resend code'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Maps raw Supabase/GoTrue error messages to user-friendly copy.
 * Never exposes technical internal details.
 */
function friendlyAuthError(message: string): string {
  const lower = message.toLowerCase();

  if (lower.includes('invalid otp') || lower.includes('token has expired') || lower.includes('otp expired')) {
    return 'The code is incorrect or has expired. Request a new code and try again.';
  }
  if (lower.includes('rate limit') || lower.includes('too many')) {
    return 'Too many attempts. Please wait a moment before trying again.';
  }
  if (lower.includes('network') || lower.includes('fetch') || lower.includes('failed to fetch')) {
    return 'Network error. Please check your connection and try again.';
  }
  if (lower.includes('phone') && lower.includes('not confirmed')) {
    return 'Phone number not confirmed. Please request a new code.';
  }
  if (lower.includes('signup') && lower.includes('disabled')) {
    return 'Sign-up is currently disabled. Please contact support.';
  }
  if (lower.includes('invalid phone')) {
    return 'Invalid phone number format. Please check and try again.';
  }
  // Generic fallback — intentionally vague for security
  return 'Something went wrong. Please try again.';
}
