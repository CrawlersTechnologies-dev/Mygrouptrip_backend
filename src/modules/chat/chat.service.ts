import sharp from 'sharp';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError, HttpError } from '../../utils/httpError.js';
import { chatManager } from '../../websocket/manager.js';
import * as storage from '../../utils/storage.js';
import { genMsgId, genVoiceId } from '../../utils/ids.js';
import { logger } from '../../utils/logger.js';
import type { AuthenticatedUser } from '../../middleware/auth.js';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DISPLAY_MAX_DIM = 1600;
const WEBP_QUALITY = 85;

const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_DURATION_MS = 60 * 1000;
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/webm;codecs=opus',
  'audio/ogg',
  'audio/ogg;codecs=opus',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
]);
const AUDIO_MIME_EXT: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/webm;codecs=opus': 'webm',
  'audio/ogg': 'ogg',
  'audio/ogg;codecs=opus': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

const DATA_URL_RE = /^data:([\w/.+-]+);base64,(.+)$/s;

function decodeB64(field: string, label: string): { data?: Buffer; error?: string } {
  const m = DATA_URL_RE.exec(field ?? '');
  const b64 = m ? m[2] : field;
  try {
    const raw = Buffer.from(b64, 'base64');
    if (raw.length === 0) return { error: `Empty ${label.toLowerCase()}` };
    return { data: raw };
  } catch {
    return { error: `${label} is not valid base64` };
  }
}

async function toWebp(raw: Buffer): Promise<Buffer> {
  try {
    return await sharp(raw)
      .rotate()
      .resize({ width: DISPLAY_MAX_DIM, height: DISPLAY_MAX_DIM, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY, effort: 6 })
      .toBuffer();
  } catch (err) {
    throw httpError(400, 'Could not read image file');
  }
}

async function uploadChatImage(trip_id: string, msg_id: string, imageField: string): Promise<{ url: string; key: string }> {
  if (!storage.isConfigured()) throw httpError(400, storage.missingConfigMessage());
  const { data, error } = decodeB64(imageField, 'Image');
  if (error || !data) throw httpError(400, error ?? 'Invalid image');
  if (data.length > MAX_IMAGE_BYTES) throw httpError(400, 'Image too large (max ~8MB)');
  const webp = await toWebp(data);
  const key = storage.generateStorageKey('chat', trip_id, 'webp');
  try {
    await storage.uploadBytes(key, webp, 'image/webp');
  } catch (err) {
    logger.error({ err, trip_id }, 'Chat image upload to R2 failed');
    throw httpError(502, 'Failed to upload image. Please try again.');
  }
  const url = await storage.getUrl(key);
  return { url, key };
}

async function uploadChatAudio(
  trip_id: string,
  audio_b64: string,
  mime: string,
  duration_ms: number,
): Promise<{ voice_id: string; url: string; key: string }> {
  if (!storage.isConfigured()) throw httpError(400, storage.missingConfigMessage());
  const rawMime = (mime || 'audio/webm').toLowerCase().trim();
  const baseMime = rawMime.split(';')[0].trim();
  const targetMime = ALLOWED_AUDIO_MIMES.has(rawMime) ? rawMime : baseMime;
  if (!ALLOWED_AUDIO_MIMES.has(targetMime) && !ALLOWED_AUDIO_MIMES.has(baseMime)) {
    throw httpError(400, `Unsupported audio type: ${rawMime}`);
  }
  const validDuration = Math.max(100, Math.round(Number(duration_ms) || 1000));
  if (validDuration > MAX_AUDIO_DURATION_MS)
    throw httpError(400, `Voice note too long (max ${MAX_AUDIO_DURATION_MS / 1000}s)`);
  const { data, error } = decodeB64(audio_b64, 'Audio');
  if (error || !data) throw httpError(400, error ?? 'Invalid audio');
  if (data.length > MAX_AUDIO_BYTES) throw httpError(400, `Voice note too large (max ${MAX_AUDIO_BYTES / 1024} KB)`);
  const voice_id = genVoiceId();
  const ext = AUDIO_MIME_EXT[targetMime] ?? AUDIO_MIME_EXT[baseMime] ?? 'webm';
  const key = storage.generateStorageKey('voice', trip_id, ext);
  try {
    await storage.uploadBytes(key, data, baseMime);
  } catch (err) {
    logger.error({ err, trip_id }, 'Chat audio upload to R2 failed');
    throw httpError(502, 'Failed to upload voice note. Please try again.');
  }
  const url = await storage.getUrl(key);
  return { voice_id, url, key };
}

async function serializeMsgAsync(m: {
  msg_id: string;
  trip_id: string;
  user_id: string;
  user_name: string;
  user_picture: string;
  text: string;
  image: string | null;
  image_key: string | null;
  voice_id: string | null;
  audio_url: string | null;
  audio_key: string | null;
  audio_mime: string | null;
  audio_duration_ms: number | null;
  reply_to_id?: string | null;
  reply_to_text?: string | null;
  reply_to_user_name?: string | null;
  edited?: boolean;
  deleted?: boolean;
  updated_at?: Date | null;
  created_at: Date;
}): Promise<Record<string, unknown>> {
  let image = m.image;
  if (m.image_key && storage.isConfigured()) {
    try {
      image = await storage.getUrl(m.image_key);
    } catch {
      /* fallback */
    }
  }

  let audio_url = m.audio_url;
  if (m.audio_key && storage.isConfigured()) {
    try {
      audio_url = await storage.getUrl(m.audio_key);
    } catch {
      /* fallback */
    }
  }

  return {
    msg_id: m.msg_id,
    trip_id: m.trip_id,
    user_id: m.user_id,
    user_name: m.user_name,
    user_picture: m.user_picture,
    text: m.text,
    image,
    image_key: m.image_key,
    voice_id: m.voice_id,
    audio_url,
    audio_key: m.audio_key,
    audio_mime: m.audio_mime,
    audio_duration_ms: m.audio_duration_ms,
    reply_to_id: m.reply_to_id ?? null,
    reply_to_text: m.reply_to_text ?? null,
    reply_to_user_name: m.reply_to_user_name ?? null,
    edited: m.edited ?? false,
    deleted: m.deleted ?? false,
    updated_at: m.updated_at ? m.updated_at.toISOString() : undefined,
    created_at: m.created_at.toISOString(),
  };
}

export async function saveAndBroadcastChat(
  trip_id: string,
  user: AuthenticatedUser,
  text: string,
  image: string | null | undefined,
  audio_b64?: string | null,
  audio_mime?: string | null,
  audio_duration_ms?: number | null,
  reply_to_id?: string | null,
  reply_to_text?: string | null,
  reply_to_user_name?: string | null,
): Promise<Record<string, unknown>> {
  const trimmed = (text ?? '').trim();
  if (!trimmed && !image && !audio_b64) throw httpError(400, 'Empty message');

  const msg_id = genMsgId();
  let image_key: string | null = null;
  if (image) {
    const up = await uploadChatImage(trip_id, msg_id, image);
    image_key = up.key;
  }

  let audio_key: string | null = null;
  let voice_id: string | null = null;
  if (audio_b64) {
    const up = await uploadChatAudio(trip_id, audio_b64, audio_mime ?? 'audio/webm', audio_duration_ms ?? 0);
    audio_key = up.key;
    voice_id = up.voice_id;
  }

  const created = await prisma.chatMessage.create({
    data: {
      msg_id,
      trip_id,
      user_id: user.user_id,
      user_name: user.name,
      user_picture: user.picture ?? '',
      text: trimmed,
      // Persist the object key only — serializeMsgAsync re-signs a fresh,
      // short-lived URL on every read instead of storing one in the DB.
      image: image_key,
      image_key,
      voice_id,
      audio_url: audio_key,
      audio_key,
      audio_mime: audio_key ? audio_mime ?? null : null,
      audio_duration_ms: audio_key ? audio_duration_ms ?? null : null,
      reply_to_id: reply_to_id ?? null,
      reply_to_text: reply_to_text ?? null,
      reply_to_user_name: reply_to_user_name ?? null,
    },
  });
  const payload = await serializeMsgAsync(created);

  await chatManager.broadcast(trip_id, { type: 'message', data: payload });
  return payload;
}

export async function listChatMessages(
  trip_id: string,
  limit = 25,
  before?: string,
): Promise<Array<Record<string, unknown>>> {
  const capped = Math.max(1, Math.min(limit, 100));
  const whereClause: any = { trip_id };

  if (before && typeof before === 'string') {
    const isIsoDate = !isNaN(Date.parse(before));
    if (isIsoDate) {
      whereClause.created_at = { lt: new Date(before) };
    } else {
      const targetMsg = await prisma.chatMessage.findUnique({
        where: { msg_id: before },
        select: { created_at: true },
      });
      if (targetMsg?.created_at) {
        whereClause.created_at = { lt: targetMsg.created_at };
      }
    }
  }

  const msgs = await prisma.chatMessage.findMany({
    where: whereClause,
    orderBy: { created_at: 'desc' },
    take: capped,
  });
  msgs.reverse();
  return Promise.all(msgs.map(serializeMsgAsync));
}

export async function editChatMessage(
  trip_id: string,
  msg_id: string,
  user_id: string,
  text: string,
): Promise<Record<string, unknown>> {
  const msg = await prisma.chatMessage.findFirst({ where: { msg_id, trip_id } });
  if (!msg) throw httpError(404, 'Message not found');
  if (msg.user_id !== user_id) throw httpError(403, 'You can edit only your own message');
  if (msg.audio_url) throw httpError(400, "Voice notes can't be edited — delete and re-record instead");
  const trimmed = (text ?? '').trim();
  if (!trimmed) throw httpError(400, 'Message cannot be empty');
  const updated = await prisma.chatMessage.update({
    where: { msg_id },
    data: { text: trimmed, edited: true, updated_at: new Date() },
  });
  const payload = await serializeMsgAsync(updated);

  await chatManager.broadcast(trip_id, { type: 'message_edited', data: payload });
  return payload;
}

export async function deleteChatMessage(
  trip_id: string,
  msg_id: string,
  user_id: string,
): Promise<{ success: true; msg_id: string }> {
  const msg = await prisma.chatMessage.findFirst({ where: { msg_id, trip_id } });
  if (!msg) throw httpError(404, 'Message not found');
  if (msg.user_id !== user_id) throw httpError(403, 'You can delete only your own message');
  if (msg.image_key) {
    try {
      await storage.deleteObject(msg.image_key);
    } catch {
      /* ignore */
    }
  }
  if (msg.audio_key) {
    try {
      await storage.deleteObject(msg.audio_key);
    } catch {
      /* ignore */
    }
  }
  await prisma.chatMessage.update({
    where: { msg_id },
    data: {
      deleted: true,
      text: '',
      image: null,
      image_key: null,
      voice_id: null,
      audio_url: null,
      audio_key: null,
      audio_mime: null,
      audio_duration_ms: null,
      updated_at: new Date(),
    },
  });
  await chatManager.broadcast(trip_id, { type: 'message_deleted', data: { msg_id } });
  return { success: true, msg_id };
}

export { HttpError };
