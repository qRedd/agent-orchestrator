import fs from 'node:fs';
import path from 'node:path';
import { OUTPUT_DIR } from './config.js';

export const VALID_ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4'] as const;
export type ImageAspect = (typeof VALID_ASPECTS)[number];
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB

const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

export function sanitizeBaseFilename(raw: string | undefined): { ok: true; base: string } | { ok: false; error: string } {
  if (!raw || !raw.trim()) {
    return { ok: true, base: `img-${Date.now()}` };
  }
  const s = raw.trim();
  if (s.includes('/') || s.includes('\\') || s.includes('..') || s.includes(':')) {
    return { ok: false, error: 'The file name cannot contain paths, ".." or ":".' };
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(s)) {
    return { ok: false, error: 'The file name can contain only letters, digits, "-" and "_".' };
  }
  if (WINDOWS_RESERVED.test(s)) {
    return { ok: false, error: `The name "${s}" is reserved by Windows.` };
  }
  return { ok: true, base: s.slice(0, 80) };
}

export function detectImageInfo(filePath: string): {
  ok: true;
  format: 'png' | 'jpeg' | 'webp';
  ext: '.png' | '.jpg' | '.webp';
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
} | { ok: false; error: string } {
  const lst = fs.lstatSync(filePath);
  if (lst.isSymbolicLink()) return { ok: false, error: 'Refused: the image file is a link.' };
  if (!lst.isFile()) return { ok: false, error: 'The image path is not a file.' };
  if (lst.size === 0) return { ok: false, error: 'The image file is empty.' };
  if (lst.size > MAX_IMAGE_BYTES) return { ok: false, error: `The image is larger than 25 MB (${lst.size} bytes).` };

  // The type and the dimensions are in the first part of the file.
  const buf = Buffer.alloc(Math.min(lst.size, 1024 * 1024));
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const headText = buf.subarray(0, 256).toString('utf8').trimStart();
  if (headText.startsWith('<svg') || headText.startsWith('<?xml')) {
    return { ok: false, error: 'Format SVG refuzat (accept doar PNG, JPEG, WebP).' };
  }

  // PNG
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return { ok: true, format: 'png', ext: '.png', mime: 'image/png', bytes: lst.size, width, height };
  }

  // JPEG
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let width: number | null = null;
    let height: number | null = null;
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      if (marker === 0xff) { offset++; continue; } // padding
      if (marker === 0xd9 || marker === 0xda) break; // image data or end: no size before it
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { offset += 2; continue; } // no length field
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        height = buf.readUInt16BE(offset + 5);
        width = buf.readUInt16BE(offset + 7);
        break;
      }
      const len = buf.readUInt16BE(offset + 2);
      if (len < 2) break;
      offset += 2 + len;
    }
    return { ok: true, format: 'jpeg', ext: '.jpg', mime: 'image/jpeg', bytes: lst.size, width, height };
  }

  // WebP
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    let width: number | null = null;
    let height: number | null = null;
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      width = 1 + buf.readUIntLE(24, 3);
      height = 1 + buf.readUIntLE(27, 3);
    } else if (chunk === 'VP8 ' && buf.length >= 30) {
      width = buf.readUInt16LE(26) & 0x3fff;
      height = buf.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L' && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      width = (b & 0x3fff) + 1;
      height = ((b >> 14) & 0x3fff) + 1;
    }
    return { ok: true, format: 'webp', ext: '.webp', mime: 'image/webp', bytes: lst.size, width, height };
  }

  return { ok: false, error: 'Unsupported image format (only PNG, JPEG and WebP, checked by content).' };
}

/** Why image generation failed, when it is the service and not the request. */
export function classifyImageFailure(text: string): 'quota' | 'overloaded' | null {
  const t = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/overloaded|unavailable|\b503\b|high demand|at capacity|suprasolicit|supraincarc/.test(t)) return 'overloaded';
  if (/resource_exhausted|quota|rate.?limit|too many requests|\b429\b|out of .{0,20}generations|limit (was |has been )?(reached|exceeded)|limita .{0,40}(atins|depasit)|\bcota\b/.test(t)) return 'quota';
  return null;
}

/** Copies an image to the output folder under a free name; never replaces an existing file. */
export function saveToOutput(source: string, baseName: string, ext: string): string {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  for (let n = 1; ; n++) {
    const dest = path.join(OUTPUT_DIR, `${baseName}${n > 1 ? `-${n}` : ''}${ext}`);
    try {
      fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
      return dest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

export function isStrictlyInsideDir(candidatePath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); // "..notes.txt" is a normal name
}
