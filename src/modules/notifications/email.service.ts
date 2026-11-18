import { sendEmail, isConfigured, missingConfigMessage } from '../../services/emailService.js';
import { buildBookingConfirmationHtml } from './email.templates.js';

export { sendEmail, isConfigured, missingConfigMessage, buildBookingConfirmationHtml };

export async function sendEmailDirect(to: string, subject: string, html: string): Promise<void> {
  if (!isConfigured()) return;
  await sendEmail(to, subject, html);
}

export async function sendBookingConfirmationEmail(params: {
  to: string;
  participantName: string;
  eventTitle: string;
  ticketName: string;
  ticketCount: number;
  totalPrice: number;
  qrCodeHash: string;
  venueName: string;
  startDate: string;
  startTime: string;
}): Promise<void> {
  if (!isConfigured()) return;
  const html = buildBookingConfirmationHtml(params);
  const subject = `Your Ticket Pass for ${params.eventTitle} is Confirmed! 🎟️`;
  await sendEmailDirect(params.to, subject, html).catch(() => {});
}

export class EmailService {
  static sendEmailDirect = sendEmailDirect;
  static sendBookingConfirmationEmail = sendBookingConfirmationEmail;
}
