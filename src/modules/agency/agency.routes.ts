import { FastifyInstance, FastifyRequest } from 'fastify';
import { AgencyService } from './agency.service.js';
import { authGuard, optionalAuth, requireUser } from '../../middleware/auth.js';
import {
  AgencyDraftIn,
  AgencyBankAccountIn,
  CreateAgencyTripOrderIn,
  VerifyAgencyTripPaymentIn,
  AgencyConversationIn,
  SendConversationMessageIn,
  CancelAgencyBookingIn,
} from './agency.schema.js';

export async function agencyRoutes(app: FastifyInstance) {
  // Public pricing rules (GST toggle, rate, invoice mode for traveler checkout)
  app.get('/pricing-rules', { preHandler: optionalAuth }, async () => {
    const { PlatformSettingsService } = await import('../admin/platformSettings.service.js');
    return PlatformSettingsService.getGstSettings();
  });

  // Current user's agency profile & status
  app.get('/me', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return AgencyService.getMyAgencyProfile(user.user_id);
  });

  // Explicitly convert user to Tour Operator and start onboarding
  app.post('/start', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return AgencyService.startAgencyOnboarding(user.user_id);
  });

  // Check username and brand name availability (Step 1 UX)
  app.get('/check-availability', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const query = request.query as { username?: string; brandName?: string };
    const { AgencyAvailabilityService } = await import('./agency-availability.service.js');
    const { prisma } = await import('../../shared/database/prisma.client.js');

    const host = await prisma.hostProfile.findFirst({
      where: { user_id: user.user_id },
      select: { host_id: true },
    });

    const result: Record<string, any> = {};

    if (query.username !== undefined) {
      result.username = await AgencyAvailabilityService.checkUsername(query.username, host?.host_id);
    }
    if (query.brandName !== undefined) {
      result.brandName = await AgencyAvailabilityService.checkBrandName(query.brandName, host?.host_id);
    }

    // Direct root convenience when single field is queried
    if (query.username !== undefined && query.brandName === undefined) {
      return { ...result.username, ...result };
    }
    if (query.brandName !== undefined && query.username === undefined) {
      return { ...result.brandName, ...result };
    }

    return result;
  });

  // Save onboarding draft (Steps 1, 2, 3)
  app.put('/draft', { preHandler: authGuard, bodyLimit: 50 * 1024 * 1024 }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const data = AgencyDraftIn.parse(request.body);
    return AgencyService.saveAgencyDraft(user.user_id, data as any);
  });

  // Update live agency business profile & brand details
  app.put('/profile', { preHandler: authGuard, bodyLimit: 50 * 1024 * 1024 }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const data = AgencyDraftIn.parse(request.body);
    return AgencyService.saveAgencyDraft(user.user_id, data as any);
  });

  app.patch('/profile', { preHandler: authGuard, bodyLimit: 50 * 1024 * 1024 }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const data = AgencyDraftIn.parse(request.body);
    return AgencyService.saveAgencyDraft(user.user_id, data as any);
  });

  // Delete / Reset onboarding draft
  app.delete('/draft', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return AgencyService.deleteAgencyDraft(user.user_id);
  });

  // Submit onboarding application for admin review
  app.post('/submit', { preHandler: authGuard, bodyLimit: 50 * 1024 * 1024 }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const data = AgencyDraftIn.parse(request.body);
    return AgencyService.submitAgencyApplication(user.user_id, data as any);
  });

  // ---------------------------------------------------------------------------
  // Secure KYC & Document Endpoints (Storage IDOR & Pre-signing Protection)
  // ---------------------------------------------------------------------------

  // Get current agency KYC status and verified document URLs
  app.get('/kyc', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return AgencyService.getAgencyKyc(user.user_id);
  });

  // Securely resolve presigned URL for a specific agency document strictly from database
  app.get('/documents/:docType', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { docType } = request.params as { docType: string };
    return AgencyService.getAgencyDocumentUrl(user.user_id, docType);
  });

  // K9: upload one KYC document as soon as the partner picks it; the form then sends only the key.
  // One file per request keeps each request small on mobile data and nothing is lost on navigation.
  app.post('/documents/upload', { preHandler: authGuard, bodyLimit: 16 * 1024 * 1024 }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const body = (request.body || {}) as { doc_type?: string; data_url?: string };
    const prefixByType: Record<string, string> = { pan_card: 'pancard', gst_certificate: 'gstdoc', business_proof: 'businessdoc' };
    const prefix = prefixByType[String(body.doc_type || '')];
    const { httpError } = await import('../../utils/httpError.js');
    if (!prefix) throw httpError(400, 'doc_type must be pan_card, gst_certificate or business_proof');
    if (typeof body.data_url !== 'string' || !body.data_url.startsWith('data:')) {
      throw httpError(400, 'The file could not be read. Choose it again.');
    }
    const { prisma } = await import('../../shared/database/prisma.client.js');
    const { isOperableHostStatus, isLockedAgencyKycStatus } = await import('../../utils/roles.js');
    const { assertNotInReview } = await import('./kyc-rules.js');
    const host = await prisma.hostProfile.findFirst({ where: { user_id: user.user_id }, select: { host_id: true, status: true } });
    if (host) {
      if (isLockedAgencyKycStatus(host.status)) throw httpError(403, 'This partner account is locked. Contact an administrator.');
      assertNotInReview(host.status);
      if (isOperableHostStatus(host.status)) throw httpError(409, 'Verified documents cannot be replaced here. Contact MyGroupTrip support to request a KYC change.');
    }
    const { uploadMediaIfDataUrl } = await import('./agency-profile.service.js');
    const key = await uploadMediaIfDataUrl(prefix, user.user_id, body.data_url, host?.host_id);
    if (!key) throw httpError(502, 'Failed to upload document. Please try again.');
    let url: string | null = null;
    if (!key.startsWith('data:')) {
      const { getPrivateSignedUrl } = await import('../../utils/storage.js');
      url = await getPrivateSignedUrl(key, 900).catch(() => null);
    }
    return { ok: true, key, url };
  });

  // Presign private document upload or view with strict tenant ownership validation
  app.post('/documents/presign', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const body = (request.body || {}) as { key?: string; document_id?: string; doc_type?: string };

    if (body.document_id || body.doc_type) {
      const docId = body.document_id || body.doc_type!;
      return AgencyService.getAgencyDocumentUrl(user.user_id, docId);
    }

    if (body.key) {
      const { prisma } = await import('../../shared/database/prisma.client.js');
      const { verifyKeyOwnership, getPrivateSignedUrl } = await import('../../utils/storage.js');
      const host = await prisma.hostProfile.findFirst({
        where: { user_id: user.user_id },
        select: { host_id: true },
      });

      const allowedOwners = [user.user_id, host?.host_id];
      if (!verifyKeyOwnership(body.key, allowedOwners)) {
        const { httpError } = await import('../../utils/httpError.js');
        throw httpError(403, 'Unauthorized: Access to foreign document keys is forbidden.');
      }

      const url = await getPrivateSignedUrl(body.key, 900);
      return { ok: true, key: body.key, url, expires_in: 900 };
    }

    const { httpError } = await import('../../utils/httpError.js');
    throw httpError(400, 'Either key, document_id, or doc_type is required');
  });

  // ---------------------------------------------------------------------------
  // Agency Bank Account Lifecycle Endpoints
  // ---------------------------------------------------------------------------

  const resolveAgencyHost = async (userId: string, action: import('../business/business-team.service.js').BusinessAction) => {
    const { BusinessTeamService } = await import('../business/business-team.service.js');
    const { prisma } = await import('../../shared/database/prisma.client.js');
    const profile = await prisma.hostProfile.findFirst({
      where: {
        OR: [
          { user_id: userId },
          { members: { some: { user_id: userId, status: 'ACTIVE' } } },
        ],
      },
      select: { host_id: true },
    });
    if (profile) {
      await BusinessTeamService.assertPermission(profile.host_id, userId, action);
      return profile.host_id;
    }
    return userId;
  };

  // List all bank accounts for the agency
  app.get('/bank-accounts', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const hostId = await resolveAgencyHost(user.user_id, 'FINANCE_VIEW');
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.getAccounts(hostId, user.user_id);
  });

  // Verify IFSC code in real-time
  app.get('/bank-account/ifsc/:ifsc', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { ifsc } = request.params as { ifsc: string };
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.verifyIfsc(ifsc);
  });

  // Pre-verify bank account details before saving to DB
  app.post('/bank-account/pre-verify', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const hostId = await resolveAgencyHost(user.user_id, 'FINANCE_MANAGE');
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.preVerifyAccountDetails(request.body, hostId, user.user_id);
  });

  // Add a new agency bank account
  app.post('/bank-account/add', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const hostId = await resolveAgencyHost(user.user_id, 'FINANCE_MANAGE');
    const data = AgencyBankAccountIn.parse(request.body);
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.addAccount(data, hostId, user.user_id);
  });

  // Update existing agency bank account
  app.put('/bank-account/:account_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    const hostId = await resolveAgencyHost(user.user_id, 'FINANCE_MANAGE');
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.updateAccount(account_id, request.body, hostId, user.user_id);
  });

  // Verify agency bank account via Penny Drop (Razorpay Fund Account Validation)
  app.post('/bank-account/:account_id/verify', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    const hostId = await resolveAgencyHost(user.user_id, 'FINANCE_MANAGE');
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.verifyPennyDrop(account_id, hostId, user.user_id);
  });

  app.post('/bank-account/:account_id/verify-penny-drop', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    const hostId = await resolveAgencyHost(user.user_id, 'FINANCE_MANAGE');
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.verifyPennyDrop(account_id, hostId, user.user_id);
  });

  // Set agency primary payout bank account
  app.post('/bank-account/:account_id/set-primary', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    const hostId = await resolveAgencyHost(user.user_id, 'FINANCE_MANAGE');
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.setPrimary(account_id, hostId, user.user_id);
  });

  // Delete / Archive agency bank account (Soft Delete)
  app.delete('/bank-account/:account_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { account_id } = request.params as { account_id: string };
    const user = requireUser(request);
    const hostId = await resolveAgencyHost(user.user_id, 'FINANCE_MANAGE');
    const { BankService } = await import('../hosts/bank.service.js');
    return BankService.deleteAccount(account_id, hostId, user.user_id);
  });

  // Save / Update Agency Primary Bank Account (Legacy Form Alias)
  app.post('/bank-account', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    await resolveAgencyHost(user.user_id, 'FINANCE_MANAGE');
    const data = AgencyBankAccountIn.parse(request.body);
    const { AgencyProfileService } = await import('./agency-profile.service.js');
    return AgencyProfileService.updateAgencyBankAccount(user.user_id, data);
  });

  // ---------------------------------------------------------------------------
  // Agency Team Management Endpoints
  // ---------------------------------------------------------------------------

  // List all agency team members
  app.get('/team', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { BusinessTeamService } = await import('../business/business-team.service.js');
    const business = await BusinessTeamService.resolveUserBusiness(user.user_id);
    return BusinessTeamService.listMembers(business.host_id, user.user_id);
  });

  // Invite a new member to agency team
  app.post('/team', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { BusinessTeamService } = await import('../business/business-team.service.js');
    const business = await BusinessTeamService.resolveUserBusiness(user.user_id);
    return BusinessTeamService.addMember(business.host_id, user.user_id, request.body as any);
  });

  // Update member role or status
  app.patch('/team/:memberUserId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { memberUserId } = request.params as { memberUserId: string };
    const { BusinessTeamService } = await import('../business/business-team.service.js');
    const business = await BusinessTeamService.resolveUserBusiness(user.user_id);
    return BusinessTeamService.updateMember(business.host_id, user.user_id, memberUserId, request.body as any);
  });

  // Remove a member from agency team
  app.delete('/team/:memberUserId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { memberUserId } = request.params as { memberUserId: string };
    const { BusinessTeamService } = await import('../business/business-team.service.js');
    const business = await BusinessTeamService.resolveUserBusiness(user.user_id);
    return BusinessTeamService.removeMember(business.host_id, user.user_id, memberUserId);
  });

  // Public Agency Storefront Profile & Trips
  app.get('/public/:agency_id', { preHandler: optionalAuth }, async (request: FastifyRequest) => {
    const { agency_id } = request.params as { agency_id: string };
    return AgencyService.getPublicAgencyProfile(agency_id);
  });

  // Public Tour Operators & Verified Agencies Explore Directory
  app.get('/explore', { preHandler: optionalAuth }, async () => {
    return AgencyService.getPublicAgenciesList();
  });

  app.get('/operators', { preHandler: optionalAuth }, async () => {
    return AgencyService.getPublicAgenciesList();
  });

  // Agency Organizer Dashboard metrics
  app.get('/dashboard', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return AgencyService.getAgencyDashboard(user.user_id);
  });

  // Fast, dedicated Agency Trips query
  app.get('/trips', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return AgencyService.getAgencyTrips(user.user_id);
  });

  // ---------------------------------------------------------------------------
  // Canonical Agency Customer Chat & Inquiries Endpoints
  // ---------------------------------------------------------------------------

  // List all conversations for the user (as Host or Customer)
  app.get('/conversations', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const query = request.query as { host_profile_id?: string; agency_id?: string };
    const hostId = query.host_profile_id || query.agency_id;
    return AgencyService.listAgencyConversations(user.user_id, hostId);
  });

  // Get or create canonical conversation (Customer + Agency + Trip)
  app.post('/conversations', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const data = AgencyConversationIn.parse(request.body);
    return AgencyService.getOrCreateConversation(user.user_id, data);
  });

  // Get all messages for a specific conversation (REST initial load / pagination / recovery)
  app.get('/conversations/:conversationId/messages', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { conversationId } = request.params as { conversationId: string };
    return AgencyService.getConversationMessages(user.user_id, conversationId);
  });

  // Send a message in a conversation
  app.post('/conversations/:conversationId/messages', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { conversationId } = request.params as { conversationId: string };
    const data = SendConversationMessageIn.parse(request.body);
    const msgText = (data.message || data.text || '').trim();
    return AgencyService.sendConversationMessage(user.user_id, conversationId, msgText, data.sender_role || data.role, data.reply_to_id);
  });

  // Delete an entire conversation
  app.delete('/conversations/:conversationId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { conversationId } = request.params as { conversationId: string };
    return AgencyService.deleteConversation(user.user_id, conversationId);
  });

  // Delete a specific message in a conversation
  app.delete('/conversations/:conversationId/messages/:messageId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { conversationId, messageId } = request.params as { conversationId: string; messageId: string };
    return AgencyService.deleteConversationMessage(user.user_id, conversationId, messageId);
  });

  // Edit a specific message in a conversation
  app.patch('/conversations/:conversationId/messages/:messageId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { conversationId, messageId } = request.params as { conversationId: string; messageId: string };
    const body = (request.body as { message?: string; text?: string }) || {};
    const msgText = (body.message || body.text || '').trim();
    return AgencyService.editConversationMessage(user.user_id, conversationId, messageId, msgText);
  });

  app.put('/conversations/:conversationId/messages/:messageId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { conversationId, messageId } = request.params as { conversationId: string; messageId: string };
    const body = (request.body as { message?: string; text?: string }) || {};
    const msgText = (body.message || body.text || '').trim();
    return AgencyService.editConversationMessage(user.user_id, conversationId, messageId, msgText);
  });

  // Mark all messages in a conversation as read
  app.patch('/conversations/:conversationId/read', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { conversationId } = request.params as { conversationId: string };
    return AgencyService.markConversationAsRead(user.user_id, conversationId);
  });


  // ---------------------------------------------------------------------------
  // Agency Media Library & Albums/Folders (Upload once -> Reuse across Tours)
  // ---------------------------------------------------------------------------

  // List all media assets for the agency (with search, mediaType, and folder filtering)
  app.get('/media', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { host_profile_id, hostId, media_type, folder_id, search } = request.query as {
      host_profile_id?: string;
      hostId?: string;
      media_type?: string;
      folder_id?: string;
      search?: string;
    };
    return AgencyService.listAgencyMedia(
      user.user_id,
      host_profile_id || hostId,
      media_type,
      folder_id,
      search
    );
  });

  // List all media folders
  app.get('/media/folders', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { host_profile_id, hostId } = request.query as { host_profile_id?: string; hostId?: string };
    return AgencyService.listMediaFolders(user.user_id, host_profile_id || hostId);
  });

  // Create a new folder
  app.post('/media/folders', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const body = request.body as {
      host_profile_id?: string;
      hostId?: string;
      name: string;
      color?: string;
      icon?: string;
    };
    return AgencyService.createMediaFolder(
      user.user_id,
      body.host_profile_id || body.hostId,
      body
    );
  });

  // Delete a folder container (photos remain safe in gallery)
  app.delete('/media/folders/:folderId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { folderId } = request.params as { folderId: string };
    const { host_profile_id, hostId } = request.query as { host_profile_id?: string; hostId?: string };
    return AgencyService.deleteMediaFolder(user.user_id, host_profile_id || hostId, folderId);
  });

  // Assign or unassign a media item to/from a folder
  app.post('/media/assign-folder', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const body = request.body as {
      host_profile_id?: string;
      hostId?: string;
      media_id: string;
      folder_id: string;
      action?: 'add' | 'remove';
    };
    return AgencyService.assignMediaToFolder(
      user.user_id,
      body.host_profile_id || body.hostId,
      body
    );
  });

  // Upload an image to the agency media library
  app.post('/media', { preHandler: authGuard, bodyLimit: 50 * 1024 * 1024 }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const body = request.body as {
      host_profile_id?: string;
      hostId?: string;
      image?: string;
      imageBase64?: string;
      filename?: string;
      caption?: string;
      media_type?: string;
      folder_id?: string;
    };
    return AgencyService.uploadAgencyMedia(
      user.user_id,
      body.host_profile_id || body.hostId,
      body
    );
  });

  // Delete a media asset from the agency media library (safeguarded against active tour references)
  app.delete('/media/:mediaId', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { mediaId } = request.params as { mediaId: string };
    const { host_profile_id, hostId } = request.query as { host_profile_id?: string; hostId?: string };
    return AgencyService.deleteAgencyMedia(user.user_id, host_profile_id || hostId, mediaId);
  });

  // ---------------------------------------------------------------------------
  // Agency Trip Booking, Payment & Settlement Lifecycle Endpoints
  // ---------------------------------------------------------------------------

  // 1. Create Temporary Seat Hold & Razorpay Order (Online Checkout)
  app.post('/trips/:tripId/create-order', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { tripId } = request.params as { tripId: string };
    const data = CreateAgencyTripOrderIn.parse(request.body);
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.createAgencyTripOrder(tripId, user.user_id, data);
  });

  // 1B. Create Manual / Offline / External Booking (Operator Workspace Action)
  app.post('/trips/:tripId/manual-booking', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { tripId } = request.params as { tripId: string };
    const { CreateManualAgencyBookingIn } = await import('./agency.schema.js');
    const data = CreateManualAgencyBookingIn.parse(request.body);
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.createManualAgencyBooking(tripId, user.user_id, data);
  });

  // 1C. Search / Lookup Traveler for Instant Auto-Fill
  app.get('/travelers/lookup', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { query } = request.query as { query?: string };
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.lookupTraveler(query || '', user.user_id);
  });

  // 2. Verify Payment & Confirm Booking (Idempotent)
  app.post('/trips/:tripId/verify-payment', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { tripId } = request.params as { tripId: string };
    const data = VerifyAgencyTripPaymentIn.parse(request.body);
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.verifyAgencyTripPayment({
      trip_id: tripId,
      order_id: data.order_id,
      razorpay_order_id: data.razorpay_order_id,
      razorpay_payment_id: data.razorpay_payment_id,
      razorpay_signature: data.razorpay_signature,
      payment_id: data.payment_id,
      signature: data.signature,
      provider: data.provider,
      passenger_details: data.passenger_details,
      user_id: user.user_id,
    });
  });

  // 3. Traveler's Agency Bookings
  app.get('/bookings/my', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.getTravelerAgencyBookings(user.user_id);
  });

  // 4. Calculate Refund Preview Before Cancellation
  app.get('/bookings/:orderId/refund-preview', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { orderId } = request.params as { orderId: string };
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.calculateCancellationRefund(orderId, user.user_id);
  });

  // 5. Cancel Booking & Process Automatic Refund
  app.post('/bookings/:orderId/cancel', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { orderId } = request.params as { orderId: string };
    const data = CancelAgencyBookingIn.parse(request.body);
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.cancelAgencyTripBooking(orderId, user.user_id, data.reason);
  });

  // 6. Agency Settlement Ledger & Payout Summary
  app.get('/settlements/summary', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.getAgencySettlementSummary(user.user_id);
  });

  // 7. Get Current Passenger Manifest
  app.get('/manifest/current', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { trip_id } = request.query as { trip_id?: string };
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.getPassengerManifest(user.user_id, trip_id);
  });

  // 8. Toggle Ticket Check-In
  app.patch('/tickets/:ticketId/check-in', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { ticketId } = request.params as { ticketId: string };
    const { checked_in } = (request.body as { checked_in?: boolean }) || {};
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.toggleTicketCheckIn(user.user_id, ticketId, checked_in !== false);
  });

  // 9. List Scheduled Departures
  app.get('/departures', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { trip_id } = request.query as { trip_id?: string };
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.getAgencyDepartures(user.user_id, trip_id);
  });

  // 9B. List Departures for Specific Trip
  app.get('/trips/:tripId/departures', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { tripId } = request.params as { tripId: string };
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.getAgencyDepartures(user.user_id, tripId);
  });

  // 10. Schedule New Trip Departure
  app.post('/trips/:tripId/departures', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    const { tripId } = request.params as { tripId: string };
    const { AgencyBookingService } = await import('./agency-booking.service.js');
    return AgencyBookingService.createTripDeparture(user.user_id, tripId, request.body);
  });

  // 11. Agency Payouts Ledger Records
  app.get('/payouts', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return AgencyService.getAgencyPayoutsList(user.user_id);
  });

  // 12. Verified Traveler & Attendee Reviews
  app.get('/reviews', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const user = requireUser(request);
    return AgencyService.getAgencyReviewsList(user.user_id);
  });
}



