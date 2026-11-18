import { describe, it, expect, vi } from 'vitest';
import { ItemIn, ItemUpdate, ToggleIn, TemplateIn } from '../src/modules/checklist/checklist.schema.js';
import {
  createItem,
  listItems,
  toggleCompletion,
  updateItem,
  deleteItem,
  applyTemplate,
  listTemplates,
} from '../src/modules/checklist/checklist.service.js';
import * as repo from '../src/modules/checklist/checklist.repository.js';
import { tripManager } from '../src/websocket/manager.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('Checklist Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[CHK-VAL-01] validates checklist item, update, toggle, and template schemas', () => {
    // Valid ItemIn
    const validItem = ItemIn.parse({
      title: 'Camping Tent 4-Person',
      category: 'Gear',
    });
    expect(validItem.title).toBe('Camping Tent 4-Person');
    expect(validItem.category).toBe('Gear');

    // Empty title rejected
    expect(() => ItemIn.parse({ title: '' })).toThrow();

    // Valid ToggleIn
    const validToggle = ToggleIn.parse({ done: true });
    expect(validToggle.done).toBe(true);

    // Valid TemplateIn
    const validTemplate = TemplateIn.parse({ template: 'camping' });
    expect(validTemplate.template).toBe('camping');
  });

  // --------------------------------------------------------------------------
  // 2. Checklist Creation, Templates & Retrieval
  // --------------------------------------------------------------------------
  it('[CHK-SRV-01] creates items, lists template packs, and applies template with leader guard', async () => {
    const mockItems: any[] = [];

    const createItemSpy = vi.spyOn(repo, 'createChecklistItem').mockImplementation(async (data: any) => {
      mockItems.push({ ...data, created_at: new Date('2026-08-27T10:00:00Z') });
      return mockItems[mockItems.length - 1];
    });

    const findItemsSpy = vi.spyOn(repo, 'findChecklistItems').mockImplementation(async () => mockItems);
    const findTripSpy = vi.spyOn(repo, 'findTripById').mockResolvedValue({ trip_id: 'trip_chk_1', leader_id: 'usr_leader' } as any);
    const broadcastSpy = vi.spyOn(tripManager, 'broadcast').mockResolvedValue(undefined as any);

    try {
      const leaderUser = { user_id: 'usr_leader', name: 'Leader', role: 'user', email: 'leader@example.com' } as any;
      const memberUser = { user_id: 'usr_member', name: 'Member', role: 'user', email: 'mem@example.com' } as any;

      // 1. Create single item
      const [resCreate, errCreate] = await createItem(
        'trip_chk_1',
        { title: 'Rain Poncho', category: 'Clothing' },
        leaderUser,
      );
      expect(errCreate).toBeNull();
      expect(resCreate?.title).toBe('Rain Poncho');
      expect(broadcastSpy).toHaveBeenCalledWith('trip_chk_1', expect.objectContaining({ type: 'checklist_created' }));

      // 2. List templates catalogue
      const templates = listTemplates();
      expect(templates.camping).toBeDefined();
      expect(templates.road_trip).toBeDefined();
      expect(templates.camping.length).toBeGreaterThan(0);

      // 3. Non-leader cannot apply template
      const [resMem, errMem] = await applyTemplate('trip_chk_1', 'camping', memberUser);
      expect(resMem).toBeNull();
      expect(errMem).toMatch(/only the leader can apply a template/i);

      // 4. Leader applies camping template
      const [resTpl, errTpl] = await applyTemplate('trip_chk_1', 'camping', leaderUser);
      expect(errTpl).toBeNull();
      expect(resTpl?.length).toBeGreaterThan(0);

      // 5. List items
      const items = await listItems('trip_chk_1');
      expect(items.length).toBeGreaterThan(1);
    } finally {
      createItemSpy.mockRestore();
      findItemsSpy.mockRestore();
      findTripSpy.mockRestore();
      broadcastSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. Item Completion Toggle, Edit & Deletion Authorization
  // --------------------------------------------------------------------------
  it('[CHK-SRV-02] toggles user completion status and enforces permissions on update/delete', async () => {
    let mockItem: any = {
      item_id: 'chk_item_1',
      trip_id: 'trip_chk_auth',
      title: 'Portable Stove',
      category: 'food',
      created_by: 'usr_creator',
      created_by_name: 'Creator',
      created_at: new Date('2026-08-27T10:00:00Z'),
      completions: [],
    };

    const findItemSpy = vi.spyOn(repo, 'findChecklistItemById').mockImplementation(async () => mockItem);
    const updateItemSpy = vi.spyOn(repo, 'updateChecklistItem').mockImplementation(async (_id: string, data: any) => {
      mockItem = { ...mockItem, ...data };
      return mockItem;
    });
    const deleteItemSpy = vi.spyOn(repo, 'deleteChecklistItem').mockResolvedValue({} as any);
    const findTripSpy = vi.spyOn(repo, 'findTripById').mockResolvedValue({ trip_id: 'trip_chk_auth', leader_id: 'usr_trip_leader' } as any);
    const broadcastSpy = vi.spyOn(tripManager, 'broadcast').mockResolvedValue(undefined as any);

    try {
      const creatorUser = { user_id: 'usr_creator', name: 'Creator', role: 'user' } as any;
      const leaderUser = { user_id: 'usr_trip_leader', name: 'Leader', role: 'user' } as any;
      const imposterUser = { user_id: 'usr_imposter', name: 'Imposter', role: 'user' } as any;

      // 1. Toggle completion on
      const [resDone, errDone] = await toggleCompletion('trip_chk_auth', 'chk_item_1', creatorUser, true);
      expect(errDone).toBeNull();
      expect(resDone?.completions).toContain('usr_creator');

      // 2. Toggle completion off
      const [resUndone, errUndone] = await toggleCompletion('trip_chk_auth', 'chk_item_1', creatorUser, false);
      expect(errUndone).toBeNull();
      expect(resUndone?.completions).not.toContain('usr_creator');

      // 3. Imposter cannot update item
      const [resFailUp, errFailUp] = await updateItem('trip_chk_auth', 'chk_item_1', { title: 'Hacked title' }, imposterUser);
      expect(resFailUp).toBeNull();
      expect(errFailUp).toMatch(/only the creator or leader can edit/i);

      // 4. Leader updates item
      const [resUpdate, errUpdate] = await updateItem('trip_chk_auth', 'chk_item_1', { title: 'Updated Stove 2-Burner' }, leaderUser);
      expect(errUpdate).toBeNull();
      expect(resUpdate?.title).toBe('Updated Stove 2-Burner');

      // 5. Creator deletes item
      const [resDel, errDel] = await deleteItem('trip_chk_auth', 'chk_item_1', creatorUser);
      expect(errDel).toBeNull();
      expect(resDel?.ok).toBe(true);
    } finally {
      findItemSpy.mockRestore();
      updateItemSpy.mockRestore();
      deleteItemSpy.mockRestore();
      findTripSpy.mockRestore();
      broadcastSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[CHK-RTE-01] enforces authentication guards across all checklist endpoints', async () => {
    const app = await buildApp();

    // 1. GET /api/trips/:trip_id/checklist without auth -> 401
    const resList = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_1/checklist',
    });
    expect(resList.statusCode).toBe(401);

    // 2. POST /api/trips/:trip_id/checklist without auth -> 401
    const resPost = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/checklist',
      payload: { title: 'Flashlight' },
    });
    expect(resPost.statusCode).toBe(401);

    // 3. POST /api/trips/:trip_id/checklist/apply-template without auth -> 401
    const resTpl = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/checklist/apply-template',
      payload: { template: 'camping' },
    });
    expect(resTpl.statusCode).toBe(401);
  });
});
