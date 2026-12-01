/**
 * BHARDE Phase 5.4 — Phone Validation Utility Tests
 */
import { describe, expect, it } from 'vitest';
import {
  formatE164ForDisplay,
  validateIndianPhone,
  validateOtp,
} from '../phone';

describe('validateIndianPhone', () => {
  // Valid inputs
  it('accepts a bare 10-digit number starting with 9', () => {
    const r = validateIndianPhone('9876543210');
    expect(r.valid).toBe(true);
    expect(r.e164).toBe('+919876543210');
    expect(r.error).toBeNull();
  });

  it('accepts a number starting with 6', () => {
    const r = validateIndianPhone('6000000000');
    expect(r.valid).toBe(true);
    expect(r.e164).toBe('+916000000000');
  });

  it('accepts a number starting with 7', () => {
    const r = validateIndianPhone('7123456789');
    expect(r.valid).toBe(true);
    expect(r.e164).toBe('+917123456789');
  });

  it('accepts a number starting with 8', () => {
    const r = validateIndianPhone('8123456789');
    expect(r.valid).toBe(true);
    expect(r.e164).toBe('+918123456789');
  });

  it('accepts a +91-prefixed E.164 number', () => {
    const r = validateIndianPhone('+919876543210');
    expect(r.valid).toBe(true);
    expect(r.e164).toBe('+919876543210');
  });

  it('accepts a 91-prefixed 12-digit number (no plus)', () => {
    const r = validateIndianPhone('919876543210');
    expect(r.valid).toBe(true);
    expect(r.e164).toBe('+919876543210');
  });

  it('strips spaces and hyphens', () => {
    const r = validateIndianPhone('98765 43210');
    expect(r.valid).toBe(true);
    expect(r.e164).toBe('+919876543210');
  });

  it('strips parentheses', () => {
    const r = validateIndianPhone('(9876) 543210');
    expect(r.valid).toBe(true);
    expect(r.e164).toBe('+919876543210');
  });

  // Invalid inputs
  it('rejects empty string', () => {
    const r = validateIndianPhone('');
    expect(r.valid).toBe(false);
    expect(r.error).toContain('enter');
  });

  it('rejects whitespace-only input', () => {
    const r = validateIndianPhone('   ');
    expect(r.valid).toBe(false);
  });

  it('rejects non-digit characters (letters)', () => {
    const r = validateIndianPhone('98ABC43210');
    expect(r.valid).toBe(false);
    expect(r.error).toContain('digits only');
  });

  it('rejects too-short number (9 digits)', () => {
    const r = validateIndianPhone('987654321');
    expect(r.valid).toBe(false);
    expect(r.error).toContain('10 digits');
  });

  it('rejects too-long number (11 digits)', () => {
    const r = validateIndianPhone('98765432101');
    expect(r.valid).toBe(false);
    expect(r.error).toContain('10 digits');
  });

  it('rejects number starting with 5 (not a valid Indian mobile prefix)', () => {
    const r = validateIndianPhone('5123456789');
    expect(r.valid).toBe(false);
    expect(r.error).toContain('6, 7, 8, or 9');
  });

  it('rejects number starting with 1', () => {
    const r = validateIndianPhone('1234567890');
    expect(r.valid).toBe(false);
  });
});

describe('validateOtp', () => {
  it('accepts exactly 6 digits', () => {
    const r = validateOtp('123456');
    expect(r.valid).toBe(true);
    expect(r.error).toBeNull();
  });

  it('accepts 6 zeros', () => {
    expect(validateOtp('000000').valid).toBe(true);
  });

  it('rejects empty string', () => {
    const r = validateOtp('');
    expect(r.valid).toBe(false);
    expect(r.error).toContain('6-digit');
  });

  it('rejects 5-digit OTP', () => {
    const r = validateOtp('12345');
    expect(r.valid).toBe(false);
    expect(r.error).toContain('6 digits');
  });

  it('rejects 7-digit OTP', () => {
    const r = validateOtp('1234567');
    expect(r.valid).toBe(false);
  });

  it('rejects OTP with letters', () => {
    const r = validateOtp('12345a');
    expect(r.valid).toBe(false);
  });

  it('rejects OTP with spaces', () => {
    const r = validateOtp('123 456');
    expect(r.valid).toBe(false);
  });

  it('trims surrounding whitespace before validation', () => {
    // Leading/trailing spaces should be stripped; inner content is 6 digits
    const r = validateOtp('  123456  ');
    expect(r.valid).toBe(true);
  });
});

describe('formatE164ForDisplay', () => {
  it('formats a valid Indian E.164 number', () => {
    expect(formatE164ForDisplay('+919876543210')).toBe('+91 98765 43210');
  });

  it('returns input unchanged for unexpected formats', () => {
    expect(formatE164ForDisplay('+1800555000')).toBe('+1800555000');
    expect(formatE164ForDisplay('')).toBe('');
  });
});
