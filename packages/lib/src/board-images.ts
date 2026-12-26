import { fail } from './core.ts';
import { shape } from './validation.ts';
import type { BoardImage } from './board-types.ts';

export const BOARD_IMAGE_BYTES = 4 * 1024 * 1024;
export const BOARD_IMAGE_COUNT = 4;
/** Base64 expansion plus room for the text, JSON-RPC and gateway envelopes. */
export const BOARD_REQUEST_BYTES = Math.ceil(BOARD_IMAGE_BYTES * 1.5);

/** Never trust a platform filename, extension or sender-supplied MIME type. */
export function imageMime(bytes: Uint8Array): BoardImage['mimeType'] | undefined {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('GIF89a') || head.startsWith('GIF87a')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp';
  return undefined;
}

export function boardImages(value: unknown): BoardImage[] {
  if (!Array.isArray(value) || !value.length || value.length > BOARD_IMAGE_COUNT) {
    fail('invalid_request', 'Include one to four images per post.');
  }
  let remaining = BOARD_IMAGE_BYTES;
  return value.map(item => {
    const { data, mimeType, alt } = shape(item, 'image', ['data', 'mimeType', 'alt']);
    if (typeof data !== 'string' || (alt !== undefined && (typeof alt !== 'string' || alt.length > 160 || /[\r\n]/.test(alt)))) {
      fail('invalid_request', 'Use base64 image data and an optional one-line caption.');
    }
    if (data.length > Math.ceil(remaining / 3) * 4) fail('payload_too_large', 'Images exceed 4 MiB in total.');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > remaining) fail('payload_too_large', 'Images exceed 4 MiB in total.');
    const actual = imageMime(bytes);
    if (!actual || actual !== mimeType || bytes.toString('base64') !== data) {
      fail('invalid_request', 'Use a base64 PNG, JPEG, GIF or WebP matching its MIME type.');
    }
    remaining -= bytes.length;
    return { data, mimeType: actual, ...(alt ? { alt } : {}) };
  });
}
