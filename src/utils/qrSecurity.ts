/**
 * BHARDE V1 — UPI QR Content Validation, Pixel Decoding, Re-Encoding & Metadata Stripping
 *
 * Security protections:
 * - Decodes QR pixels via jsQR without ever opening or launching decoded links
 * - Accepts ONLY standard `upi://pay?...` payment URIs with valid UPI payee address (pa)
 * - Rejects HTTP/HTTPS URLs, shortened URLs, javascript:/data:/file: URIs, and non-UPI deep links
 * - Re-encodes uploaded PNG/JPEG images through a clean canvas to strip EXIF/XMP/tEXt metadata
 *   and neutralize hidden chunks or non-image payloads
 * - Enforces display URL safety (never SVG, HTML, or javascript: schemes)
 */

import jsQR from 'jsqr';
import {
  inspectQrImageBinary,
  MAX_QR_IMAGE_DIMENSION,
  MAX_QR_IMAGE_TOTAL_PIXELS,
  MIN_QR_IMAGE_DIMENSION,
  type QrBinaryFormat,
} from './qrBinary';
import {
  MAX_QR_FILE_BYTES,
  validateQrImageFile,
  validateUpiId,
  type AllowedQrExtension,
} from './upi';

export const QR_SAFETY_WARNING_TEXT =
  "Only scan this QR using your trusted UPI app. Verify the recipient's UPI ID and payment amount before paying. Never enter your UPI PIN outside your UPI app.";

const MAX_REENCODED_EDGE_PX = 1600;
const DISALLOWED_PARAM_VALUE_RE = /^(javascript|vbscript|data|file|intent):/i;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export type UpiQrPayloadValidationResult =
  | {
      readonly valid: true;
      readonly normalizedUri: string;
      readonly upiId: string;
      readonly payeeName: string | null;
      readonly amount: string | null;
      readonly currency: string;
    }
  | {
      readonly valid: false;
      readonly error: string;
    };

export interface SanitizedQrUploadResult {
  readonly blob: Blob;
  readonly extension: AllowedQrExtension;
  readonly contentType: 'image/png' | 'image/jpeg';
  readonly width: number;
  readonly height: number;
  readonly decodedUpiId: string;
}

export interface DecodedRgbaImage {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly reencode: (
    targetFormat: 'image/png' | 'image/jpeg',
    maxEdgePx?: number,
    quality?: number,
  ) => Promise<Blob>;
}

export type QrImageDecoderFn = (
  bytes: Uint8Array,
  sourceMime: string,
) => Promise<DecodedRgbaImage>;

/**
 * Validates that a decoded QR string is strictly a supported `upi://pay?...` URI.
 * Rejects website URLs, shortened links, javascript/data/file URIs, upi://mandate,
 * and unrelated deep links. Never triggers navigation or app launches.
 */
export function validateDecodedUpiQrPayload(
  rawPayload: string,
): UpiQrPayloadValidationResult {
  if (typeof rawPayload !== 'string') {
    return { valid: false, error: 'Decoded QR payload is invalid.' };
  }

  const trimmed = rawPayload.trim();
  if (!trimmed) {
    return { valid: false, error: 'QR code does not contain any payment data.' };
  }

  if (hasControlCharacters(trimmed)) {
    return {
      valid: false,
      error: 'QR code contains unsupported control characters and was rejected.',
    };
  }

  if (!/^upi:\/\/pay\?/i.test(trimmed)) {
    return {
      valid: false,
      error:
        'Only standard UPI payment QR codes (upi://pay?...) are allowed. Website links and other QR codes are blocked.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'QR code contains a malformed UPI payment URI.' };
  }

  if (
    parsed.protocol.toLowerCase() !== 'upi:' ||
    parsed.hostname.toLowerCase() !== 'pay' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    return {
      valid: false,
      error:
        'Only standard UPI payment QR codes (upi://pay?...) are allowed. Unsupported URIs are blocked.',
    };
  }

  for (const [key, value] of parsed.searchParams.entries()) {
    const cleanKey = key.trim().toLowerCase();
    const cleanValue = value.trim();
    if (
      DISALLOWED_PARAM_VALUE_RE.test(cleanValue) ||
      (cleanKey === 'url' && cleanValue.length > 0)
    ) {
      return {
        valid: false,
        error: 'QR code contains an unsupported external link field and was rejected.',
      };
    }
  }

  const rawPayeeAddress = parsed.searchParams.get('pa');
  if (!rawPayeeAddress) {
    return {
      valid: false,
      error: 'UPI QR code is missing a payee UPI ID (pa parameter).',
    };
  }

  const upiCheck = validateUpiId(rawPayeeAddress);
  if (!upiCheck.valid) {
    return {
      valid: false,
      error: `UPI QR code contains an invalid payee UPI ID: ${upiCheck.error}`,
    };
  }

  const rawCurrency = parsed.searchParams.get('cu');
  if (rawCurrency !== null && rawCurrency.trim().toUpperCase() !== 'INR') {
    return {
      valid: false,
      error: 'Only INR UPI payment QR codes are supported.',
    };
  }

  const rawAmount = parsed.searchParams.get('am');
  let normalizedAmount: string | null = null;
  if (rawAmount !== null && rawAmount.trim() !== '') {
    const cleanAmount = rawAmount.trim();
    if (!/^\d+(\.\d{1,2})?$/.test(cleanAmount) || Number(cleanAmount) <= 0) {
      return {
        valid: false,
        error: 'UPI QR code contains an invalid payment amount.',
      };
    }
    normalizedAmount = cleanAmount;
  }

  const rawPayeeName = parsed.searchParams.get('pn')?.trim() || null;

  return {
    valid: true,
    normalizedUri: trimmed,
    upiId: upiCheck.normalized,
    payeeName: rawPayeeName,
    amount: normalizedAmount,
    currency: 'INR',
  };
}

function cropRgbaRegion(
  data: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  cropWidth: number,
  cropHeight: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(cropWidth * cropHeight * 4);
  for (let row = 0; row < cropHeight; row += 1) {
    const srcStart = ((y0 + row) * width + x0) * 4;
    const srcEnd = srcStart + cropWidth * 4;
    out.set(data.subarray(srcStart, srcEnd), row * cropWidth * 4);
  }
  return out;
}

function downsampleRgbaMaxEdge(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  maxEdge: number,
): { data: Uint8ClampedArray; width: number; height: number } {
  const scale = maxEdge / Math.max(width, height);
  const nextWidth = Math.max(1, Math.round(width * scale));
  const nextHeight = Math.max(1, Math.round(height * scale));
  const out = new Uint8ClampedArray(nextWidth * nextHeight * 4);

  for (let y = 0; y < nextHeight; y += 1) {
    const srcY = Math.min(height - 1, Math.floor((y * height) / nextHeight));
    for (let x = 0; x < nextWidth; x += 1) {
      const srcX = Math.min(width - 1, Math.floor((x * width) / nextWidth));
      const srcIdx = (srcY * width + srcX) * 4;
      const dstIdx = (y * nextWidth + x) * 4;
      out[dstIdx] = data[srcIdx];
      out[dstIdx + 1] = data[srcIdx + 1];
      out[dstIdx + 2] = data[srcIdx + 2];
      out[dstIdx + 3] = data[srcIdx + 3];
    }
  }

  return { data: out, width: nextWidth, height: nextHeight };
}

/**
 * Decodes QR content from RGBA pixel data (supporting dark-mode and full-phone screenshots)
 * and validates that the payload is strictly a safe `upi://pay?...` payment URI.
 */
export function decodeAndValidateUpiQrFromRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): UpiQrPayloadValidationResult {
  if (
    !(data instanceof Uint8ClampedArray) ||
    width <= 0 ||
    height <= 0 ||
    data.length !== width * height * 4
  ) {
    return { valid: false, error: 'Could not inspect QR image pixels.' };
  }

  // Pass 1: Full-resolution scan (supporting normal & dark-mode inverted QRs)
  let decoded = jsQR(data, width, height, { inversionAttempts: 'attemptBoth' });

  // Pass 2: Scaled pass for tall high-DPI mobile screenshots (e.g. 1440x3200)
  if (!decoded && Math.max(width, height) > 900) {
    const scaled = downsampleRgbaMaxEdge(data, width, height, 800);
    decoded = jsQR(scaled.data, scaled.width, scaled.height, {
      inversionAttempts: 'attemptBoth',
    });
  }

  // Pass 3: Center region crop pass for screenshots with heavy header/footer UI chrome
  if (!decoded && width >= 120 && height >= 120) {
    const cropX = Math.floor(width * 0.1);
    const cropY = Math.floor(height * 0.12);
    const cropW = Math.max(64, Math.floor(width * 0.8));
    const cropH = Math.max(64, Math.floor(height * 0.72));
    if (cropX + cropW <= width && cropY + cropH <= height) {
      const cropped = cropRgbaRegion(data, width, cropX, cropY, cropW, cropH);
      decoded = jsQR(cropped, cropW, cropH, { inversionAttempts: 'attemptBoth' });
    }
  }

  if (!decoded || !decoded.data) {
    return {
      valid: false,
      error:
        'Could not detect a valid UPI payment QR code in this image. Please upload a clear PNG or JPG screenshot directly from your UPI app, or use your UPI ID instead.',
    };
  }

  return validateDecodedUpiQrPayload(decoded.data);
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/png' | 'image/jpeg',
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) {
          resolve(blob);
        } else {
          reject(new Error('Image re-encoding failed.'));
        }
      },
      mimeType,
      quality,
    );
  });
}

async function decodeWithBrowserCanvas(
  bytes: Uint8Array,
  sourceMime: string,
): Promise<DecodedRgbaImage> {
  if (typeof document === 'undefined') {
    throw new Error('Image processing is unavailable in this environment.');
  }

  const copyBuffer = new Uint8Array(bytes.byteLength);
  copyBuffer.set(bytes);
  const inputBlob = new Blob([copyBuffer.buffer], { type: sourceMime });

  let source: ImageBitmap | HTMLImageElement;
  let width: number;
  let height: number;
  let cleanup: () => void;

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(inputBlob);
    source = bitmap;
    width = bitmap.width;
    height = bitmap.height;
    cleanup = () => {
      if (typeof bitmap.close === 'function') bitmap.close();
    };
  } else if (typeof Image !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    const objectUrl = URL.createObjectURL(inputBlob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Could not decode image file.'));
        el.src = objectUrl;
      });
      source = img;
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
      cleanup = () => {};
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } else {
    throw new Error('Browser image decoding is unavailable.');
  }

  try {
    if (
      width < MIN_QR_IMAGE_DIMENSION ||
      height < MIN_QR_IMAGE_DIMENSION ||
      width > MAX_QR_IMAGE_DIMENSION ||
      height > MAX_QR_IMAGE_DIMENSION ||
      width * height > MAX_QR_IMAGE_TOTAL_PIXELS
    ) {
      throw new Error('QR code image dimensions are outside allowed safety limits.');
    }

    const inspectCanvas = document.createElement('canvas');
    inspectCanvas.width = width;
    inspectCanvas.height = height;
    const inspectCtx = inspectCanvas.getContext('2d');
    if (!inspectCtx) {
      throw new Error('Could not initialize image processor.');
    }
    inspectCtx.drawImage(source, 0, 0, width, height);
    const imageData = inspectCtx.getImageData(0, 0, width, height);

    const reencode = async (
      targetFormat: 'image/png' | 'image/jpeg',
      maxEdgePx = MAX_REENCODED_EDGE_PX,
      quality = 0.92,
    ): Promise<Blob> => {
      const maxDim = Math.max(width, height);
      const scale = maxDim > maxEdgePx ? maxEdgePx / maxDim : 1;
      const outW = Math.max(MIN_QR_IMAGE_DIMENSION, Math.round(width * scale));
      const outH = Math.max(MIN_QR_IMAGE_DIMENSION, Math.round(height * scale));

      const outCanvas = document.createElement('canvas');
      outCanvas.width = outW;
      outCanvas.height = outH;
      const outCtx = outCanvas.getContext('2d');
      if (!outCtx) {
        throw new Error('Could not initialize image encoder.');
      }

      if (targetFormat === 'image/jpeg') {
        outCtx.fillStyle = '#ffffff';
        outCtx.fillRect(0, 0, outW, outH);
      }
      outCtx.drawImage(inspectCanvas, 0, 0, outW, outH);
      return canvasToBlob(
        outCanvas,
        targetFormat,
        targetFormat === 'image/jpeg' ? quality : undefined,
      );
    };

    return {
      data: imageData.data,
      width,
      height,
      reencode,
    };
  } finally {
    cleanup();
  }
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  const buffer =
    typeof blob.arrayBuffer === 'function'
      ? await blob.arrayBuffer()
      : await new Response(blob).arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Full fail-closed QR upload pipeline:
 * 1. File size, extension, and MIME check
 * 2. Deep PNG/JPEG binary signature, dimension, pixel-count, APNG, and polyglot check
 * 3. Browser pixel decode & dimension verification
 * 4. QR decoding and strict `upi://pay?...` payload validation
 * 5. Clean canvas re-encode to strip EXIF/text metadata & embedded chunks
 * 6. Re-verify re-encoded blob size and binary container integrity
 */
export async function sanitizeAndValidateQrUpload(
  file: File,
  decoder: QrImageDecoderFn = decodeWithBrowserCanvas,
): Promise<SanitizedQrUploadResult> {
  const fileCheck = validateQrImageFile(file);
  if (!fileCheck.valid) {
    throw new Error(fileCheck.error);
  }

  const expectedFormat: QrBinaryFormat =
    fileCheck.extension === 'png' ? 'png' : 'jpeg';

  const rawBytes = await readBlobBytes(file);
  const binaryCheck = inspectQrImageBinary(rawBytes, expectedFormat);
  if (!binaryCheck.valid) {
    throw new Error(binaryCheck.error);
  }

  let decodedImage: DecodedRgbaImage;
  try {
    decodedImage = await decoder(rawBytes, fileCheck.contentType);
  } catch (err: unknown) {
    throw new Error(
      err instanceof Error && err.message
        ? err.message
        : 'Could not process QR code image. Please upload a valid PNG or JPG image.',
      { cause: err },
    );
  }

  if (
    decodedImage.width < MIN_QR_IMAGE_DIMENSION ||
    decodedImage.height < MIN_QR_IMAGE_DIMENSION ||
    decodedImage.width > MAX_QR_IMAGE_DIMENSION ||
    decodedImage.height > MAX_QR_IMAGE_DIMENSION ||
    decodedImage.width * decodedImage.height > MAX_QR_IMAGE_TOTAL_PIXELS
  ) {
    throw new Error('QR code image dimensions are outside allowed safety limits.');
  }

  const qrContentCheck = decodeAndValidateUpiQrFromRgba(
    decodedImage.data,
    decodedImage.width,
    decodedImage.height,
  );
  if (!qrContentCheck.valid) {
    throw new Error(qrContentCheck.error);
  }

  let finalMime: 'image/png' | 'image/jpeg' =
    binaryCheck.format === 'png' ? 'image/png' : 'image/jpeg';
  let finalExtension: AllowedQrExtension =
    finalMime === 'image/png' ? 'png' : 'jpg';

  let cleanBlob = await decodedImage.reencode(finalMime, MAX_REENCODED_EDGE_PX, 0.92);

  // If a dense screenshot re-encoded as PNG exceeds 2 MiB, fall back cleanly to JPEG at 0.92.
  if (cleanBlob.size > MAX_QR_FILE_BYTES && finalMime === 'image/png') {
    finalMime = 'image/jpeg';
    finalExtension = 'jpg';
    cleanBlob = await decodedImage.reencode('image/jpeg', MAX_REENCODED_EDGE_PX, 0.92);
  }

  if (cleanBlob.size <= 0 || cleanBlob.size > MAX_QR_FILE_BYTES) {
    throw new Error('Processed QR code image exceeds the 2 MB size limit.');
  }

  const cleanBytes = await readBlobBytes(cleanBlob);
  const cleanBinaryCheck = inspectQrImageBinary(
    cleanBytes,
    finalMime === 'image/png' ? 'png' : 'jpeg',
  );
  if (!cleanBinaryCheck.valid) {
    throw new Error('Processed QR image failed integrity verification.');
  }

  return {
    blob: cleanBlob,
    extension: finalExtension,
    contentType: finalMime,
    width: cleanBinaryCheck.width,
    height: cleanBinaryCheck.height,
    decodedUpiId: qrContentCheck.upiId,
  };
}

/**
 * Verifies a QR image URL is safe to pass to an HTML <img> element.
 * Allows HTTPS signed URLs, local dev HTTP URLs, and raster PNG/JPEG data URLs (mock mode).
 * Strictly blocks SVG, HTML, javascript:, and unknown schemes.
 */
export function isSafeQrImageUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;

  if (/^data:image\/(png|jpeg|jpg);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
