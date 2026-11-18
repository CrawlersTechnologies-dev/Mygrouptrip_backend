import { prisma } from '../../shared/database/prisma.client.js';
import {
  deleteObjects,
  getPrivateSignedUrl,
  getPublicUrl,
  isConfigured,
  isPrivateConfigured,
  isPrivateKey,
  listObjects,
} from '../../utils/storage.js';

// Uploads land in R2 before (sometimes well before, e.g. drafts) the row that links
// them is written, so recent objects are never reported or deleted as unlinked.
export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
export const MAX_DELETE_BATCH = 500;
const MAX_LISTED = 2000;

export const IMAGE_EXT = /\.(webp|jpe?g|png|gif|avif|heic|heif|bmp)$/i;

// Upload folders whose objects are linked only through database rows. Folders
// referenced from code or config (e.g. brand_logos) must never be listed here.
export const CLEANUP_FOLDERS = [
  { id: 'avatars', label: 'Profile photos' },
  { id: 'trip-covers', label: 'Trip covers' },
  { id: 'gallery', label: 'Trip gallery' },
  { id: 'stories', label: 'Stories' },
  { id: 'events', label: 'Event images' },
  { id: 'agency-media', label: 'Agency media' },
  { id: 'agency', label: 'Agency logos & photos' },
  { id: 'chat', label: 'Chat images' },
  { id: 'kyc', label: 'KYC documents' },
] as const;

export type CleanupFolderId = (typeof CLEANUP_FOLDERS)[number]['id'];

// Tables whose text merely mentions keys (logs), so they must not count as links.
const NON_LINK_TABLES = new Set(['_prisma_migrations', 'admin_audit_logs']);

export function isCleanupFolder(folder: string): folder is CleanupFolderId {
  return CLEANUP_FOLDERS.some((f) => f.id === folder);
}

function isPrivateFolder(folder: string): boolean {
  return isPrivateKey(`${folder}/`);
}

export function listCleanupFolders() {
  return CLEANUP_FOLDERS.map((f) => ({
    ...f,
    private: isPrivateFolder(f.id),
    available: isConfigured() && (!isPrivateFolder(f.id) || isPrivateConfigured()),
  }));
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function textColumnsByTable(): Promise<Map<string, string[]>> {
  const rows = await prisma.$queryRawUnsafe<Array<{ table_name: string; column_name: string }>>(
    `SELECT c.table_name, c.column_name
       FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
        AND (c.data_type IN ('text', 'character varying', 'json', 'jsonb')
             OR (c.data_type = 'ARRAY' AND c.udt_name IN ('_text', '_varchar')))`,
  );
  const byTable = new Map<string, string[]>();
  for (const { table_name, column_name } of rows) {
    if (NON_LINK_TABLES.has(table_name)) continue;
    byTable.set(table_name, [...(byTable.get(table_name) || []), column_name]);
  }
  return byTable;
}

/** Text of every row (all tables, one query) where some text-like column matches any LIKE pattern. */
async function scanDatabaseText(patterns: string[]): Promise<string[]> {
  const selects = [...(await textColumnsByTable())].map(([table, columns]) => {
    const text = columns.map((c) => `${quoteIdent(c)}::text`);
    return `SELECT concat_ws(' ', ${text.join(', ')}) AS v FROM ${quoteIdent(table)} WHERE ${text.map((t) => `${t} LIKE ANY($1::text[])`).join(' OR ')}`;
  });
  if (selects.length === 0 || patterns.length === 0) return [];
  const rows = await prisma.$queryRawUnsafe<Array<{ v: string | null }>>(selects.join('\nUNION ALL\n'), patterns);
  return rows.map((r) => r.v || '');
}

/**
 * Every key under `folder/` that any text, JSON or text-array column in the database
 * mentions — as a bare key, public URL, signed URL or inside JSON. Matching on raw
 * text errs toward "linked", so a live object is never reported as unlinked.
 */
export async function findReferencedKeys(folder: CleanupFolderId): Promise<Set<string>> {
  const referenced = new Set<string>();
  const keyPattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(folder)}/[A-Za-z0-9._~%/-]+`, 'g');
  for (const text of await scanDatabaseText([`%${folder}/%`])) {
    for (const match of text.match(keyPattern) || []) {
      let key = match;
      try {
        key = decodeURIComponent(match);
      } catch {
        // keep the raw match
      }
      referenced.add(key);
    }
  }
  return referenced;
}

/** Random file id of a key: `gallery/t1/k8F2xQ91_thumb.webp` -> `k8F2xQ91` (thumbs share their image's id). */
export function fileIdOf(key: string): string {
  return (key.split('/').pop() || '').replace(/\.[^.]+$/, '').replace(/_thumb$/, '');
}

const MIN_FILE_ID_LEN = 6;

/**
 * Second safety net: keys whose file id appears anywhere in the database, in any form
 * (e.g. stored without the folder, or the thumbnail of a still-linked image).
 */
async function keysWithMentionedFileId(keys: string[]): Promise<Set<string>> {
  const mentioned = new Set<string>();
  const checkable = keys.filter((k) => fileIdOf(k).length >= MIN_FILE_ID_LEN);
  keys.filter((k) => fileIdOf(k).length < MIN_FILE_ID_LEN).forEach((k) => mentioned.add(k));
  for (let i = 0; i < checkable.length; i += 500) {
    const batch = checkable.slice(i, i + 500);
    const texts = await scanDatabaseText([...new Set(batch.map((k) => `%${fileIdOf(k)}%`))]);
    for (const key of batch) {
      if (texts.some((t) => t.includes(fileIdOf(key)))) mentioned.add(key);
    }
  }
  return mentioned;
}

export interface UnlinkedImage {
  key: string;
  url: string;
  size: number;
  last_modified: string | null;
  owner_id: string;
}

export interface UnlinkedReport {
  folder: CleanupFolderId;
  available: boolean;
  total_images: number;
  linked: number;
  recent_skipped: number;
  unlinked_count: number;
  unlinked_bytes: number;
  truncated: boolean;
  images: UnlinkedImage[];
}

const ownerIdFromKey = (folder: string, key: string) => key.slice(folder.length + 1).split('/')[0] || '';
const isPastGrace = (lastModified: Date | null, now: number) => !lastModified || now - lastModified.getTime() >= ORPHAN_GRACE_MS;

async function previewUrl(key: string): Promise<string> {
  return isPrivateKey(key) ? getPrivateSignedUrl(key) : getPublicUrl(key);
}

export async function listUnlinkedImages(folder: CleanupFolderId, now = Date.now()): Promise<UnlinkedReport> {
  const empty = { folder, total_images: 0, linked: 0, recent_skipped: 0, unlinked_count: 0, unlinked_bytes: 0, truncated: false, images: [] };
  if (!listCleanupFolders().find((f) => f.id === folder)?.available) return { ...empty, available: false };

  const objects = (await listObjects(`${folder}/`)).filter((o) => IMAGE_EXT.test(o.key));
  const referenced = await findReferencedKeys(folder);

  let linked = 0;
  let recentSkipped = 0;
  const candidates = objects.filter((o) => {
    if (referenced.has(o.key)) {
      linked += 1;
      return false;
    }
    if (!isPastGrace(o.lastModified, now)) {
      recentSkipped += 1;
      return false;
    }
    return true;
  });
  const mentioned = await keysWithMentionedFileId(candidates.map((o) => o.key));
  linked += mentioned.size;
  const unlinked = candidates.filter((o) => !mentioned.has(o.key));
  unlinked.sort((a, b) => (b.lastModified?.getTime() ?? 0) - (a.lastModified?.getTime() ?? 0));

  const images = await Promise.all(
    unlinked.slice(0, MAX_LISTED).map(async (o) => ({
      key: o.key,
      url: await previewUrl(o.key),
      size: o.size,
      last_modified: o.lastModified ? o.lastModified.toISOString() : null,
      owner_id: ownerIdFromKey(folder, o.key),
    })),
  );

  return {
    ...empty,
    available: true,
    total_images: objects.length,
    linked,
    recent_skipped: recentSkipped,
    unlinked_count: unlinked.length,
    unlinked_bytes: unlinked.reduce((sum, o) => sum + o.size, 0),
    truncated: unlinked.length > MAX_LISTED,
    images,
  };
}

export interface UnlinkedDeleteResult {
  deleted: string[];
  skipped: Array<{ key: string; reason: string }>;
}

/**
 * Deletes the requested images, re-verifying each one right before delete: it must
 * be an image inside `folder`, still unlinked, and past the grace period.
 */
export async function deleteUnlinkedImages(folder: CleanupFolderId, keys: string[], now = Date.now()): Promise<UnlinkedDeleteResult> {
  const skipped: UnlinkedDeleteResult['skipped'] = [];
  const candidates: string[] = [];
  for (const key of new Set(keys)) {
    if (!key.startsWith(`${folder}/`) || key.includes('..') || !ownerIdFromKey(folder, key) || !IMAGE_EXT.test(key)) {
      skipped.push({ key, reason: 'not an image in this folder' });
    } else {
      candidates.push(key);
    }
  }
  if (candidates.length === 0) return { deleted: [], skipped };
  if (!listCleanupFolders().find((f) => f.id === folder)?.available) {
    return { deleted: [], skipped: [...skipped, ...candidates.map((key) => ({ key, reason: 'storage not configured' }))] };
  }

  const referenced = await findReferencedKeys(folder);
  const ownerPrefixes = [...new Set(candidates.map((k) => `${folder}/${ownerIdFromKey(folder, k)}/`))];
  const listed = await Promise.all(ownerPrefixes.map((prefix) => listObjects(prefix)));
  const existing = new Map(listed.flat().map((o) => [o.key, o]));

  const mentioned = await keysWithMentionedFileId(candidates.filter((k) => existing.has(k) && !referenced.has(k)));
  const deletable: string[] = [];
  for (const key of candidates) {
    const obj = existing.get(key);
    if (!obj) skipped.push({ key, reason: 'not found' });
    else if (referenced.has(key) || mentioned.has(key)) skipped.push({ key, reason: 'still linked' });
    else if (!isPastGrace(obj.lastModified, now)) skipped.push({ key, reason: 'uploaded recently' });
    else deletable.push(key);
  }

  if (deletable.length > 0) await deleteObjects(deletable);
  return { deleted: deletable, skipped };
}
