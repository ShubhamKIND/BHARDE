import { describe, expect, it } from 'vitest';
import {
  buildUpiIntentUri,
  paiseToUpiDecimalAmount,
  validateUpiId,
} from '../upi';

describe('Phase 5.9A — UPI Intent URI & Integer Paise Helpers', () => {
  it('formats integer paise to exact 2-decimal INR strings without float drift', () => {
    expect(paiseToUpiDecimalAmount(1000)).toBe('10.00');
    expect(paiseToUpiDecimalAmount(1005)).toBe('10.05');
    expect(paiseToUpiDecimalAmount(1)).toBe('0.01');
    expect(paiseToUpiDecimalAmount(123456)).toBe('1234.56');
  });

  it('rejects zero, negative, and non-integer paise amounts', () => {
    expect(() => paiseToUpiDecimalAmount(0)).toThrow();
    expect(() => paiseToUpiDecimalAmount(-100)).toThrow();
    expect(() => paiseToUpiDecimalAmount(10.5)).toThrow();
  });

  it('validates and normalizes valid UPI IDs while rejecting malformed handles', () => {
    expect(validateUpiId('  Pushpa.K@OKHDFCBank ')).toEqual({
      valid: true,
      normalized: 'pushpa.k@okhdfcbank',
    });
    expect(validateUpiId('')).toMatchObject({ valid: false });
    expect(validateUpiId('not-a-upi-id')).toMatchObject({ valid: false });
    expect(validateUpiId('a b@okaxis')).toMatchObject({ valid: false });
    expect(validateUpiId('name@a')).toMatchObject({ valid: false });
  });

  it('builds a properly URL-encoded standard NPCI upi://pay intent URI', () => {
    const uri = buildUpiIntentUri({
      upiId: 'Pushpa@okhdfcbank',
      payeeName: 'Pushpa Devi & Co',
      amountPaise: 1050,
      note: 'BHARDE settlement: Metro & Auto',
    });

    expect(uri.startsWith('upi://pay?')).toBe(true);
    const query = uri.slice('upi://pay?'.length);
    expect(query).toContain('pa=pushpa%40okhdfcbank');
    expect(query).toContain('pn=Pushpa%20Devi%20%26%20Co');
    expect(query).toContain('am=10.50');
    expect(query).toContain('cu=INR');
    expect(query).toContain('tn=BHARDE%20settlement%3A%20Metro%20%26%20Auto');
    // Ensure %20 is used rather than '+' for Indian UPI app compatibility
    expect(uri).not.toContain('+');
  });

  it('rejects intent generation when UPI ID or amount is invalid', () => {
    expect(() =>
      buildUpiIntentUri({
        upiId: 'invalid-upi',
        payeeName: 'Pushpa',
        amountPaise: 1000,
      }),
    ).toThrow();

    expect(() =>
      buildUpiIntentUri({
        upiId: 'pushpa@okhdfcbank',
        payeeName: 'Pushpa',
        amountPaise: 0,
      }),
    ).toThrow();
  });
});
