import { FastifyInstance, FastifyRequest } from 'fastify';
import { HostsService } from './hosts.service.js';
import { authGuard, requireUser } from '../../middleware/auth.js';

export async function hostsRoutes(app: FastifyInstance) {
  app.get('/profile', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return HostsService.getProfile(user.user_id);
  });

  app.post('/onboarding/draft', { preHandler: authGuard, bodyLimit: 50 * 1024 * 1024 }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return HostsService.saveDraft(request.body, user.user_id);
  });

  app.post('/onboarding/submit', { preHandler: authGuard, bodyLimit: 50 * 1024 * 1024 }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return HostsService.submitOnboarding(request.body, user.user_id);
  });

  app.get('/dashboard', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return HostsService.getDashboardAnalytics(user.user_id);
  });

  app.get('/bank-accounts', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return HostsService.getBankAccounts(user.user_id);
  });

  app.get('/bank-account/ifsc/:ifsc', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { ifsc } = request.params as { ifsc: string };
    const { BankService } = await import('./bank.service.js');
    return BankService.verifyIfsc(ifsc);
  });

  app.post('/bank-account/pre-verify', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { BankService } = await import('./bank.service.js');
    return BankService.preVerifyAccountDetails(request.body as any, user.user_id);
  });

  app.post('/bank-account/add', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return HostsService.addBankAccount(request.body, user.user_id);
  });

  app.put('/bank-account/:account_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    return HostsService.updateBankAccount(account_id, request.body, user.user_id);
  });

  app.post('/bank-account/:account_id/set-primary', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    return HostsService.setPrimaryBankAccount(account_id, user.user_id);
  });

  app.post('/bank-account/:account_id/verify', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    return HostsService.verifyPennyDrop(account_id, user.user_id);
  });

  app.post('/bank-account/:account_id/verify-penny-drop', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    return HostsService.verifyPennyDrop(account_id, user.user_id);
  });

  app.delete('/bank-account/:account_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    return HostsService.deleteBankAccount(account_id, user.user_id);
  });

  app.post('/pan/verify', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { pan_number } = request.body as { pan_number: string };
    const user = requireUser(request);
    return HostsService.verifyPan(pan_number, user.user_id);
  });

  // Host Events management under /host
  app.get('/events/my-events', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { EventsService } = await import('../events/events.service.js');
    return EventsService.getEventsByHost(user.user_id);
  });

  app.get('/events/:event_id/analytics', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { event_id } = request.params as { event_id: string };
    const { EventsService } = await import('../events/events.service.js');
    return EventsService.getEventAnalytics(event_id, user.user_id);
  });

  app.get('/events/:event_id/settlement', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { event_id } = request.params as { event_id: string };
    return HostsService.getSettlementDetails(event_id, user.user_id);
  });
}

