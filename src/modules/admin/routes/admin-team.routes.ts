import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireSuperAdmin } from '../admin.middleware.js';
import { AdminRoleDefinitionIn, AdminTeamRoleIn } from '../admin.schema.js';
import {
  createRoleDefinition,
  deleteRoleDefinition,
  listAdminTeam,
  listRoleDefinitions,
  removeAdminAccess,
  searchAdminCandidates,
  setAdminRole,
  updateRoleDefinition,
} from '../admin-team.service.js';

export async function adminTeamRoutes(app: FastifyInstance): Promise<void> {
  app.get('/team', async (request: FastifyRequest) => {
    requireSuperAdmin(request);
    return { members: await listAdminTeam() };
  });

  app.get('/team/candidates', async (request: FastifyRequest) => {
    requireSuperAdmin(request);
    const { q = '' } = request.query as { q?: string };
    return { users: await searchAdminCandidates(String(q)) };
  });

  app.get('/team/roles', async (request: FastifyRequest) => {
    requireSuperAdmin(request);
    return { roles: await listRoleDefinitions() };
  });

  app.post('/team/roles', async (request: FastifyRequest) => {
    const actor = requireSuperAdmin(request);
    return { role: await createRoleDefinition(actor, AdminRoleDefinitionIn.parse(request.body), request.ip || '') };
  });

  app.put('/team/roles/:roleId', async (request: FastifyRequest) => {
    const actor = requireSuperAdmin(request);
    const { roleId } = request.params as { roleId: string };
    return { role: await updateRoleDefinition(actor, roleId, AdminRoleDefinitionIn.parse(request.body), request.ip || '') };
  });

  app.delete('/team/roles/:roleId', async (request: FastifyRequest) => {
    const actor = requireSuperAdmin(request);
    const { roleId } = request.params as { roleId: string };
    return deleteRoleDefinition(actor, roleId, request.ip || '');
  });

  app.put('/team/:userId', async (request: FastifyRequest) => {
    const actor = requireSuperAdmin(request);
    const { userId } = request.params as { userId: string };
    const { admin_role, role_id } = AdminTeamRoleIn.parse(request.body);
    return { member: await setAdminRole(actor, userId, { adminRole: admin_role, roleId: role_id }, request.ip || '') };
  });

  app.delete('/team/:userId', async (request: FastifyRequest) => {
    const actor = requireSuperAdmin(request);
    const { userId } = request.params as { userId: string };
    return removeAdminAccess(actor, userId, request.ip || '');
  });
}
