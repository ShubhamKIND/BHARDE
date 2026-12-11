import { AppLauncher } from '@capacitor/app-launcher';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { inspectQrImageBinary, type QrBinaryFormat } from './qrBinary';

/**
 * BHARDE V1 — UPI Validation, QR File Security & Intent URI Helpers
 *
 * All currency conversion uses integer paise arithmetic only.
 */

export interface UpiChooserPlugin {
  openChooser(options: { url: string; title?: string }): Promise<{ completed: boolean }>;
}

export const UpiChooser = registerPlugin<UpiChooserPlugin>('UpiChooser');

export const MAX_QR_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const ALLOWED_QR_MIME_TYPES = ['image/png', 'image/jpeg', 'image/jpg'] as const;
export const ALLOWED_QR_EXTENSIONS = ['png', 'jpg', 'jpeg'] as const;

export type AllowedQrExtension = (typeof ALLOWED_QR_EXTENSIONS)[number];

export type UpiIdValidationResult =
  | { readonly valid: true; readonly normalized: string }
  | { readonly valid: false; readonly error: string };

export type QrFileValidationResult =
  | { readonly valid: true; readonly extension: AllowedQrExtension; readonly contentType: string }
  | { readonly valid: false; readonly error: string };

export type UpiLaunchErrorCode = 'INVALID_URI' | 'NO_UPI_APP' | 'LAUNCH_FAILED';

export class UpiLaunchError extends Error {
  readonly code: UpiLaunchErrorCode;

  constructor(code: UpiLaunchErrorCode, message: string) {
    super(message);
    this.name = 'UpiLaunchError';
    this.code = code;
  }
}

export interface UpiLaunchResult {
  readonly launched: true;
  readonly platform: 'android' | 'web';
}

const UPI_LOCAL_PART_RE = /^[a-z0-9._-]{2,64}$/;
const UPI_HANDLE_RE = /^[a-z0-9][a-z0-9-]{0,33}[a-z0-9]$/;

/**
 * Validates and normalizes an Indian UPI ID (VPA), neutral across any provider/bank.
 */
export function validateUpiId(raw: string): UpiIdValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'Please enter a UPI ID.' };
  }
  if (/\s/.test(trimmed)) {
    return { valid: false, error: 'UPI ID cannot contain spaces.' };
  }

  const normalized = trimmed.toLowerCase();
  if (normalized.length < 5 || normalized.length > 100) {
    return { valid: false, error: 'UPI ID must be between 5 and 100 characters.' };
  }

  const parts = normalized.split('@');
  if (parts.length !== 2) {
    return {
      valid: false,
      error: 'Enter a valid UPI ID with one @ symbol (e.g. name@okaxis).',
    };
  }

  const [localPart, handlePart] = parts;
  if (
    !UPI_LOCAL_PART_RE.test(localPart) ||
    localPart.startsWith('.') ||
    localPart.endsWith('.') ||
    localPart.includes('..')
  ) {
    return {
      valid: false,
      error: 'UPI username before @ contains invalid characters or dots.',
    };
  }

  if (!UPI_HANDLE_RE.test(handlePart)) {
    return {
      valid: false,
      error: 'UPI bank handle after @ must be at least 2 letters or digits.',
    };
  }

  return { valid: true, normalized };
}

/**
 * Validates QR image file extension, MIME type, MIME-vs-extension match, and file size before upload.
 */
export function validateQrImageFile(file: File): QrFileValidationResult {
  if (!file || file.size <= 0) {
    return { valid: false, error: 'Selected image file is empty.' };
  }

  if (file.size > MAX_QR_FILE_BYTES) {
    return {
      valid: false,
      error: 'QR code image must be 2 MB or smaller.',
    };
  }

  const extRaw = file.name.split('.').pop()?.trim().toLowerCase() ?? '';
  if (
    extRaw !== 'png' &&
    extRaw !== 'jpg' &&
    extRaw !== 'jpeg'
  ) {
    return {
      valid: false,
      error: 'Only PNG, JPG, or JPEG QR code images are supported.',
    };
  }

  const mime = (file.type ?? '').trim().toLowerCase();
  if (
    mime.length > 0 &&
    !(ALLOWED_QR_MIME_TYPES as readonly string[]).includes(mime)
  ) {
    return {
      valid: false,
      error: 'Only PNG, JPG, or JPEG QR code images are supported.',
    };
  }

  if (mime === 'image/png' && extRaw !== 'png') {
    return {
      valid: false,
      error: 'File MIME type (PNG) does not match its filename extension.',
    };
  }

  if ((mime === 'image/jpeg' || mime === 'image/jpg') && extRaw === 'png') {
    return {
      valid: false,
      error: 'File MIME type (JPEG) does not match its .png extension.',
    };
  }

  const contentType =
    mime && (ALLOWED_QR_MIME_TYPES as readonly string[]).includes(mime)
      ? mime === 'image/jpg'
        ? 'image/jpeg'
        : mime
      : extRaw === 'png'
        ? 'image/png'
        : 'image/jpeg';

  return {
    valid: true,
    extension: extRaw,
    contentType,
  };
}

/**
 * Verifies deep PNG/JPEG container structure, dimensions, APNG absence, and trailing-payload absence.
 */
export async function verifyQrImageMagicBytes(
  file: Blob,
  expectedFormat?: QrBinaryFormat,
): Promise<boolean> {
  try {
    const buffer =
      typeof file.arrayBuffer === 'function'
        ? await file.arrayBuffer()
        : await new Response(file).arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const result = inspectQrImageBinary(bytes, expectedFormat);
    return result.valid;
  } catch {
    return false;
  }
}

/**
 * Converts integer paise to a UPI-compatible decimal string ("120.50")
 * without floating-point arithmetic.
 */
export function paiseToUpiDecimalAmount(amountPaise: number): string {
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw new Error('Amount must be a positive integer in paise.');
  }
  const rupees = Math.floor(amountPaise / 100);
  const paise = amountPaise % 100;
  return `${rupees}.${String(paise).padStart(2, '0')}`;
}

export interface UpiIntentParams {
  readonly upiId: string;
  readonly payeeName: string;
  readonly amountPaise: number;
  /** Deprecated: transaction note (`tn`) is intentionally omitted for PhonePe/UPI intent compatibility. */
  readonly note?: string;
}

/**
 * Builds a standard NPCI UPI deep-link URI (`upi://pay?pa=...&pn=...&am=...&cu=INR`).
 * Uses `%20` percent-encoding rather than `+` for broad compatibility with Indian UPI apps.
 */
export function buildUpiIntentUri({
  upiId,
  payeeName,
  amountPaise,
}: UpiIntentParams): string {
  const validation = validateUpiId(upiId);
  if (!validation.valid) {
    throw new Error(validation.error);
  }
  const amountStr = paiseToUpiDecimalAmount(amountPaise);
  const safeName = (payeeName.trim() || 'BHARDE Member').slice(0, 80);

  return (
    `upi://pay?pa=${encodeURIComponent(validation.normalized)}` +
    `&pn=${encodeURIComponent(safeName)}` +
    `&am=${amountStr}` +
    `&cu=INR`
  );
}

/**
 * Validates that a UPI intent URI is a well-formed `upi://pay?...` link before dispatch.
 */
export function validateUpiIntentUri(uri: string): void {
  if (typeof uri !== 'string' || !uri || uri !== uri.trim() || /[\s\r\n]/.test(uri)) {
    throw new UpiLaunchError('INVALID_URI', 'Invalid UPI intent URI.');
  }
  if (!uri.startsWith('upi://pay?') || uri.length <= 'upi://pay?'.length) {
    throw new UpiLaunchError('INVALID_URI', 'Invalid UPI intent URI.');
  }

  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new UpiLaunchError('INVALID_URI', 'Invalid UPI intent URI.');
  }

  if (parsed.protocol !== 'upi:' || parsed.hostname !== 'pay') {
    throw new UpiLaunchError('INVALID_URI', 'Invalid UPI intent URI.');
  }

  const payeeAddress = parsed.searchParams.get('pa');
  if (!payeeAddress || !validateUpiId(payeeAddress).valid) {
    throw new UpiLaunchError('INVALID_URI', 'Invalid UPI intent URI: missing or invalid payee UPI ID.');
  }

  const currency = parsed.searchParams.get('cu');
  if (currency !== null && currency !== 'INR') {
    throw new UpiLaunchError('INVALID_URI', 'Invalid UPI intent URI: unsupported currency.');
  }

  const amount = parsed.searchParams.get('am');
  if (amount !== null && (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0)) {
    throw new UpiLaunchError('INVALID_URI', 'Invalid UPI intent URI: invalid payment amount.');
  }
}

function isNativeAndroidPlatform(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

async function launchAndroidUpiIntent(uri: string): Promise<UpiLaunchResult> {
  let canOpenResult: { value: boolean };
  try {
    canOpenResult = await AppLauncher.canOpenUrl({ url: uri });
  } catch {
    throw new UpiLaunchError(
      'LAUNCH_FAILED',
      'Could not open a compatible UPI app. Copy the UPI ID or scan the QR code to pay manually.',
    );
  }

  if (!canOpenResult?.value) {
    throw new UpiLaunchError(
      'NO_UPI_APP',
      'No compatible UPI app was found on this device. Copy the UPI ID or scan the QR code to pay manually, or record the payment below.',
    );
  }

  let chooserResult: { completed: boolean };
  try {
    chooserResult = await UpiChooser.openChooser({
      url: uri,
      title: 'Pay via UPI',
    });
  } catch (err: unknown) {
    if (err instanceof UpiLaunchError) {
      throw err;
    }
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    const message = err instanceof Error ? err.message : '';
    if (code === 'INVALID_URI') {
      throw new UpiLaunchError('INVALID_URI', 'Invalid UPI intent URI.');
    }
    if (
      code === 'NO_UPI_APP' ||
      message.includes('No compatible UPI app') ||
      message.includes('NO_UPI_APP')
    ) {
      throw new UpiLaunchError(
        'NO_UPI_APP',
        'No compatible UPI app was found on this device. Copy the UPI ID or scan the QR code to pay manually, or record the payment below.',
      );
    }
    throw new UpiLaunchError(
      'LAUNCH_FAILED',
      'Could not open UPI app chooser. Copy the UPI ID or scan the QR code to pay manually.',
    );
  }

  if (chooserResult?.completed !== true) {
    throw new UpiLaunchError(
      'LAUNCH_FAILED',
      'Could not open UPI app chooser. Copy the UPI ID or scan the QR code to pay manually.',
    );
  }

  return { launched: true, platform: 'android' };
}

/**
 * Launches an external UPI application via Android AppLauncher on native Android,
 * while preserving `window.location.assign` on ordinary web browsers.
 */
export async function launchUpiIntentUri(uri: string): Promise<UpiLaunchResult> {
  validateUpiIntentUri(uri);

  if (isNativeAndroidPlatform()) {
    return launchAndroidUpiIntent(uri);
  }

  window.location.assign(uri);
  return { launched: true, platform: 'web' };
}
