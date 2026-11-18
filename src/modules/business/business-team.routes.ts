import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { authGuard, requireUser } from '../../middleware/auth.js';
import { rateLimit } from '../../utils/rateLimit.js';
import { BusinessTeamService, type BusinessRole } from './business-team.service.js';

export const businessTeamRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.addHook('preHandler', authGuard);

  /**
   * GET /api/business/memberships/my - List all business memberships of current user
   */
  app.get('/memberships/my', async (request) => {
    const user = requireUser(request);
    return BusinessTeamService.listMyMemberships(user.user_id);
  });

  /**
   * GET /api/business/:hostId/team - List all team members
   */
  app.get<{ Params: { hostId: string } }>(
    '/:hostId/team',
    async (request) => {
      const user = requireUser(request);
      return BusinessTeamService.listMembers(request.params.hostId, user.user_id);
    }
  );

  /**
   * POST /api/business/:hostId/team - Invite a new team member
   */
  app.post<{
    Params: { hostId: string };
    Body: { user_email: string; role: BusinessRole };
  }>(
    '/:hostId/team',
    async (request) => {
      const user = requireUser(request);
      return BusinessTeamService.addMember(request.params.hostId, user.user_id, request.body);
    }
  );

  /**
   * PATCH /api/business/:hostId/team/:memberUserId - Update member role/status
   */
  app.patch<{
    Params: { hostId: string; memberUserId: string };
    Body: { role?: BusinessRole; status?: 'ACTIVE' | 'INVITED' | 'SUSPENDED' };
  }>(
    '/:hostId/team/:memberUserId',
    async (request) => {
      const user = requireUser(request);
      return BusinessTeamService.updateMember(
        request.params.hostId,
        user.user_id,
        request.params.memberUserId,
        request.body
      );
    }
  );

  /**
   * DELETE /api/business/:hostId/team/:memberUserId - Remove team member
   */
  app.delete<{
    Params: { hostId: string; memberUserId: string };
  }>(
    '/:hostId/team/:memberUserId',
    async (request) => {
      const user = requireUser(request);
      return BusinessTeamService.removeMember(
        request.params.hostId,
        user.user_id,
        request.params.memberUserId
      );
    }
  );

  /**
   * GET /api/business/:hostId/kyc - Get Business KYC Details
   */
  app.get<{ Params: { hostId: string } }>(
    '/:hostId/kyc',
    async (request) => {
      const user = requireUser(request);
      return BusinessTeamService.getBusinessKyc(request.params.hostId, user.user_id);
    }
  );

  /**
   * PUT /api/business/:hostId/kyc - Update Business KYC Details
   */
  app.put<{
    Params: { hostId: string };
    Body: { pan_number?: string; gstin?: string; legal_business_name?: string };
  }>(
    '/:hostId/kyc',
    async (request) => {
      const user = requireUser(request);
      return BusinessTeamService.updateBusinessKyc(
        request.params.hostId,
        user.user_id,
        request.body
      );
    }
  );

  /**
   * GET /api/business/:hostId/bank-accounts - List Business Bank Accounts
   */
  app.get<{ Params: { hostId: string } }>(
    '/:hostId/bank-accounts',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_VIEW');
      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.getAccounts(request.params.hostId, user.user_id);
    }
  );

  // Deliberately POST: sensitive data is returned only on an explicit action,
  // never through list reads, prefetches or intermediary GET caches.
  app.post<{ Params: { hostId: string; accountId: string } }>(
    '/:hostId/bank-accounts/:accountId/reveal',
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store, private');
      const user = requireUser(request);
      await rateLimit('bank_reveal', 10, 60, request, user.user_id);
      const { BankService } = await import('../hosts/bank.service.js');
      const result = await BankService.revealAccountNumber(request.params.hostId, request.params.accountId, user.user_id);
      request.log.info({ actorId: user.user_id, hostId: request.params.hostId, accountId: request.params.accountId }, 'Bank account number revealed by authorized finance user');
      return result;
    }
  );

  /**
   * GET /api/business/:hostId/bank-accounts/ifsc/:ifsc - Real-time IFSC verification
   */
  app.get<{ Params: { hostId: string; ifsc: string } }>(
    '/:hostId/bank-accounts/ifsc/:ifsc',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');
      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.verifyIfsc(request.params.ifsc);
    }
  );

  /**
   * POST /api/business/:hostId/bank-accounts/pre-verify - Pre-verify bank account details before saving to DB
   */
  app.post<{ Params: { hostId: string }; Body: any }>(
    '/:hostId/bank-accounts/pre-verify',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');
      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.preVerifyAccountDetails(request.body, request.params.hostId, user.user_id);
    }
  );

  /**
   * POST /api/business/:hostId/bank-accounts - Add Business Bank Account
   */
  app.post<{ Params: { hostId: string }; Body: any }>(
    '/:hostId/bank-accounts',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');
      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.addAccount(request.body, request.params.hostId, user.user_id);
    }
  );

  /**
   * PATCH /api/business/:hostId/bank-accounts/:accountId - Update Business Bank Account
   */
  app.patch<{ Params: { hostId: string; accountId: string }; Body: any }>(
    '/:hostId/bank-accounts/:accountId',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');
      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.updateAccount(request.params.accountId, request.body, request.params.hostId, user.user_id);
    }
  );

  /**
   * POST & PATCH /api/business/:hostId/bank-accounts/:accountId/set-primary - Set Primary Business Bank Account
   */
  app.post<{ Params: { hostId: string; accountId: string } }>(
    '/:hostId/bank-accounts/:accountId/set-primary',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');
      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.setPrimary(request.params.accountId, request.params.hostId, user.user_id);
    }
  );

  app.patch<{ Params: { hostId: string; accountId: string } }>(
    '/:hostId/bank-accounts/:accountId/set-primary',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');
      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.setPrimary(request.params.accountId, request.params.hostId, user.user_id);
    }
  );

  /**
   * POST /api/business/:hostId/bank-accounts/:accountId/verify - Trigger Penny Drop / Verification
   */
  app.post<{ Params: { hostId: string; accountId: string } }>(
    '/:hostId/bank-accounts/:accountId/verify',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');
      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.verifyPennyDrop(request.params.accountId, request.params.hostId, user.user_id);
    }
  );

  /**
   * POST /api/business/:hostId/bank-accounts/:accountId/delete-otp - Request Security OTP to Remove Bank Account
   */
  app.post<{ Params: { hostId: string; accountId: string }; Body: { channel?: 'email' | 'phone' } }>(
    '/:hostId/bank-accounts/:accountId/delete-otp',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');
      await rateLimit('bank_otp_send', 5, 300, request, user.user_id);
      const { prisma } = await import('../../shared/database/prisma.client.js');
      const account = await prisma.hostBankAccount.findFirst({ where: { account_id: request.params.accountId, host_id: request.params.hostId, is_deleted: false }, select: { account_id: true } });
      if (!account) {
        const { httpError } = await import('../../utils/httpError.js');
        throw httpError(404, 'Bank account not found for this business. Please refresh your accounts.');
      }
      const { BankSecurityOtpService } = await import('../../services/bank-security-otp.service.js');
      return BankSecurityOtpService.requestDeleteOtp({
        userId: user.user_id,
        accountId: request.params.accountId,
        preferredChannel: request.body?.channel,
      });
    }
  );

  /**
   * DELETE /api/business/:hostId/bank-accounts/:accountId - Remove Business Bank Account (Requires OTP)
   */
  app.delete<{ Params: { hostId: string; accountId: string }; Body: { otp?: string }; Querystring: { otp?: string } }>(
    '/:hostId/bank-accounts/:accountId',
    async (request) => {
      const user = requireUser(request);
      await BusinessTeamService.assertPermission(request.params.hostId, user.user_id, 'FINANCE_MANAGE');

      const otp = (request.body as any)?.otp || (request.query as any)?.otp;
      if (!otp) {
        const { httpError } = await import('../../utils/httpError.js');
        throw httpError(400, 'Security OTP verification is required to remove this bank account.');
      }

      const { BankSecurityOtpService } = await import('../../services/bank-security-otp.service.js');
      await rateLimit('bank_otp_verify', 5, 300, request, user.user_id);
      await BankSecurityOtpService.verifyDeleteOtp(request.params.accountId, user.user_id, String(otp));

      const { BankService } = await import('../hosts/bank.service.js');
      return BankService.deleteAccount(request.params.accountId, request.params.hostId, user.user_id);
    }
  );
};

