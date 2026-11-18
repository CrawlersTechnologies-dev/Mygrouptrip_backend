import { getLogoUrl } from '../../services/emailService.js';

export function buildBookingConfirmationHtml(params: {
  participantName: string;
  eventTitle: string;
  ticketName: string;
  ticketCount: number;
  totalPrice: number;
  qrCodeHash: string;
  venueName: string;
  startDate: string;
  startTime: string;
  orderReference?: string;
  bookingReference?: string;
  ticketCode?: string;
}): string {
  const logoUrl = getLogoUrl();
  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06);">
      <!-- Brand Accent Strip -->
      <div style="height: 4px; background: linear-gradient(90deg, #002FA7 0%, #2563EB 70%, #FF3B30 100%);"></div>

      <!-- Brand Logo Header -->
      <div style="background: #ffffff; padding: 20px 28px 18px; border-bottom: 1px solid #eef2f6;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            <td valign="middle" style="vertical-align: middle; width: 40px; line-height: 0;">
              <img src="${logoUrl}" width="40" height="40" alt="MyGroupTrip Logo" style="display: block; width: 40px; height: 40px; border-radius: 8px; border: 0; outline: none;" />
            </td>
            <td valign="middle" style="vertical-align: middle; line-height: 1;">
              <span style="font-size: 18px; font-weight: 900; color: #0F172A; letter-spacing: -0.02em; display: inline-block; vertical-align: middle; line-height: 1;">
                MyGroupTrip<span style="color: #FF3B30;">.</span>
              </span>
            </td>
            <td valign="middle" align="right" style="vertical-align: middle;">
              <span style="display: inline-block; background: #EFF6FF; color: #002FA7; border: 1px solid #DBEAFE; font-size: 11px; font-weight: 800; letter-spacing: 0.04em; text-transform: uppercase; padding: 4px 10px; border-radius: 20px;">
                🎟️ Ticket Pass
              </span>
            </td>
          </tr>
        </table>
      </div>

      <div style="padding: 28px 24px;">
        <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 800; color: #111827;">🎉 Ticket Confirmed - ${params.eventTitle}</h2>
        <p style="margin: 0 0 20px; font-size: 14px; color: #4b5563;">Hi <strong>${params.participantName}</strong>, your ticket booking has been confirmed! Here are your digital pass details:</p>

        <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 14px;">
          <tr><td style="padding: 8px 0; color: #6b7280;">Event:</td><td style="padding: 8px 0; font-weight: bold; color: #111827; text-align: right;">${params.eventTitle}</td></tr>
          <tr><td style="padding: 8px 0; color: #6b7280;">Pass Type:</td><td style="padding: 8px 0; font-weight: bold; color: #002FA7; text-align: right;">${params.ticketName} (x${params.ticketCount})</td></tr>
          <tr><td style="padding: 8px 0; color: #6b7280;">Date & Time:</td><td style="padding: 8px 0; font-weight: bold; color: #111827; text-align: right;">${params.startDate} at ${params.startTime}</td></tr>
          <tr><td style="padding: 8px 0; color: #6b7280;">Venue:</td><td style="padding: 8px 0; font-weight: bold; color: #111827; text-align: right;">${params.venueName}</td></tr>
          ${params.orderReference ? `<tr><td style="padding: 8px 0; color: #6b7280;">Order Reference:</td><td style="padding: 8px 0; font-family: monospace; font-weight: bold; color: #002FA7; text-align: right;">#${params.orderReference}</td></tr>` : ''}
          ${params.bookingReference ? `<tr><td style="padding: 8px 0; color: #6b7280;">Booking Reference:</td><td style="padding: 8px 0; font-family: monospace; font-weight: bold; color: #111827; text-align: right;">#${params.bookingReference}</td></tr>` : ''}
          ${params.ticketCode ? `<tr><td style="padding: 8px 0; color: #6b7280;">Ticket Code:</td><td style="padding: 8px 0; font-family: monospace; font-weight: bold; color: #111827; text-align: right;">#${params.ticketCode}</td></tr>` : ''}
          <tr><td style="padding: 8px 0; color: #6b7280;">Pass Code:</td><td style="padding: 8px 0; font-family: monospace; font-weight: bold; color: #111827; text-align: right;">${params.qrCodeHash}</td></tr>
          <tr><td style="padding: 8px 0; color: #6b7280;">Total Paid:</td><td style="padding: 8px 0; font-weight: bold; color: #059669; text-align: right;">₹${params.totalPrice}</td></tr>
        </table>
        <p style="color: #6b7280; font-size: 12px; text-align: center;">Show this pass code or QR code at check-in when arriving at the venue.</p>
      </div>

      <div style="background: #f9fafb; padding: 14px; text-align: center; font-size: 11px; color: #6b7280; border-top: 1px solid #e5e7eb;">
        © 2026 MyGroupTrip · Travel together. Arrive together.
      </div>
    </div>
  `;
}
