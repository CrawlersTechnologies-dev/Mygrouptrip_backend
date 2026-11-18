import type { AuthenticatedUser } from '../../middleware/auth.js';
import { httpError } from '../../utils/httpError.js';
import * as mediaService from './mediaService.js';
import type { MediaView } from './mediaService.js';

/**
 * Parses POST /stories/upload multipart bodies: one media file per request
 * (field `file`) plus an optional `thumbnail` part for videos. One-file-per-call
 * keeps upload progress and retry per-file on flaky mobile networks.
 *
 * No ffmpeg/HLS here on purpose — this codebase has no transcode binary or job
 * queue. Original MP4 is stored and served directly. When usage justifies it,
 * add a queue + worker that re-encodes to HLS post-upload and swaps `url` from
 * original.mp4 to hls/master.m3u8 without any API shape change.
 */

type MultipartRequest = {
  parts: () => AsyncIterable<{
    type: string;
    fieldname: string;
    filename?: string;
    mimetype?: string;
    toBuffer: () => Promise<Buffer>;
    value?: unknown;
  }>;
};

export async function handleUpload(
  request: MultipartRequest,
  user: AuthenticatedUser,
): Promise<MediaView> {
  let fileBuf: Buffer | null = null;
  let filename = '';
  let mimetype = '';
  let thumbBuf: Buffer | null = null;

  for await (const part of request.parts()) {
    if (part.type === 'file' && part.fieldname === 'file') {
      filename = part.filename || 'upload';
      mimetype = part.mimetype || '';
      fileBuf = await part.toBuffer();
    } else if (part.type === 'file' && part.fieldname === 'thumbnail') {
      thumbBuf = await part.toBuffer();
    }
  }

  if (!fileBuf) throw httpError(400, 'file is required');

  const kind = mediaService.classify(filename, mimetype);
  if (!kind) throw httpError(400, 'Unsupported file type');

  if (kind === 'IMAGE') return mediaService.storeImageMedia(user, filename, fileBuf);
  return mediaService.storeVideoMedia(user, filename, fileBuf, thumbBuf);
}