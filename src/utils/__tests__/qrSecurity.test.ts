// @vitest-environment jsdom

import QRCode from 'qrcode';
import { describe, expect, it, vi } from 'vitest';
import { inspectQrImageBinary } from '../qrBinary';
import {
  decodeAndValidateUpiQrFromRgba,
  isSafeQrImageUrl,
  sanitizeAndValidateQrUpload,
  validateDecodedUpiQrPayload,
  type QrImageDecoderFn,
} from '../qrSecurity';
import { MAX_QR_FILE_BYTES, validateQrImageFile, verifyQrImageMagicBytes } from '../upi';

function buildMinimalPng(
  width: number,
  height: number,
  options?: {
    animatedAcTl?: boolean;
    extraTextChunk?: string;
    trailingBytes?: number[];
  },
): Uint8Array {
  const chunks: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  const pushChunk = (type: string, data: number[]) => {
    const len = data.length;
    chunks.push((len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff);
    for (let i = 0; i < 4; i += 1) {
      chunks.push(type.charCodeAt(i));
    }
    chunks.push(...data);
    chunks.push(0, 0, 0, 0); // synthetic CRC placeholder (parser checks bounds & chunk framing)
  };

  pushChunk('IHDR', [
    (width >>> 24) & 0xff,
    (width >>> 16) & 0xff,
    (width >>> 8) & 0xff,
    width & 0xff,
    (height >>> 24) & 0xff,
    (height >>> 16) & 0xff,
    (height >>> 8) & 0xff,
    height & 0xff,
    8, // bit depth
    2, // color type RGB
    0,
    0,
    0,
  ]);

  if (options?.animatedAcTl) {
    pushChunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]);
  }
  if (options?.extraTextChunk) {
    const encoded = Array.from(new TextEncoder().encode(`Comment\0${options.extraTextChunk}`));
    pushChunk('tEXt', encoded);
  }
  pushChunk('IDAT', [0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);
  pushChunk('IEND', []);

  if (options?.trailingBytes) {
    chunks.push(...options.trailingBytes);
  }
  return new Uint8Array(chunks);
}

function buildMinimalJpeg(
  width: number,
  height: number,
  options?: {
    withExifApp1?: boolean;
    trailingBytes?: number[];
  },
): Uint8Array {
  const bytes: number[] = [0xff, 0xd8];

  // APP0 JFIF
  bytes.push(0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00);

  if (options?.withExifApp1) {
    const exifPayload = Array.from(new TextEncoder().encode('Exif\0\0GPS-SECRET-METADATA'));
    const segLen = exifPayload.length + 2;
    bytes.push(0xff, 0xe1, (segLen >>> 8) & 0xff, segLen & 0xff, ...exifPayload);
  }

  // SOF0 baseline
  bytes.push(
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    (height >>> 8) & 0xff,
    height & 0xff,
    (width >>> 8) & 0xff,
    width & 0xff,
    0x01,
    0x01,
    0x11,
    0x00,
  );

  // SOS + minimal entropy stream + EOI
  bytes.push(0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00);
  bytes.push(0xaa, 0xff, 0x00, 0xbb); // byte-stuffed 0xFF inside entropy stream
  bytes.push(0xff, 0xd9);

  if (options?.trailingBytes) {
    bytes.push(...options.trailingBytes);
  }
  return new Uint8Array(bytes);
}

function renderQrToRgba(
  payload: string,
  options?: { moduleSize?: number; marginModules?: number; darkMode?: boolean },
): { data: Uint8ClampedArray; width: number; height: number } {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });
  const moduleCount = qr.modules.size;
  const moduleSize = options?.moduleSize ?? 6;
  const margin = options?.marginModules ?? 4;
  const dim = (moduleCount + margin * 2) * moduleSize;
  const data = new Uint8ClampedArray(dim * dim * 4);

  const fg = options?.darkMode ? 245 : 15;
  const bg = options?.darkMode ? 18 : 255;

  for (let y = 0; y < dim; y += 1) {
    const modY = Math.floor(y / moduleSize) - margin;
    for (let x = 0; x < dim; x += 1) {
      const modX = Math.floor(x / moduleSize) - margin;
      const isDark =
        modX >= 0 &&
        modY >= 0 &&
        modX < moduleCount &&
        modY < moduleCount &&
        Boolean(qr.modules.get(modY, modX));
      const color = isDark ? fg : bg;
      const idx = (y * dim + x) * 4;
      data[idx] = color;
      data[idx + 1] = color;
      data[idx + 2] = color;
      data[idx + 3] = 255;
    }
  }

  return { data, width: dim, height: dim };
}

function toArrayBufferBlobPart(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

describe('QR Upload Security — Binary Validation, Decompression Bombs & Metadata Stripping', () => {
  it('accepts genuine PNG and JPEG containers within safe dimension bounds', async () => {
    const realQrPngBytes = new Uint8Array(
      await QRCode.toBuffer('upi://pay?pa=member.one@okaxis&pn=Member%20One&cu=INR', {
        type: 'png',
        width: 240,
      }),
    );
    expect(inspectQrImageBinary(realQrPngBytes, 'png')).toMatchObject({
      valid: true,
      format: 'png',
      width: 240,
      height: 240,
    });

    const jpegBytes = buildMinimalJpeg(320, 320);
    expect(inspectQrImageBinary(jpegBytes, 'jpeg')).toEqual({
      valid: true,
      format: 'jpeg',
      width: 320,
      height: 320,
    });
  });

  it('rejects fake .png containing HTML/script or SVG content and rejects extension/MIME spoofing', async () => {
    const htmlAsPng = new File(
      ['<!doctype html><html><script>alert(1)</script></html>'],
      'malicious.png',
      { type: 'image/png' },
    );
    expect(await verifyQrImageMagicBytes(htmlAsPng, 'png')).toBe(false);

    const svgMimeFile = new File(
      ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
      'evil.png',
      { type: 'image/svg+xml' },
    );
    expect(validateQrImageFile(svgMimeFile)).toMatchObject({ valid: false });

    const svgBytesInPng = new File(
      ['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
      'evil.png',
      { type: 'image/png' },
    );
    expect(await verifyQrImageMagicBytes(svgBytesInPng, 'png')).toBe(false);

    // JPEG bytes spoofed as image/png
    const jpegBytes = buildMinimalJpeg(200, 200);
    expect(inspectQrImageBinary(jpegBytes, 'png')).toMatchObject({ valid: false });

    // MIME vs extension mismatch caught upfront
    const mimeSpoofFile = new File([toArrayBufferBlobPart(jpegBytes)], 'qr.png', {
      type: 'image/jpeg',
    });
    expect(validateQrImageFile(mimeSpoofFile)).toMatchObject({ valid: false });
  });

  it('rejects PDF, GIF, ZIP archives, ELF/PE executables, APNG animations, and polyglot trailing payloads', () => {
    expect(inspectQrImageBinary(new TextEncoder().encode('%PDF-1.7\n...')).valid).toBe(false);
    expect(inspectQrImageBinary(new TextEncoder().encode('GIF89a...')).valid).toBe(false);
    expect(inspectQrImageBinary(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])).valid).toBe(false);
    expect(inspectQrImageBinary(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02])).valid).toBe(false);
    expect(inspectQrImageBinary(new Uint8Array([0x4d, 0x5a, 0x90, 0x00])).valid).toBe(false);

    // Animated PNG (acTL chunk)
    const apng = buildMinimalPng(200, 200, { animatedAcTl: true });
    expect(inspectQrImageBinary(apng, 'png')).toMatchObject({ valid: false });

    // Polyglot trailing HTML/script after PNG IEND
    const polyglotPng = buildMinimalPng(200, 200, {
      trailingBytes: Array.from(new TextEncoder().encode('<script>alert(1)</script>')),
    });
    expect(inspectQrImageBinary(polyglotPng, 'png')).toMatchObject({ valid: false });

    // Polyglot trailing bytes after JPEG EOI
    const polyglotJpg = buildMinimalJpeg(200, 200, {
      trailingBytes: Array.from(new TextEncoder().encode('<html>phish</html>')),
    });
    expect(inspectQrImageBinary(polyglotJpg, 'jpeg')).toMatchObject({ valid: false });
  });

  it('rejects oversized (>2 MB), excessive dimensions/pixel counts, and corrupted/truncated images before pixel decoding', async () => {
    const oversized = new File(
      [new Uint8Array(MAX_QR_FILE_BYTES + 1)],
      'huge.png',
      { type: 'image/png' },
    );
    expect(validateQrImageFile(oversized)).toMatchObject({ valid: false });

    // 5000x5000 PNG header bomb (tiny file bytes, huge IHDR dimensions)
    const pngBomb = buildMinimalPng(5000, 5000);
    expect(inspectQrImageBinary(pngBomb, 'png')).toMatchObject({ valid: false });

    // 4096x4097 exceeds total pixel cap if width/height limit is stretched; check 4500x4500 JPEG SOF bomb
    const jpegBomb = buildMinimalJpeg(4500, 4500);
    expect(inspectQrImageBinary(jpegBomb, 'jpeg')).toMatchObject({ valid: false });

    // Too small (< 64px)
    expect(inspectQrImageBinary(buildMinimalPng(32, 32), 'png')).toMatchObject({ valid: false });

    // Truncated PNG
    const truncatedPng = buildMinimalPng(200, 200).slice(0, 20);
    expect(inspectQrImageBinary(truncatedPng, 'png')).toMatchObject({ valid: false });

    // Decoder must NOT even be invoked for header-rejected bombs
    const spyDecoder = vi.fn<QrImageDecoderFn>();
    await expect(
      sanitizeAndValidateQrUpload(
        new File([toArrayBufferBlobPart(pngBomb)], 'bomb.png', { type: 'image/png' }),
        spyDecoder,
      ),
    ).rejects.toThrow(/dimensions/i);
    expect(spyDecoder).not.toHaveBeenCalled();
  });

  it('strips PNG tEXt / JPEG APP1 EXIF metadata during re-encode and fails closed if processor fails', async () => {
    const pngWithTextMeta = buildMinimalPng(240, 240, {
      extraTextChunk: 'GPS=19.0760,72.8777;Author=AttackerPayload',
    });
    const cleanPng = buildMinimalPng(240, 240);
    const rgba = renderQrToRgba('upi://pay?pa=clean.user@okaxis&pn=Clean&cu=INR');

    const decoder: QrImageDecoderFn = async () => ({
      data: rgba.data,
      width: rgba.width,
      height: rgba.height,
      reencode: async () => new Blob([toArrayBufferBlobPart(cleanPng)], { type: 'image/png' }),
    });

    const inputFile = new File([toArrayBufferBlobPart(pngWithTextMeta)], 'my-qr.png', {
      type: 'image/png',
    });
    const sanitized = await sanitizeAndValidateQrUpload(inputFile, decoder);

    const outText = new TextDecoder().decode(await sanitized.blob.arrayBuffer());
    expect(outText).not.toContain('GPS=19.0760');
    expect(outText).not.toContain('tEXt');
    expect(sanitized.contentType).toBe('image/png');
    expect(sanitized.decodedUpiId).toBe('clean.user@okaxis');

    // Also verify JPEG with EXIF APP1 is re-encoded cleanly without EXIF
    const jpgWithExif = buildMinimalJpeg(240, 240, { withExifApp1: true });
    const cleanJpg = buildMinimalJpeg(240, 240, { withExifApp1: false });
    const jpgSanitized = await sanitizeAndValidateQrUpload(
      new File([toArrayBufferBlobPart(jpgWithExif)], 'camera.jpg', { type: 'image/jpeg' }),
      async () => ({
        data: rgba.data,
        width: rgba.width,
        height: rgba.height,
        reencode: async () => new Blob([toArrayBufferBlobPart(cleanJpg)], { type: 'image/jpeg' }),
      }),
    );
    const outJpgText = new TextDecoder().decode(await jpgSanitized.blob.arrayBuffer());
    expect(outJpgText).not.toContain('GPS-SECRET-METADATA');
    expect(jpgSanitized.contentType).toBe('image/jpeg');

    // Fails closed if re-encoder produces malformed output
    await expect(
      sanitizeAndValidateQrUpload(inputFile, async () => ({
        data: rgba.data,
        width: rgba.width,
        height: rgba.height,
        reencode: async () => new Blob(['corrupt-output'], { type: 'image/png' }),
      })),
    ).rejects.toThrow(/integrity verification/i);
  });
});

describe('QR Content Safety — UPI URI Allowlist & Phishing Rejection', () => {
  it('accepts valid standard upi://pay QRs (light-mode and dark-mode) without triggering navigation or app launch', async () => {
    const assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });

    const light = renderQrToRgba(
      'upi://pay?pa=Rider.Two@okhdfcbank&pn=Rider%20Two&cu=INR&am=45.00',
    );
    const resLight = decodeAndValidateUpiQrFromRgba(light.data, light.width, light.height);
    expect(resLight).toMatchObject({
      valid: true,
      upiId: 'rider.two@okhdfcbank',
      amount: '45.00',
      currency: 'INR',
    });

    const dark = renderQrToRgba('upi://pay?pa=night.owl@okicici&pn=Night&cu=INR', {
      darkMode: true,
    });
    const resDark = decodeAndValidateUpiQrFromRgba(dark.data, dark.width, dark.height);
    expect(resDark).toMatchObject({
      valid: true,
      upiId: 'night.owl@okicici',
    });

    expect(assignSpy).not.toHaveBeenCalled();
  });

  it('rejects website URLs, shortened links, javascript/file URIs, and non-UPI deep links embedded in QRs', async () => {
    const dangerousPayloads = [
      'https://phishing-bank.example/pay?amount=500',
      'http://bit.ly/3fakeupi',
      'javascript:alert(document.cookie)',
      'file:///etc/passwd',
      'intent://pay#Intent;scheme=upi;end',
      'tel:+919876543210',
      'upi://mandate?pa=attacker@okaxis&pn=Autopay',
      'upi://pay?pa=not-a-valid-vpa&cu=INR',
      'upi://pay?pa=valid@okaxis&url=https://evil.example',
      'upi://pay?pa=valid@okaxis&cu=USD&am=10.00',
      'Just arbitrary plain text QR',
    ];

    for (const payload of dangerousPayloads) {
      expect(validateDecodedUpiQrPayload(payload)).toMatchObject({ valid: false });

      const rgba = renderQrToRgba(payload);
      expect(decodeAndValidateUpiQrFromRgba(rgba.data, rgba.width, rgba.height)).toMatchObject({
        valid: false,
      });

      const realPng = new Uint8Array(
        await QRCode.toBuffer(payload, { type: 'png', width: 220 }),
      );
      const maliciousFile = new File([toArrayBufferBlobPart(realPng)], 'phish.png', {
        type: 'image/png',
      });

      await expect(
        sanitizeAndValidateQrUpload(maliciousFile, async () => ({
          data: rgba.data,
          width: rgba.width,
          height: rgba.height,
          reencode: async () => new Blob([toArrayBufferBlobPart(realPng)], { type: 'image/png' }),
        })),
      ).rejects.toThrow();
    }
  });

  it('rejects non-QR images (blank pixel buffer) fail-closed', () => {
    const blank = new Uint8ClampedArray(128 * 128 * 4).fill(255);
    expect(decodeAndValidateUpiQrFromRgba(blank, 128, 128)).toMatchObject({ valid: false });
  });

  it('enforces safe QR display URLs (blocks svg, html, javascript:, arbitrary http:)', () => {
    expect(isSafeQrImageUrl('https://kofhqrljewzcplsmetdn.supabase.co/storage/v1/object/sign/upi-qr-codes/abc/qr.png?token=xyz')).toBe(true);
    expect(isSafeQrImageUrl('http://127.0.0.1:54321/storage/v1/object/sign/upi-qr-codes/abc/qr.png')).toBe(true);
    expect(isSafeQrImageUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
    expect(isSafeQrImageUrl('data:image/jpeg;base64,/9j/4AAQ')).toBe(true);

    expect(isSafeQrImageUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(isSafeQrImageUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeQrImageUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeQrImageUrl('http://evil.example/qr.png')).toBe(false);
    expect(isSafeQrImageUrl(null)).toBe(false);
  });
});
