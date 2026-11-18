import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../../shared/database/prisma.client.js';
import { requireAdminUser } from '../admin.middleware.js';
import {
  CLEANUP_FOLDERS,
  MAX_DELETE_BATCH,
  deleteUnlinkedImages,
  listCleanupFolders,
  listUnlinkedImages,
} from '../storage-orphans.service.js';

const folderIds = CLEANUP_FOLDERS.map((f) => f.id) as [string, ...string[]];
const FolderQuery = z.object({ folder: z.enum(folderIds) });
const DeleteUnlinkedIn = z.object({
  folder: z.enum(folderIds),
  keys: z.array(z.string().min(1).max(512)).min(1).max(MAX_DELETE_BATCH),
});

export async function adminStorageRoutes(app: FastifyInstance): Promise<void> {
  app.get('/storage/folders', async (request: FastifyRequest) => {
    requireAdminUser(request);
    return { folders: listCleanupFolders() };
  });

  app.get('/storage/unlinked', async (request: FastifyRequest) => {
    requireAdminUser(request);
    const { folder } = FolderQuery.parse(request.query);
    return listUnlinkedImages(folder as (typeof CLEANUP_FOLDERS)[number]['id']);
  });

  app.post('/storage/unlinked/delete', async (request: FastifyRequest) => {
    const admin = requireAdminUser(request);
    const { folder, keys } = DeleteUnlinkedIn.parse(request.body);
    const result = await deleteUnlinkedImages(folder as (typeof CLEANUP_FOLDERS)[number]['id'], keys);

    if (result.deleted.length > 0) {
      await prisma.adminAuditLog.create({
        data: {
          admin_id: admin.user_id,
          admin_name: admin.name,
          action: 'DELETE_UNLINKED_IMAGES',
          target_type: 'STORAGE',
          target_id: folder,
          details: `Deleted ${result.deleted.length} unlinked image(s) from ${folder}/: ${result.deleted.slice(0, 20).join(', ')}${result.deleted.length > 20 ? ', …' : ''}`,
          ip_address: request.ip || '',
        },
      });
    }

    return { ...result, message: `Deleted ${result.deleted.length} image(s)${result.skipped.length ? `, skipped ${result.skipped.length}` : ''}.` };
  });
}
