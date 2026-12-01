/**
 * BHARDE Phase 5.4 — Phone Number Validation Utilities
 *
 * Validates Indian mobile numbers (+91 prefix) for Supabase Auth phone OTP.
 * Supabase sends the number in E.164 format: +91XXXXXXXXXX.
 */

/** India country code prefix */
export const INDIA_DIAL_CODE = '+91';

/** Regex: 10-digit Indian mobile starting with 6–9 */
const INDIAN_MOBILE_RE = /^[6-9]\d{9}$/;

/** OTP: exactly 6 digits */
const OTP_RE = /^\d{6}$/;

export interface PhoneValidationResult {
  readonly valid: boolean;
  readonly e164: string;
  readonly error: string | null;
}

/**
 * Validates an Indian mobile number string entered by the user.
 * Accepts bare 10-digit numbers or +91-prefixed E.164 numbers.
 * Returns the E.164 form on success.
 */
export function validateIndianPhone(raw: string): PhoneValidationResult {
  const stripped = raw.trim().replace(/[\s\-()]/g, '');

  let digits: string;

  if (stripped.startsWith('+91')) {
    digits = stripped.slice(3);
  } else if (stripped.startsWith('91') && stripped.length === 12) {
    digits = stripped.slice(2);
  } else {
    digits = stripped;
  }

  if (digits.length === 0) {
    return { valid: false, e164: '', error: 'Please enter your mobile number.' };
  }

  if (!/^\d+$/.test(digits)) {
    return { valid: false, e164: '', error: 'Mobile number must contain digits only.' };
  }

  if (digits.length !== 10) {
    return {
      valid: false,
      e164: '',
      error: `Mobile number must be 10 digits (got ${digits.length}).`,
    };
  }

  if (!INDIAN_MOBILE_RE.test(digits)) {
    return {
      valid: false,
      e164: '',
      error: 'Enter a valid Indian mobile number starting with 6, 7, 8, or 9.',
    };
  }

  return { valid: true, e164: `${INDIA_DIAL_CODE}${digits}`, error: null };
}

/**
 * Validates an OTP string: must be exactly 6 digits.
 */
export function validateOtp(raw: string): { valid: boolean; error: string | null } {
  const stripped = raw.trim();
  if (stripped.length === 0) {
    return { valid: false, error: 'Please enter the 6-digit OTP.' };
  }
  if (!OTP_RE.test(stripped)) {
    return { valid: false, error: 'OTP must be exactly 6 digits.' };
  }
  return { valid: true, error: null };
}

/**
 * Returns a human-readable display of the E.164 number for confirmation UI.
 * Example: "+919876543210" → "+91 98765 43210"
 */
export function formatE164ForDisplay(e164: string): string {
  if (!e164.startsWith('+91') || e164.length !== 13) return e164;
  const digits = e164.slice(3);
  return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
}
