import { sendEmail, isConfigured, renderTemplate } from '../../services/emailService.js';
import { logger } from '../../utils/logger.js';

function getBaseFrontendUrl(): string {
  return process.env.FRONTEND_URL || 'https://www.mygrouptrip.in';
}

function getPartnerPortalUrl(): string {
  const configured = (process.env.PARTNER_URL || process.env.VITE_PARTNER_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return process.env.NODE_ENV === 'production'
    ? 'https://partner.mygrouptrip.in'
    : 'http://localhost:3001';
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatRejectionReason(rawReason?: string): string {
  const text = (rawReason || '').trim();
  if (!text) {
    return 'Please review the requested changes on your partner portal.';
  }
  return escapeHtml(text).replace(/\n/g, '<br />');
}

export class AgencyEmailService {
  /**
   * 1. Welcome / KYC Started
   * Trigger: Tour Operator registers / starts onboarding
   */
  static async sendOperatorWelcomeEmail(params: {
    to: string;
    operatorName?: string;
  }): Promise<void> {
    const name = params.operatorName || 'Partner';
    const portalUrl = getPartnerPortalUrl();
    const onboardingUrl = `${portalUrl}/onboarding`;

    const html = await renderTemplate('operator_welcome.html', {
      operator_name: name,
      onboarding_url: onboardingUrl,
    });

    await this.dispatchEmail(params.to, 'Welcome to MyGroupTrip — Complete Your Tour Operator Setup', html);
  }

  /**
   * 2. KYC Submitted — Under Review
   * Trigger: Operator submits complete KYC application
   */
  static async sendOperatorKycSubmittedEmail(params: {
    to: string;
    operatorName?: string;
  }): Promise<void> {
    const name = params.operatorName || 'Partner';
    const portalUrl = getPartnerPortalUrl();
    const kycUrl = `${portalUrl}/onboarding?step=4`;

    const html = await renderTemplate('operator_kyc_submitted.html', {
      operator_name: name,
      kyc_url: kycUrl,
    });

    await this.dispatchEmail(params.to, 'KYC Submitted — Under Review | MyGroupTrip', html);
  }

  /**
   * 3. KYC Approved — You're Ready
   * Trigger: Admin approves KYC
   */
  static async sendOperatorKycApprovedEmail(params: {
    to: string;
    operatorName?: string;
  }): Promise<void> {
    const name = params.operatorName || 'Partner';
    const portalUrl = getPartnerPortalUrl();
    const dashboardUrl = `${portalUrl}/manage/dashboard`;

    const html = await renderTemplate('operator_kyc_approved.html', {
      operator_name: name,
      dashboard_url: dashboardUrl,
    });

    await this.dispatchEmail(params.to, "🎉 Your Tour Operator KYC Has Been Approved! | MyGroupTrip", html);
  }

  /**
   * 4. KYC Revisions Requested (Changes Required)
   * Trigger: Admin requests document corrections or profile changes
   */
  static async sendOperatorKycChangesRequestedEmail(params: {
    to: string;
    operatorName?: string;
    reason?: string;
  }): Promise<void> {
    const name = params.operatorName || 'Partner';
    const portalUrl = getPartnerPortalUrl();
    const kycUrl = `${portalUrl}/onboarding?step=4`;
    const formattedReason = formatRejectionReason(params.reason);

    const html = await renderTemplate('operator_kyc_action_required.html', {
      operator_name: name,
      kyc_url: kycUrl,
      rejection_reason: formattedReason,
    });

    await this.dispatchEmail(
      params.to,
      'Action Required: Revisions Requested on Your Tour Operator Application | MyGroupTrip',
      html
    );
  }

  /**
   * 5. KYC Rejected (Application Not Approved)
   * Trigger: Admin rejects application with official feedback
   */
  static async sendOperatorKycRejectedEmail(params: {
    to: string;
    operatorName?: string;
    reason?: string;
  }): Promise<void> {
    const name = params.operatorName || 'Partner';
    const portalUrl = getPartnerPortalUrl();
    const portalUrlWithStatus = `${portalUrl}/onboarding?step=4`;
    const formattedReason = formatRejectionReason(params.reason);

    const html = await renderTemplate('operator_kyc_rejected.html', {
      operator_name: name,
      portal_url: portalUrlWithStatus,
      rejection_reason: formattedReason,
    });

    await this.dispatchEmail(
      params.to,
      'Tour Operator Application Status Update | MyGroupTrip',
      html
    );
  }

  /**
   * Backward-compatible alias for sendOperatorKycChangesRequestedEmail
   */
  static async sendOperatorKycActionRequiredEmail(params: {
    to: string;
    operatorName?: string;
    reason?: string;
  }): Promise<void> {
    return this.sendOperatorKycChangesRequestedEmail(params);
  }

  /**
   * Low-level safe email dispatcher (non-blocking, logs in dev)
   */
  private static async dispatchEmail(to: string, subject: string, html: string): Promise<void> {
    if (!isConfigured()) {
      logger.info({ to, subject }, '[DEV] Agency email skipped (Email service not configured with RESEND_API_KEY)');
      return;
    }

    try {
      await sendEmail(to, subject, html);
      logger.info({ to, subject }, '[AGENCY_EMAIL] Successfully dispatched email');
    } catch (err) {
      logger.error({ err, to, subject }, '[AGENCY_EMAIL] Non-fatal error dispatching email');
    }
  }
}
