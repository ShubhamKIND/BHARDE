/**
 * BHARDE V1 — Strict Binary PNG & JPEG Container Inspector
 *
 * Inspects raw file bytes before any browser image decoder runs:
 * - Validates genuine PNG and JPEG structure (never trusts extensions or MIME types alone)
 * - Rejects SVG, HTML, XML, PDF, GIF, ZIP, executables, polyglots, and trailing data
 * - Rejects animated PNGs (APNG acTL/fcTL/fdAT chunks)
 * - Extracts and enforces width, height, and total pixel bounds from IHDR / SOF headers
 *   before raster allocation (decompression-bomb mitigation)
 */

export const MIN_QR_IMAGE_DIMENSION = 64;
export const MAX_QR_IMAGE_DIMENSION = 4096;
export const MAX_QR_IMAGE_TOTAL_PIXELS = 16_777_216; // 4096 x 4096
export const MAX_QR_FILE_BYTES_STRICT = 2 * 1024 * 1024; // 2 MiB

export type QrBinaryFormat = 'png' | 'jpeg';

export type QrBinaryInspectionResult =
  | {
      readonly valid: true;
      readonly format: QrBinaryFormat;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly valid: false;
      readonly error: string;
    };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    ((bytes[offset + 1] << 16) >>> 0) +
    ((bytes[offset + 2] << 8) >>> 0) +
    bytes[offset + 3]
  );
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  const limit = Math.min(bytes.length, offset + length);
  for (let i = offset; i < limit; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function matchesPrefix(bytes: Uint8Array, prefix: ReadonlyArray<number>): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function detectKnownDangerousPrefix(bytes: Uint8Array): string | null {
  const head = asciiAt(bytes, 0, 512).trimStart().toLowerCase();
  if (
    head.startsWith('<svg') ||
    head.startsWith('<?xml') ||
    head.includes('<svg') ||
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<script')
  ) {
    return 'SVG, HTML, and active script files are not allowed. Please upload a PNG or JPG image.';
  }
  if (head.startsWith('%pdf-')) {
    return 'PDF files are not supported. Please upload a PNG or JPG QR code image.';
  }
  if (head.startsWith('gif87a') || head.startsWith('gif89a')) {
    return 'GIF and animated images are not allowed. Please upload a static PNG or JPG QR code image.';
  }
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return 'Archive files are not allowed. Please upload a PNG or JPG QR code image.';
  }
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    return 'Executable files are not allowed.';
  }
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    return 'Executable files are not allowed.';
  }
  return null;
}

function validateImageDimensions(width: number, height: number): string | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return 'Invalid or corrupted QR image dimensions.';
  }
  if (width < MIN_QR_IMAGE_DIMENSION || height < MIN_QR_IMAGE_DIMENSION) {
    return `QR code image is too small (minimum ${MIN_QR_IMAGE_DIMENSION}x${MIN_QR_IMAGE_DIMENSION} pixels).`;
  }
  if (width > MAX_QR_IMAGE_DIMENSION || height > MAX_QR_IMAGE_DIMENSION) {
    return `QR code image dimensions exceed the maximum allowed ${MAX_QR_IMAGE_DIMENSION}x${MAX_QR_IMAGE_DIMENSION} pixels.`;
  }
  if (width * height > MAX_QR_IMAGE_TOTAL_PIXELS) {
    return 'QR code image pixel count exceeds the maximum allowed limit.';
  }
  return null;
}

function inspectPngBinary(
  bytes: Uint8Array,
  expectedFormat?: QrBinaryFormat,
): QrBinaryInspectionResult {
  if (expectedFormat === 'jpeg') {
    return {
      valid: false,
      error: 'File contents (PNG) do not match the declared JPG/JPEG file type.',
    };
  }
  if (bytes.length < 33) {
    return { valid: false, error: 'Invalid or truncated PNG image file.' };
  }

  const ihdrLength = readUint32BE(bytes, 8);
  const ihdrType = asciiAt(bytes, 12, 4);
  if (ihdrType !== 'IHDR' || ihdrLength !== 13) {
    return { valid: false, error: 'Invalid PNG image header.' };
  }

  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  const dimError = validateImageDimensions(width, height);
  if (dimError) {
    return { valid: false, error: dimError };
  }

  let offset = 8;
  let sawIend = false;
  let sawIdat = false;

  while (offset + 12 <= bytes.length) {
    const chunkLength = readUint32BE(bytes, offset);
    const chunkType = asciiAt(bytes, offset + 4, 4);
    if (!/^[A-Za-z]{4}$/.test(chunkType)) {
      return { valid: false, error: 'Malformed PNG chunk detected.' };
    }

    const chunkTotalBytes = 12 + chunkLength;
    if (chunkLength > 0x7fffffff || offset + chunkTotalBytes > bytes.length) {
      return { valid: false, error: 'Invalid or truncated PNG image file.' };
    }

    if (chunkType === 'acTL' || chunkType === 'fcTL' || chunkType === 'fdAT') {
      return {
        valid: false,
        error: 'Animated PNG images are not allowed. Please upload a static PNG or JPG QR image.',
      };
    }

    if (chunkType === 'IDAT') {
      sawIdat = true;
    }

    offset += chunkTotalBytes;

    if (chunkType === 'IEND') {
      if (chunkLength !== 0) {
        return { valid: false, error: 'Malformed PNG end chunk.' };
      }
      sawIend = true;
      break;
    }
  }

  if (!sawIend || !sawIdat) {
    return { valid: false, error: 'Invalid or incomplete PNG image file.' };
  }

  if (offset !== bytes.length) {
    return {
      valid: false,
      error: 'PNG file contains unexpected trailing data and was rejected.',
    };
  }

  return {
    valid: true,
    format: 'png',
    width,
    height,
  };
}

function isSofDimensionMarker(marker: number): boolean {
  return (
    marker === 0xc0 ||
    marker === 0xc1 ||
    marker === 0xc2 ||
    marker === 0xc3 ||
    marker === 0xc5 ||
    marker === 0xc6 ||
    marker === 0xc7 ||
    marker === 0xc9 ||
    marker === 0xca ||
    marker === 0xcb ||
    marker === 0xcd ||
    marker === 0xce ||
    marker === 0xcf
  );
}

function inspectJpegBinary(
  bytes: Uint8Array,
  expectedFormat?: QrBinaryFormat,
): QrBinaryInspectionResult {
  if (expectedFormat === 'png') {
    return {
      valid: false,
      error: 'File contents (JPEG) do not match the declared PNG file type.',
    };
  }
  if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return { valid: false, error: 'Invalid or truncated JPEG image file.' };
  }

  let offset = 2;
  let width: number | null = null;
  let height: number | null = null;
  let sawSos = false;
  let sawEoi = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      return { valid: false, error: 'Malformed JPEG marker framing detected.' };
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      return { valid: false, error: 'Invalid or truncated JPEG image file.' };
    }

    const marker = bytes[offset];
    offset += 1;

    if (marker === 0x00) {
      return { valid: false, error: 'Invalid JPEG marker detected.' };
    }
    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (offset + 2 > bytes.length) {
      return { valid: false, error: 'Truncated JPEG segment header.' };
    }
    const segLen = readUint16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) {
      return { valid: false, error: 'Invalid JPEG segment length.' };
    }

    if (isSofDimensionMarker(marker)) {
      if (segLen < 8) {
        return { valid: false, error: 'Invalid JPEG frame dimensions.' };
      }
      const sofHeight = readUint16BE(bytes, offset + 3);
      const sofWidth = readUint16BE(bytes, offset + 5);
      const dimError = validateImageDimensions(sofWidth, sofHeight);
      if (dimError) {
        return { valid: false, error: dimError };
      }
      width = sofWidth;
      height = sofHeight;
    }

    offset += segLen;

    if (marker === 0xda) {
      sawSos = true;
      // Scan entropy-coded data until a non-stuffed, non-restart marker appears.
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        let nextOffset = offset + 1;
        while (nextOffset < bytes.length && bytes[nextOffset] === 0xff) {
          nextOffset += 1;
        }
        if (nextOffset >= bytes.length) {
          return { valid: false, error: 'Truncated JPEG image stream.' };
        }
        const scanByte = bytes[nextOffset];
        if (scanByte === 0x00 || (scanByte >= 0xd0 && scanByte <= 0xd7)) {
          offset = nextOffset + 1;
          continue;
        }
        // Reached next marker (e.g. EOI 0xD9 or another progressive scan marker)
        offset = nextOffset - 1;
        break;
      }
    }
  }

  if (width === null || height === null || !sawSos || !sawEoi) {
    return { valid: false, error: 'Invalid or incomplete JPEG image file.' };
  }

  if (offset !== bytes.length) {
    return {
      valid: false,
      error: 'JPEG file contains unexpected trailing data and was rejected.',
    };
  }

  return {
    valid: true,
    format: 'jpeg',
    width,
    height,
  };
}

/**
 * Inspects raw bytes of an uploaded or re-encoded image file for genuine PNG/JPEG structure,
 * dimension bounds, absence of animation (APNG), and absence of trailing polyglot payloads.
 */
export function inspectQrImageBinary(
  bytes: Uint8Array,
  expectedFormat?: QrBinaryFormat,
): QrBinaryInspectionResult {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    return { valid: false, error: 'Selected image file is empty.' };
  }
  if (bytes.length > MAX_QR_FILE_BYTES_STRICT) {
    return { valid: false, error: 'QR code image must be 2 MB or smaller.' };
  }

  const danger = detectKnownDangerousPrefix(bytes);
  if (danger) {
    return { valid: false, error: danger };
  }

  if (matchesPrefix(bytes, PNG_SIGNATURE)) {
    return inspectPngBinary(bytes, expectedFormat);
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return inspectJpegBinary(bytes, expectedFormat);
  }

  return {
    valid: false,
    error: 'Invalid image file. Please select a genuine PNG, JPG, or JPEG QR code image.',
  };
}
