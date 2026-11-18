import sharp from 'sharp';
import { httpError } from './httpError.js';

export interface SanitizedImage {
  buffer: Buffer;
  contentType: 'image/webp';
  ext: 'webp';
}

const DEFAULT_MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_DIM = 1600;
const WEBP_QUALITY = 82;

function assertRasterImage(buf: Buffer): void {
  // Snap BOM / leading whitespace then scan the first 1KB for active-content
  // markers (SVG, XML, HTML). Even though re-encoding rasterises SVGs into WebP,
  // we reject them outright so vendors cannot ship scriptable assets.
  const sample = buf.subarray(0, 1024).toString('latin1').replace(/^\uFEFF/, '').toLowerCase();
  if (
    sample.includes('<svg') ||
    sample.includes('<?xml') ||
    sample.includes('<!doctype html') ||
    sample.includes('<html') ||
    sample.startsWith('<')
  ) {
    throw httpError(400, 'SVG and other non-raster image formats are not allowed');
  }
}

/**
 * Content-sniffs and re-encodes an arbitrary image payload to a bounded WebP.
 * Re-encoding via sharp strips any embedded active content (scripts, weird MIME
 * types) and normalises dimensions, preventing CDN-hosted XSS / abuse.
 */
export async function sanitizeImageUpload(
  raw: Buffer,
  maxBytes: number = DEFAULT_MAX_IMAGE_BYTES,
): Promise<SanitizedImage> {
  if (!raw || raw.length === 0) {
    throw httpError(400, 'Empty image');
  }
  if (raw.length > maxBytes) {
    throw httpError(400, `Image too large. Maximum size is ${Math.round(maxBytes / 1024 / 1024)}MB`);
  }
  assertRasterImage(raw);

  let webp: Buffer;
  try {
    webp = await sharp(raw)
      .rotate()
      .resize({ width: MAX_DIM, height: MAX_DIM, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY, effort: 6 })
      .toBuffer();
  } catch {
    throw httpError(400, 'Could not read image file. Please upload a valid JPEG, PNG, WebP or HEIC image.');
  }

  return { buffer: webp, contentType: 'image/webp', ext: 'webp' };
}

/**
 * Validates that a buffer claims to be an MP4-family video container (mp4/mov/m4v)
 * by sniffing the ISO-BMFF `ftyp` box. Rejects everything else.
 */
export function assertVideoContainer(raw: Buffer): 'video/mp4' {
  if (!raw || raw.length < 12) {
    throw httpError(400, 'Invalid video file');
  }
  // ISO-BMFF: <4-byte size><"ftyp"><major-brand ...>
  const ftyp = raw.subarray(4, 8).toString('latin1');
  if (ftyp !== 'ftyp') {
    throw httpError(400, 'Only MP4 / MOV video files are supported');
  }
  return 'video/mp4';
}