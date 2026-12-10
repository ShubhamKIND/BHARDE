// @vitest-environment jsdom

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

import {
  buildUpiIntentUri,
  launchUpiIntentUri,
  paiseToUpiDecimalAmount,
  validateUpiId,
  validateUpiIntentUri,
} from '../upi';

describe('Phase 5.9A — UPI Intent URI & Integer Paise Helpers', () => {
  it('formats integer paise to exact 2-decimal INR strings without float drift', () => {
    expect(paiseToUpiDecimalAmount(1000)).toBe('10.00');
    expect(paiseToUpiDecimalAmount(1050)).toBe('10.50');
    expect(paiseToUpiDecimalAmount(10000)).toBe('100.00');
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

  it('builds a properly URL-encoded NPCI upi://pay intent URI with pa, pn, am, cu=INR and omits tn even when note is supplied', () => {
    const uriWithNotePassed = buildUpiIntentUri({
      upiId: 'Pushpa.K_01-2@okhdfcbank',
      payeeName: 'Pushpa Devi & Co',
      amountPaise: 5000,
      note: 'BHARDE settlement: Metro & Auto',
    });

    expect(uriWithNotePassed).toBe(
      'upi://pay?pa=pushpa.k_01-2%40okhdfcbank&pn=Pushpa%20Devi%20%26%20Co&am=50.00&cu=INR',
    );
    const parsed = new URL(uriWithNotePassed);
    expect(parsed.searchParams.get('pa')).toBe('pushpa.k_01-2@okhdfcbank');
    expect(parsed.searchParams.get('pn')).toBe('Pushpa Devi & Co');
    expect(parsed.searchParams.get('am')).toBe('50.00');
    expect(parsed.searchParams.get('cu')).toBe('INR');
    expect(parsed.searchParams.has('tn')).toBe(false);
    expect(uriWithNotePassed).not.toContain('tn=');
    // Ensure %20 is used rather than '+' for Indian UPI app compatibility
    expect(uriWithNotePassed).not.toContain('+');
    // Ensure validateUpiIntentUri accepts the generated URI
    expect(() => validateUpiIntentUri(uriWithNotePassed)).not.toThrow();
  });

  it('produces identical minimal URI without tn when note is absent or empty, and safely encodes special characters', () => {
    const uriWithoutNote = buildUpiIntentUri({
      upiId: 'Pushpa@okhdfcbank',
      payeeName: 'Pushpa Devi',
      amountPaise: 1050,
    });
    expect(uriWithoutNote).toBe(
      'upi://pay?pa=pushpa%40okhdfcbank&pn=Pushpa%20Devi&am=10.50&cu=INR',
    );
    expect(uriWithoutNote).not.toContain('tn=');
    expect(() => validateUpiIntentUri(uriWithoutNote)).not.toThrow();

    const uriWithSpecialChars = buildUpiIntentUri({
      upiId: 'rahul.s-99@ok-sbi',
      payeeName: 'Rahul / Auto & Ride #1',
      amountPaise: 1,
      note: '   ',
    });
    expect(uriWithSpecialChars).toBe(
      'upi://pay?pa=rahul.s-99%40ok-sbi&pn=Rahul%20%2F%20Auto%20%26%20Ride%20%231&am=0.01&cu=INR',
    );
    expect(uriWithSpecialChars).not.toContain('tn=');
    expect(() => validateUpiIntentUri(uriWithSpecialChars)).not.toThrow();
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

describe('Native Android UPI Chooser vs Web UPI Intent Launcher', () => {
  const validUri =
    'upi://pay?pa=pushpa%40okhdfcbank&pn=Pushpa&am=10.50&cu=INR';

  let assignSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsNativePlatform.mockReturnValue(false);
    mockGetPlatform.mockReturnValue('web');
    assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('launches via UpiChooser on native Android when canOpenUrl succeeds and openChooser completes', async () => {
    mockIsNativePlatform.mockReturnValue(true);
    mockGetPlatform.mockReturnValue('android');
    mockCanOpenUrl.mockResolvedValue({ value: true });
    mockOpenChooser.mockResolvedValue({ completed: true });

    const result = await launchUpiIntentUri(validUri);

    expect(result).toEqual({ launched: true, platform: 'android' });
    expect(mockCanOpenUrl).toHaveBeenCalledTimes(1);
    expect(mockCanOpenUrl).toHaveBeenCalledWith({ url: validUri });
    expect(mockOpenChooser).toHaveBeenCalledTimes(1);
    expect(mockOpenChooser).toHaveBeenCalledWith({
      url: validUri,
      title: 'Pay via UPI',
    });
    expect(mockOpenUrl).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
  });

  it('rejects with NO_UPI_APP and skips openChooser when Android reports no compatible UPI handler', async () => {
    mockIsNativePlatform.mockReturnValue(true);
    mockGetPlatform.mockReturnValue('android');
    mockCanOpenUrl.mockResolvedValue({ value: false });

    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      name: 'UpiLaunchError',
      code: 'NO_UPI_APP',
    });
    expect(mockCanOpenUrl).toHaveBeenCalledWith({ url: validUri });
    expect(mockOpenChooser).not.toHaveBeenCalled();
    expect(mockOpenUrl).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
  });

  it('rejects with LAUNCH_FAILED when canOpenUrl succeeds but openChooser returns completed: false', async () => {
    mockIsNativePlatform.mockReturnValue(true);
    mockGetPlatform.mockReturnValue('android');
    mockCanOpenUrl.mockResolvedValue({ value: true });
    mockOpenChooser.mockResolvedValue({ completed: false });

    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      name: 'UpiLaunchError',
      code: 'LAUNCH_FAILED',
      message: 'Could not open UPI app chooser. Copy the UPI ID or scan the QR code to pay manually.',
    });
    expect(mockOpenChooser).toHaveBeenCalledWith({
      url: validUri,
      title: 'Pay via UPI',
    });
    expect(mockOpenUrl).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
  });

  it('rejects with LAUNCH_FAILED when openChooser rejects and does not fall back to direct launch', async () => {
    mockIsNativePlatform.mockReturnValue(true);
    mockGetPlatform.mockReturnValue('android');
    mockCanOpenUrl.mockResolvedValue({ value: true });
    mockOpenChooser.mockRejectedValue(new Error('ActivityNotFoundException'));

    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      name: 'UpiLaunchError',
      code: 'LAUNCH_FAILED',
      message: 'Could not open UPI app chooser. Copy the UPI ID or scan the QR code to pay manually.',
    });
    expect(mockOpenUrl).not.toHaveBeenCalled();

    mockOpenChooser.mockRejectedValueOnce(new Error('Could not open UPI app chooser.'));
    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      name: 'UpiLaunchError',
      code: 'LAUNCH_FAILED',
      message: 'Could not open UPI app chooser. Copy the UPI ID or scan the QR code to pay manually.',
    });

    mockOpenChooser.mockRejectedValueOnce(new Error('No compatible UPI app was found on this device.'));
    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      name: 'UpiLaunchError',
      code: 'NO_UPI_APP',
    });

    mockOpenChooser.mockRejectedValueOnce(
      Object.assign(new Error('Sensitive Android internal detail'), { code: 'NO_UPI_APP' }),
    );
    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      name: 'UpiLaunchError',
      code: 'NO_UPI_APP',
      message:
        'No compatible UPI app was found on this device. Copy the UPI ID or scan the QR code to pay manually, or record the payment below.',
    });

    mockOpenChooser.mockRejectedValueOnce(
      Object.assign(new Error('Uri.parse internal failure detail'), { code: 'INVALID_URI' }),
    );
    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      name: 'UpiLaunchError',
      code: 'INVALID_URI',
      message: 'Invalid UPI intent URI.',
    });

    mockOpenChooser.mockRejectedValueOnce(
      Object.assign(new Error('java.lang.SecurityException: component info'), {
        code: 'LAUNCH_FAILED',
      }),
    );
    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      name: 'UpiLaunchError',
      code: 'LAUNCH_FAILED',
      message: 'Could not open UPI app chooser. Copy the UPI ID or scan the QR code to pay manually.',
    });

    mockCanOpenUrl.mockRejectedValue(new Error('Bridge failure'));
    await expect(launchUpiIntentUri(validUri)).rejects.toMatchObject({
      code: 'LAUNCH_FAILED',
    });
  });

  it('rejects invalid UPI URIs on both native Android and web without calling UpiChooser or window.location.assign', async () => {
    const invalidUris = [
      '',
      'https://example.com',
      'upi://pay?',
      'upi://pay?pa=invalid-vpa&am=10.00&cu=INR',
      'upi://pay?pa=pushpa%40okhdfcbank&am=-5&cu=INR',
      'upi://pay?pa=pushpa%40okhdfcbank&am=10.00&cu=USD',
      'upi://pay?pa=pushpa%40okhdfcbank&am=10.00\n',
    ];

    for (const bad of invalidUris) {
      mockIsNativePlatform.mockReturnValue(true);
      mockGetPlatform.mockReturnValue('android');
      await expect(launchUpiIntentUri(bad)).rejects.toMatchObject({
        code: 'INVALID_URI',
      });

      mockIsNativePlatform.mockReturnValue(false);
      mockGetPlatform.mockReturnValue('web');
      await expect(launchUpiIntentUri(bad)).rejects.toMatchObject({
        code: 'INVALID_URI',
      });
    }

    expect(mockCanOpenUrl).not.toHaveBeenCalled();
    expect(mockOpenChooser).not.toHaveBeenCalled();
    expect(mockOpenUrl).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
  });

  it('preserves window.location.assign on ordinary web browsers and never calls UpiChooser or AppLauncher', async () => {
    mockIsNativePlatform.mockReturnValue(false);
    mockGetPlatform.mockReturnValue('web');

    const result = await launchUpiIntentUri(validUri);

    expect(result).toEqual({ launched: true, platform: 'web' });
    expect(assignSpy).toHaveBeenCalledTimes(1);
    expect(assignSpy).toHaveBeenCalledWith(validUri);
    expect(mockCanOpenUrl).not.toHaveBeenCalled();
    expect(mockOpenChooser).not.toHaveBeenCalled();
    expect(mockOpenUrl).not.toHaveBeenCalled();
  });
});
