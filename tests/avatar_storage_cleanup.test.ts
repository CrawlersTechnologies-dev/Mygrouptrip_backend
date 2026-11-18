import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};
const r2 = new Set<string>();

function matches(row: Row, where: Record<string, any> = {}): boolean {
  return Object.entries(where).every(([field, cond]) => (field === 'NOT' ? !matches(row, cond) : row[field] === cond));
}

const MODELS = ['tripMember', 'chatMessage', 'voiceClip', 'galleryImage', 'tripPost', 'tripPostComment', 'eventReview'];
const failSync = { on: false };

vi.mock('../src/shared/database/prisma.client.js', () => {
  const client: Record<string, any> = {};
  for (const m of MODELS) {
    client[m] = {
      updateMany: async ({ where, data }: any) => {
        const rows = (tables[m] || []).filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    };
  }
  client.$transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
    if (failSync.on) throw new Error('db down');
    return fn(client);
  };
  return { prisma: client };
});

vi.mock('../src/utils/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/storage.js')>();
  return {
    ...actual,
    isConfigured: () => true,
    deleteObject: vi.fn(async (key: string) => {
      r2.delete(key);
    }),
  };
});

const { cleanupReplacedAvatar } = await import('../src/modules/profile/avatarStorage.js');

const url = (key: string) => `https://cdn.test/${key}`;

beforeEach(() => {
  for (const m of MODELS) tables[m] = [];
  r2.clear();
  failSync.on = false;
});

describe('profile avatar replacement', () => {
  it('syncs every denormalized copy to the new picture, then deletes the old avatar object', async () => {
    const oldKey = 'avatars/u1/old.webp';
    const newKey = 'avatars/u1/new.webp';
    r2.add(oldKey).add(newKey);
    tables.tripMember = [{ user_id: 'u1', picture: url(oldKey) }, { user_id: 'u2', picture: url('avatars/u2/x.webp') }];
    tables.chatMessage = [{ user_id: 'u1', user_picture: url(oldKey) }];
    tables.galleryImage = [{ uploaded_by: 'u1', uploaded_by_picture: url(oldKey) }];
    tables.eventReview = [{ user_id: 'u1', user_pic: url(oldKey) }];

    await cleanupReplacedAvatar('u1', url(oldKey), url(newKey));

    expect(tables.tripMember[0].picture).toBe(url(newKey));
    expect(tables.tripMember[1].picture).toBe(url('avatars/u2/x.webp'));
    expect(tables.chatMessage[0].user_picture).toBe(url(newKey));
    expect(tables.galleryImage[0].uploaded_by_picture).toBe(url(newKey));
    expect(tables.eventReview[0].user_pic).toBe(url(newKey));
    expect(r2.has(oldKey)).toBe(false);
    expect(r2.has(newKey)).toBe(true);
  });

  it("never deletes pictures that are not this user's own avatar object", async () => {
    r2.add('avatars/u2/theirs.webp');
    await cleanupReplacedAvatar('u1', 'https://lh3.googleusercontent.com/a/photo', url('avatars/u1/new.webp'));
    await cleanupReplacedAvatar('u1', url('avatars/u2/theirs.webp'), url('avatars/u1/new.webp'));
    expect(r2.has('avatars/u2/theirs.webp')).toBe(true);
  });

  it('keeps the old object when syncing the copies fails, so no live reference breaks', async () => {
    r2.add('avatars/u1/old.webp');
    failSync.on = true;
    await cleanupReplacedAvatar('u1', url('avatars/u1/old.webp'), url('avatars/u1/new.webp'));
    expect(r2.has('avatars/u1/old.webp')).toBe(true);
  });

  it('deletes the old avatar when the picture is removed', async () => {
    r2.add('avatars/u1/old.webp');
    tables.tripPost = [{ user_id: 'u1', user_picture: url('avatars/u1/old.webp') }];
    await cleanupReplacedAvatar('u1', url('avatars/u1/old.webp'), '');
    expect(tables.tripPost[0].user_picture).toBe('');
    expect(r2.has('avatars/u1/old.webp')).toBe(false);
  });
});
