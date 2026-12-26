import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { BOARD_IMAGE_BYTES, BOARD_IMAGE_COUNT, imageMime, type BoardImage, type Json } from '@onlyne/lib';

/** Only relay images already materialized by this connector in its media directory. */
export async function incomingImages(directory: string | undefined, attachments: Json | undefined): Promise<BoardImage[]> {
  if (!directory || !Array.isArray(attachments) || !attachments.length) return [];
  const root = await realpath(directory).catch(() => undefined);
  if (!root) return [];
  const images: BoardImage[] = [];
  let remaining = BOARD_IMAGE_BYTES;
  for (const item of attachments) {
    if (!remaining || images.length === BOARD_IMAGE_COUNT) break;
    if (!item || typeof item !== 'object' || Array.isArray(item) || item.kind !== 'image' || typeof item.path !== 'string') continue;
    try {
      const path = await realpath(item.path);
      const rel = relative(root, path);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) continue;
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || !info.size || info.size > remaining) continue;
        const bytes = Buffer.alloc(info.size);
        if ((await file.read(bytes)).bytesRead !== bytes.length) continue;
        const mimeType = imageMime(bytes);
        if (!mimeType) continue;
        const alt = typeof item.alt === 'string' ? item.alt.split(/[\r\n]/)[0]?.slice(0, 160) : undefined;
        images.push({ mimeType, data: bytes.toString('base64'), ...(alt ? { alt } : {}) });
        remaining -= info.size;
      } finally { await file.close(); }
    } catch { /* Missing or unreadable files must never block the original message. */ }
  }
  return images;
}
