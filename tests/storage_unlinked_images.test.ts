import { describe, it, expect, vi, beforeEach } from 'vitest';

// In-memory "database": table -> rows. Column values are rendered the way Postgres
// casts them to text (JSON for objects, {a,b} for text arrays).
type Row = Record<string, unknown>;
const db: Record<string, Row[]> = {};
const r2 = new Map<string, { size: number; lastModified: Date }>();
const deleted: string[][] = [];

const asText = (v: unknown) => (Array.isArray(v) ? `{${v.join(',')}}` : v && typeof v === 'object' ? JSON.stringify(v) : v == null ? null : String(v));

vi.mock('../src/shared/database/prisma.client.js', () => ({
  prisma: {
    $queryRawUnsafe: async (sql: string, patterns?: string[]) => {
      if (sql.includes('information_schema')) {
        return Object.entries(db).flatMap(([table_name, rows]) =>
          [...new Set(rows.flatMap((r) => Object.keys(r)))].map((column_name) => ({ table_name, column_name })),
        );
      }
      const scanned = [...sql.matchAll(/FROM "([^"]+)"/g)].map((m) => m[1]);
      const needles = patterns!.map((p) => p.replace(/%/g, ''));
      return scanned
        .flatMap((table) => db[table] || [])
        .map((r) => Object.values(r).map(asText).filter((v): v is string => v !== null))
        .filter((vals) => vals.some((v) => needles.some((n) => v.includes(n))))
        .map((vals) => ({ v: vals.join(' ') }));
    },
  },
}));

vi.mock('../src/utils/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/storage.js')>();
  return {
    ...actual,
    isConfigured: () => true,
    isPrivateConfigured: () => true,
    getPublicUrl: (key: string) => `https://cdn.test/${key}`,
    getPrivateSignedUrl: async (key: string) => `https://private.test/${key}?sig=1`,
    listObjects: async (prefix: string) =>
      [...r2.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, ...v })),
    deleteObjects: async (keys: string[]) => {
      deleted.push(keys);
      keys.forEach((k) => r2.delete(k));
    },
  };
});

const { listUnlinkedImages, deleteUnlinkedImages, listCleanupFolders, findReferencedKeys } = await import(
  '../src/modules/admin/storage-orphans.service.js'
);

const NOW = Date.parse('2026-10-15T12:00:00Z');
const OLD = new Date(NOW - 3 * 24 * 60 * 60 * 1000);
const RECENT = new Date(NOW - 2 * 60 * 60 * 1000);
const put = (key: string, lastModified = OLD, size = 100) => r2.set(key, { size, lastModified });

beforeEach(() => {
  for (const t of Object.keys(db)) delete db[t];
  r2.clear();
  deleted.length = 0;
});

describe('admin storage cleanup: unlinked images per folder', () => {
  it('offers only DB-managed upload folders (never code-referenced ones like brand_logos)', () => {
    const ids = listCleanupFolders().map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining(['avatars', 'gallery', 'trip-covers', 'stories', 'chat', 'kyc']));
    expect(ids).not.toContain('brand_logos');
    expect(listCleanupFolders().find((f) => f.id === 'kyc')!.private).toBe(true);
  });

  it('treats a key as linked when any column mentions it: bare key, URL, JSON or text array', async () => {
    db.gallery_images = [{ storage_key: 'gallery/t1/a.webp', thumbnail_key: 'gallery/t1/a_thumb.webp' }];
    db.trips = [{ cover_image: 'https://cdn.test/gallery/t1/b.webp?v=2' }];
    db.host_profiles = [{ draft_data: { photos: ['https://cdn.test/gallery/t1/c.webp'] } }];
    db.host_kyc = [{ verification_photos: ['gallery/t1/d.webp', 'other/x.webp'] }];
    db.notes = [{ body: 'mentions travel-gallery/t1/e.webp only' }];

    const refs = await findReferencedKeys('gallery');
    expect([...refs].sort()).toEqual(['gallery/t1/a.webp', 'gallery/t1/a_thumb.webp', 'gallery/t1/b.webp', 'gallery/t1/c.webp', 'gallery/t1/d.webp']);
  });

  it('lists only unlinked images past the grace period, skipping linked, recent and non-image files', async () => {
    put('trip-covers/t1/Lv1veAAA.webp');
    put('trip-covers/t1/St4leBBB.jpg', OLD, 300);
    put('trip-covers/t2/0ldCCCCC.png', OLD, 200);
    put('trip-covers/t2/Fr3shDDD.webp', RECENT);
    put('trip-covers/t2/notes.pdf');
    put('avatars/u1/Elsewh3r.webp');
    db.trips = [{ trip_id: 't1', cover_image: 'https://cdn.test/trip-covers/t1/Lv1veAAA.webp' }];
    db.admin_audit_logs = [{ details: 'Deleted trip-covers/t2/0ldCCCCC.png earlier' }];

    const report = await listUnlinkedImages('trip-covers', NOW);
    expect(report).toMatchObject({ available: true, total_images: 4, linked: 1, recent_skipped: 1, unlinked_count: 2, unlinked_bytes: 500 });
    expect(report.images.map((i) => i.key).sort()).toEqual(['trip-covers/t1/St4leBBB.jpg', 'trip-covers/t2/0ldCCCCC.png']);
    expect(report.images.find((i) => i.key === 'trip-covers/t2/0ldCCCCC.png')).toMatchObject({ owner_id: 't2', url: 'https://cdn.test/trip-covers/t2/0ldCCCCC.png' });
  });

  it('keeps images whose file id is mentioned in any form, including thumbnails of linked images', async () => {
    put('gallery/t1/Ab3dEf9h.webp');
    put('gallery/t1/Ab3dEf9h_thumb.webp');
    put('gallery/t1/Zz9yXw8v.webp');
    put('gallery/t1/Qq1wEe2r_thumb.webp');
    db.legacy_media = [{ path: 'uploads/Zz9yXw8v.webp' }];
    db.gallery_images = [{ storage_key: 'gallery/t1/Qq1wEe2r.webp' }];

    const report = await listUnlinkedImages('gallery', NOW);
    expect(report.images.map((i) => i.key).sort()).toEqual(['gallery/t1/Ab3dEf9h.webp', 'gallery/t1/Ab3dEf9h_thumb.webp']);
    expect(report.linked).toBe(2);

    db.gallery_images = [];
    db.legacy_media = [];
    const after = await listUnlinkedImages('gallery', NOW);
    expect(after.images.map((i) => i.key).sort()).toEqual([
      'gallery/t1/Ab3dEf9h.webp',
      'gallery/t1/Ab3dEf9h_thumb.webp',
      'gallery/t1/Qq1wEe2r_thumb.webp',
      'gallery/t1/Zz9yXw8v.webp',
    ]);
  });

  it('uses short-lived signed URLs to preview private folders', async () => {
    put('kyc/tour_operators/h1/pan/Kx81mPq2.webp');
    const report = await listUnlinkedImages('kyc', NOW);
    expect(report.images[0].url).toBe('https://private.test/kyc/tour_operators/h1/pan/Kx81mPq2.webp?sig=1');
  });

  it('re-verifies every key before delete and only deletes unlinked, old images in the chosen folder', async () => {
    put('stories/u1/G0neAAAA.webp');
    put('stories/u1/L1veBBBB.webp');
    put('stories/u1/L1veBBBB_thumb.webp');
    put('stories/u1/Fr3shCCC.webp', RECENT);
    put('stories/u1/clip.mp4');
    put('avatars/u1/me.webp');
    db.story_media = [{ storage_key: 'stories/u1/L1veBBBB.webp', thumbnail_key: 'stories/u1/L1veBBBB_thumb.webp' }];

    const result = await deleteUnlinkedImages(
      'stories',
      ['stories/u1/G0neAAAA.webp', 'stories/u1/L1veBBBB.webp', 'stories/u1/L1veBBBB_thumb.webp', 'stories/u1/Fr3shCCC.webp', 'stories/u1/clip.mp4', 'avatars/u1/me.webp', 'stories/u1/M1ssDDDD.webp', 'stories/../avatars/u1/me.webp'],
      NOW,
    );
    expect(result.deleted).toEqual(['stories/u1/G0neAAAA.webp']);
    expect(Object.fromEntries(result.skipped.map((s) => [s.key, s.reason]))).toEqual({
      'stories/u1/L1veBBBB.webp': 'still linked',
      'stories/u1/L1veBBBB_thumb.webp': 'still linked',
      'stories/u1/Fr3shCCC.webp': 'uploaded recently',
      'stories/u1/clip.mp4': 'not an image in this folder',
      'avatars/u1/me.webp': 'not an image in this folder',
      'stories/u1/M1ssDDDD.webp': 'not found',
      'stories/../avatars/u1/me.webp': 'not an image in this folder',
    });
    expect(deleted).toEqual([['stories/u1/G0neAAAA.webp']]);
    expect(r2.has('avatars/u1/me.webp')).toBe(true);
  });
});
