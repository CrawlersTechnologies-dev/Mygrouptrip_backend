import { AgencyProfileService } from './agency-profile.service.js';
import type { AgencyDraftInput } from './agency-profile.service.js';
import { AgencyDashboardService } from './agency-dashboard.service.js';
import { AgencyChatService } from './agency-chat.service.js';
import { AgencySettlementService } from './agency-settlement.service.js';
import { AgencyMediaService } from './agency-media.service.js';

export type { AgencyDraftInput } from './agency-profile.service.js';
export type { PassengerInfo, CreateAgencyTripOrderInput, AgencyCancellationCalculation } from './agency-booking.service.js';
export type { TripBreakdownItem, AgencySettlementSummary } from './agency-settlement.service.js';
export { uploadMediaIfDataUrl, AgencyProfileService } from './agency-profile.service.js';
export { AgencyDashboardService } from './agency-dashboard.service.js';
export { AgencyChatService } from './agency-chat.service.js';
export { AgencyBookingService } from './agency-booking.service.js';
export { AgencySettlementService } from './agency-settlement.service.js';
export { AgencyMediaService } from './agency-media.service.js';

/**
 * AgencyService acts as a unified Facade aggregating Profile, Dashboard, and Chat sub-services.
 * Guarantees zero breaking changes across existing routes, tests, and consumers.
 */
export class AgencyService {
  // ---------------------------------------------------------------------------
  // Profile & Onboarding
  // ---------------------------------------------------------------------------
  static async getMyAgencyProfile(userId: string) {
    return AgencyProfileService.getMyAgencyProfile(userId);
  }

  static async startAgencyOnboarding(userId: string) {
    return AgencyProfileService.startAgencyOnboarding(userId);
  }

  static async saveAgencyDraft(userId: string, data: AgencyDraftInput) {
    return AgencyProfileService.saveAgencyDraft(userId, data);
  }

  static async deleteAgencyDraft(userId: string) {
    return AgencyProfileService.deleteAgencyDraft(userId);
  }

  static async submitAgencyApplication(userId: string, data: AgencyDraftInput) {
    return AgencyProfileService.submitAgencyApplication(userId, data);
  }

  static async getPublicAgencyProfile(agencyIdOrSlug: string) {
    return AgencyProfileService.getPublicAgencyProfile(agencyIdOrSlug);
  }

  static async getPublicAgenciesList() {
    return AgencyProfileService.getPublicAgenciesList();
  }

  static async getAgencyKyc(userId: string) {
    return AgencyProfileService.getAgencyKyc(userId);
  }

  static async getAgencyDocumentUrl(userId: string, docIdentifier: string) {
    return AgencyProfileService.getAgencyDocumentUrl(userId, docIdentifier);
  }

  // ---------------------------------------------------------------------------
  // Trips & Dashboard Metrics
  // ---------------------------------------------------------------------------
  static async getAgencyTrips(userId: string) {
    return AgencyDashboardService.getAgencyTrips(userId);
  }

  static async getAgencyDashboard(userId: string) {
    return AgencyDashboardService.getAgencyDashboard(userId);
  }

  // ---------------------------------------------------------------------------
  // Chat & Customer Inquiries
  // ---------------------------------------------------------------------------
  static async listAgencyConversations(userId: string, requestedHostId?: string) {
    return AgencyChatService.listAgencyConversations(userId, requestedHostId);
  }

  static async getOrCreateConversation(
    userId: string,
    data: { host_profile_id?: string; agency_id?: string; trip_id?: string; initial_message?: string }
  ) {
    return AgencyChatService.getOrCreateConversation(userId, data);
  }

  static async sendConversationMessage(userId: string, conversationId: string, text: string, roleHint?: string, replyToId?: string) {
    return AgencyChatService.sendConversationMessage(userId, conversationId, text, roleHint, replyToId);
  }

  static async getConversationMessages(userId: string, conversationId: string) {
    return AgencyChatService.getConversationMessages(userId, conversationId);
  }

  static async deleteConversation(userId: string, conversationId: string) {
    return AgencyChatService.deleteConversation(userId, conversationId);
  }

  static async deleteConversationMessage(userId: string, conversationId: string, messageId: string) {
    return AgencyChatService.deleteConversationMessage(userId, conversationId, messageId);
  }

  static async editConversationMessage(userId: string, conversationId: string, messageId: string, text: string) {
    return AgencyChatService.editConversationMessage(userId, conversationId, messageId, text);
  }

  static async markConversationAsRead(userId: string, conversationId: string) {
    return AgencyChatService.markConversationAsRead(userId, conversationId);
  }

  // ---------------------------------------------------------------------------
  // Media Library & Albums/Folders
  // ---------------------------------------------------------------------------
  static async listAgencyMedia(
    userId: string,
    requestedHostId?: string,
    mediaType?: string,
    folderId?: string,
    searchQuery?: string
  ) {
    return AgencyMediaService.listAgencyMedia(userId, requestedHostId, mediaType, folderId, searchQuery);
  }

  static async uploadAgencyMedia(
    userId: string,
    requestedHostId: string | undefined,
    data: {
      image?: string;
      imageBase64?: string;
      filename?: string;
      caption?: string;
      media_type?: string;
      folder_id?: string;
    }
  ) {
    return AgencyMediaService.uploadAgencyMedia(userId, requestedHostId, data);
  }

  static async deleteAgencyMedia(userId: string, requestedHostId: string | undefined, mediaId: string) {
    return AgencyMediaService.deleteAgencyMedia(userId, requestedHostId, mediaId);
  }

  static async listMediaFolders(userId: string, requestedHostId?: string) {
    return AgencyMediaService.listFolders(userId, requestedHostId);
  }

  static async createMediaFolder(
    userId: string,
    requestedHostId: string | undefined,
    data: { name: string; color?: string; icon?: string }
  ) {
    return AgencyMediaService.createFolder(userId, requestedHostId, data);
  }

  static async deleteMediaFolder(userId: string, requestedHostId: string | undefined, folderId: string) {
    return AgencyMediaService.deleteFolder(userId, requestedHostId, folderId);
  }

  static async assignMediaToFolder(
    userId: string,
    requestedHostId: string | undefined,
    data: { media_id: string; folder_id: string; action?: 'add' | 'remove' }
  ) {
    return AgencyMediaService.assignMediaToFolder(userId, requestedHostId, data);
  }

  // ---------------------------------------------------------------------------
  // Financial Ledger & Settlements
  // ---------------------------------------------------------------------------
  static async getAgencySettlementSummary(hostUserId: string) {
    return AgencySettlementService.getAgencySettlementSummary(hostUserId);
  }

  static async getAgencyPayoutsList(hostUserId: string) {
    return AgencySettlementService.getAgencyPayoutsList(hostUserId);
  }

  static async getAgencyReviewsList(hostUserId: string) {
    return AgencySettlementService.getAgencyReviewsList(hostUserId);
  }
}

