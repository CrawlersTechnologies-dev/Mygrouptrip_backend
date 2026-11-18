import { prisma } from '../shared/database/prisma.client.js';
import { chatManager } from '../websocket/manager.js';
import * as storage from '../utils/storage.js';
import { genVoiceId } from '../utils/ids.js';
import { logger } from '../utils/logger.js';
import type { AuthenticatedUser } from '../middleware/auth.js';

type Res<T> = [T | null, string | null];

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DURATION_MS = 60 * 1000;
const ALLOWED_MIMES = new Set([
  'audio/webm',
  'audio/webm;codecs=opus',
  'audio/ogg',
  'audio/ogg;codecs=opus',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
]);
const MIME_EXT: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/webm;codecs=opus': 'webm',
  'audio/ogg': 'ogg',
  'audio/ogg;codecs=opus': 'ogg',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

async function broadcast(trip_id: string, event: string, data: Record<string, unknown>): Promise<void> {
  try {
    await chatManager.broadcast(trip_id, { type: event, data });
  } catch {
    /* ignore */
  }
}

async function isLeader(trip_id: string, user_id: string): Promise<boolean> {
  const trip = await prisma.trip.findUnique({ where: { trip_id }, select: { leader_id: true } });
  return Boolean(trip && trip.leader_id === user_id);
}

function decodeAndCheck(audio_b64: string): { data?: Buffer; error?: string } {
  if (!audio_b64) return { error: 'audio_b64 is required' };
  let b = audio_b64;
  if (b.startsWith('data:')) {
    const idx = b.indexOf(',');
    if (idx < 0) return { error: 'Malformed data URL' };
    b = b.slice(idx + 1);
  }
  let raw: Buffer;
  try {
    raw = Buffer.from(b, 'base64');
  } catch {
    return { error: 'audio_b64 is not valid base64' };
  }
  if (raw.length === 0) return { error: 'Empty audio' };
  if (raw.length > MAX_BYTES) return { error: `Audio too large (max ${MAX_BYTES / 1024} KB)` };
  return { data: raw };
}

async function serialize(c: {
  voice_id: string;
  trip_id: string;
  user_id: string;
  user_name: string | null;
  picture: string | null;
  url: string;
  storage_key: string;
  mime: string;
  duration_ms: number;
  created_at: Date;
}): Promise<Record<string, unknown>> {
  let url = c.url;
  if (c.storage_key) {
    try {
      // Never serve a persisted (possibly expired) signed URL — always re-sign
      // from the object key at read time.
      url = await storage.getUrl(c.storage_key);
    } catch {
      /* fallback to stored reference */
    }
  }
  return {
    voice_id: c.voice_id,
    trip_id: c.trip_id,
    user_id: c.user_id,
    user_name: c.user_name,
    picture: c.picture,
    url,
    storage_key: c.storage_key,
    mime: c.mime,
    duration_ms: c.duration_ms,
    created_at: c.created_at.toISOString(),
  };
}

export async function createClip(
  trip_id: string,
  data: { audio_b64?: string; mime?: string; duration_ms?: number },
  user: AuthenticatedUser,
): Promise<Res<Record<string, unknown>>> {
  const { data: raw, error } = decodeAndCheck(data.audio_b64 ?? '');
  if (error || !raw) return [null, error ?? 'invalid audio'];

  const mime = (data.mime ?? 'audio/webm').toLowerCase();
  if (!ALLOWED_MIMES.has(mime)) return [null, `Unsupported mime type: ${mime}`];

  const duration_ms = Number(data.duration_ms ?? 0);
  if (!Number.isFinite(duration_ms) || duration_ms <= 0) return [null, 'duration_ms must be > 0'];
  if (duration_ms > MAX_DURATION_MS) return [null, `Clip too long (max ${MAX_DURATION_MS / 1000}s)`];

  if (!storage.isConfigured()) return [null, storage.missingConfigMessage()];

  const voice_id = genVoiceId();
  const ext = MIME_EXT[mime] ?? 'webm';
  const key = storage.generateStorageKey('voice', trip_id, ext);
  try {
    await storage.uploadBytes(key, raw, mime.split(';')[0]);
  } catch (err) {
    logger.error({ err, trip_id }, 'Voice clip upload to R2 failed');
    return [null, 'Failed to upload clip. Please try again.'];
  }
  const created = await prisma.voiceClip.create({
    data: {
      voice_id,
      trip_id,
      user_id: user.user_id,
      user_name: user.name,
      picture: user.picture ?? '',
      // Store the object key, NOT a short-lived signed URL. serialize() re-signs
      // a fresh URL on every read.
      url: key,
      storage_key: key,
      mime,
      duration_ms,
    },
  });
  const payload = await serialize(created);
  await broadcast(trip_id, 'voice_uploaded', payload);
  return [payload, null];
}

export async function listClips(trip_id: string, limit = 100, before_id?: string | null): Promise<Array<Record<string, unknown>>> {
  const capped = Math.min(Math.max(1, limit), 100);
  const where: Record<string, unknown> = { trip_id };
  if (before_id) {
    const anchor = await prisma.voiceClip.findUnique({
      where: { voice_id: before_id },
      select: { created_at: true },
    });
    if (anchor) where.created_at = { lt: anchor.created_at };
  }
  const rows = await prisma.voiceClip.findMany({ where, orderBy: { created_at: 'desc' }, take: capped });
  return Promise.all(rows.map(serialize));
}

export async function getClip(trip_id: string, voice_id: string): Promise<Record<string, unknown> | null> {
  const c = await prisma.voiceClip.findFirst({ where: { voice_id, trip_id } });
  return c ? serialize(c) : null;
}

export async function deleteClip(trip_id: string, voice_id: string, user: AuthenticatedUser): Promise<Res<{ ok: true }>> {
  const clip = await prisma.voiceClip.findFirst({ where: { voice_id, trip_id } });
  if (!clip) return [null, 'Clip not found'];
  if (clip.user_id !== user.user_id && !(await isLeader(trip_id, user.user_id))) {
    return [null, 'Only the owner or leader can delete this clip'];
  }
  if (clip.storage_key) {
    try {
      await storage.deleteObject(clip.storage_key);
    } catch {
      /* ignore */
    }
  }
  await prisma.voiceClip.delete({ where: { voice_id } });
  await broadcast(trip_id, 'voice_deleted', { voice_id });
  return [{ ok: true }, null];
}
