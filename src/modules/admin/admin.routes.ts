import type { FastifyInstance } from 'fastify';
import { authGuard } from '../../middleware/auth.js';
import { adminDashboardRoutes } from './routes/admin-dashboard.routes.js';
import { adminUsersRoutes } from './routes/admin-users.routes.js';
import { adminKycRoutes } from './routes/admin-kyc.routes.js';
import { adminAgenciesRoutes } from './routes/admin-agencies.routes.js';
import { adminTripsRoutes } from './routes/admin-trips.routes.js';
import { adminFinanceRoutes } from './routes/admin-finance.routes.js';
import { adminStorageRoutes } from './routes/admin-storage.routes.js';
import { adminTeamRoutes } from './routes/admin-team.routes.js';
import { twoStageAdminRoutes } from '../agency/two-stage-payout.routes.js';

import { adminSectionGuard } from './admin.middleware.js';

export { requireAdminUser } from './admin.middleware.js';

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authGuard);
  app.addHook('preHandler', adminSectionGuard);

  await app.register(adminDashboardRoutes);
  await app.register(adminUsersRoutes);
  await app.register(adminKycRoutes);
  await app.register(adminAgenciesRoutes);
  await app.register(adminTripsRoutes);
  await app.register(adminFinanceRoutes);
  await app.register(twoStageAdminRoutes);
  await app.register(adminStorageRoutes);
  await app.register(adminTeamRoutes);
}
