import { Resend } from 'resend';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { httpError } from '../utils/httpError.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Templates are shipped alongside src/services at compile time.
const TEMPLATES_DIR = path.resolve(__dirname, '..', 'templates', 'emails');

let _client: Resend | null = null;

function client(): Resend {
  if (!_client) {
    if (!env.RESEND_API_KEY) throw new Error(missingConfigMessage());
    _client = new Resend(env.RESEND_API_KEY);
  }
  return _client;
}

export function isConfigured(): boolean {
  return Boolean(env.RESEND_API_KEY);
}

export function missingConfigMessage(): string {
  return 'Email is not configured. Missing: RESEND_API_KEY.';
}

export function getLogoUrl(): string {
  return (
    env.APP_LOGO_URL ||
    'https://pub-ac91bcc873dd438fbb5b0a436c900b04.r2.dev/brand_logos/app_logo.png'
  );
}

function substitute(template: string, vars: Record<string, string>): string {
  // string.Template ($var) semantics from the original Python code —
  // safe against literal `{ }` in inline CSS.
  return template.replace(/\$(\w+)/g, (_m, k: string) => vars[k] ?? `$${k}`);
}

export async function renderTemplate(name: string, vars: Record<string, string>): Promise<string> {
  const filePath = path.join(TEMPLATES_DIR, name);
  const raw = await readFile(filePath, 'utf-8');
  const fullVars = {
    logo_url: getLogoUrl(),
    ...vars,
  };
  return substitute(raw, fullVars);
}

export async function sendEmail(to: string, subject: string, html: string): Promise<void> {
  if (!isConfigured()) throw new Error(missingConfigMessage());
  const from = env.RESEND_FROM_EMAIL || 'MyGroupTrip <no-reply@mygrouptrip.in>';
  try {
    const resp = await client().emails.send({ from, to: [to], subject, html });
    logger.info({ resp }, 'Email sent successfully');
  } catch (err) {
    logger.error({ err }, 'Failed to send email');
    throw err;
  }
}

interface EmailFeature {
  emoji: string;
  title: string;
  desc: string;
  bg: string;
  border: string;
}

const FEATURES: EmailFeature[] = [
  {
    emoji: '🧭',
    title: 'Plan & Create Trips',
    desc: 'Build multi-stop road trips, custom itineraries, and waypoints.',
    bg: '#EEF2FF',
    border: '#E0E7FF',
  },
  {
    emoji: '🎟️',
    title: 'Events & Community Passes',
    desc: 'Discover and book verified weekend getaways, treks, and group trips.',
    bg: '#FEF3C7',
    border: '#FDE68A',
  },
  {
    emoji: '📍',
    title: 'Live Real-Time Map & Convoy',
    desc: 'See everyone’s live GPS location, speed, and stops on a shared map.',
    bg: '#F0FDF4',
    border: '#DCFCE7',
  },
  {
    emoji: '👥',
    title: 'Crew Invites & Group Chat',
    desc: 'Instant invite links, real-time group chat, and shared announcements.',
    bg: '#EFF6FF',
    border: '#DBEAFE',
  },
  {
    emoji: '💰',
    title: 'Split Expenses & Settle Up',
    desc: 'Automatic group cost-splitting so you can settle up with zero math.',
    bg: '#FDF2F8',
    border: '#FCE7F3',
  },
  {
    emoji: '📸',
    title: 'Shared Trip Memories & Gallery',
    desc: 'A collaborative photo album storing every moment in full resolution.',
    bg: '#FAF5FF',
    border: '#F3E8FF',
  },
];

function featureRows(features: EmailFeature[]): string {
  return features
    .map(
      (item) => `
      <tr>
        <td style="padding:5px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                 style="background:#F8FAFC;border:1px solid ${item.border};border-radius:12px;width:100%;">
            <tr>
              <td width="52" valign="middle" align="center" style="width:52px;padding:12px 0 12px 14px;vertical-align:middle;">
                <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                  <tr>
                    <td align="center" valign="middle" style="width:40px;height:40px;line-height:40px;background:${item.bg};border-radius:10px;font-size:20px;text-align:center;">
                      ${item.emoji}
                    </td>
                  </tr>
                </table>
              </td>
              <td valign="middle" style="padding:12px 16px 12px 10px;vertical-align:middle;">
                <div style="font-size:14px;font-weight:700;color:#0F172A;letter-spacing:-0.01em;margin-bottom:3px;line-height:1.3;">
                  ${item.title}
                </div>
                <div style="font-size:12px;line-height:1.45;color:#64748B;">
                  ${item.desc}
                </div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    `
    )
    .join('');
}

export async function sendWelcomeEmail(email: string, name: string): Promise<void> {
  const firstName = (name || 'there').trim().split(' ')[0];
  const html = await renderTemplate('welcome_email.html', {
    first_name: firstName,
    site_url: env.FRONTEND_URL || 'https://www.mygrouptrip.in',
    feature_grid: featureRows(FEATURES),
  });
  await sendEmail(email, 'Welcome to MyGroupTrip 🎉', html);
}

export async function sendOtpEmail(email: string, otp: string): Promise<void> {
  const otpDigits = `
    <td align="center"
        style="
          font-family:'Courier New',monospace;
          font-size:32px;
          font-weight:800;
          letter-spacing:8px;
          color:#002FA7;
          background:#F4F6FF;
          border:1px solid #DCE3FF;
          border-radius:12px;
          padding:16px 28px;
        ">
        ${otp}
    </td>
  `;
  const html = await renderTemplate('otp_email.html', { email, otp_digits: otpDigits });
  await sendEmail(email, 'Verify your email address for MyGroupTrip', html);
}

export async function sendSecurityOtpEmail(email: string, otp: string, purpose: string): Promise<void> {
  const otpDigits = `
    <td align="center"
        style="
          font-family:'Courier New',monospace;
          font-size:32px;
          font-weight:800;
          letter-spacing:8px;
          color:#E11D48;
          background:#FFF1F2;
          border:1px solid #FECDD3;
          border-radius:12px;
          padding:16px 28px;
        ">
        ${otp}
    </td>
  `;
  if (!isConfigured()) {
    if (env.NODE_ENV === 'test') return;
    throw httpError(503, 'Security email delivery is not configured. Please use mobile SMS or contact support.');
  }
  try {
    const html = await renderTemplate('security_otp_email.html', { email, purpose, otp_digits: otpDigits });
    const response = await client().emails.send({ from: env.RESEND_FROM_EMAIL || 'MyGroupTrip <no-reply@mygrouptrip.in>', to: [email], subject: `Security Verification Code: ${purpose}`, html });
    if (response.error) throw new Error('Email provider rejected the security email');
  } catch {
    throw httpError(502, 'Could not send the security email. Please try again or use mobile SMS.');
  }
}

export async function sendEventBookingConfirmationEmail(params: {
  email: string;
  name: string;
  eventTitle: string;
  ticketName: string;
  ticketCount: number;
  totalPrice: number;
  bookingId?: string;
  bookingReference?: string;
  orderReference?: string;
  qrCodeHash: string;
  startDate: string;
  startTime: string;
  venueName: string;
  city: string;
}): Promise<void> {
  const isFree = params.totalPrice === 0;
  const isVip = params.ticketName.toLowerCase().includes('vip');
  const displayOrderRef = params.orderReference || '';
  const displayBookingRef = params.bookingReference || (params.bookingId ? params.bookingId.toUpperCase() : '');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06);">
      <!-- Brand Accent Strip -->
      <div style="height: 4px; background: ${isVip ? 'linear-gradient(90deg, #d97706, #f59e0b)' : 'linear-gradient(90deg, #002FA7, #2563EB)'};"></div>

      <!-- Brand Logo Header -->
      <div style="background: #ffffff; padding: 20px 28px 18px; border-bottom: 1px solid #eef2f6;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            <td valign="middle" style="vertical-align: middle; width: 40px; line-height: 0;">
              <img src="${getLogoUrl()}" width="40" height="40" alt="MyGroupTrip Logo" style="display: block; width: 40px; height: 40px; border-radius: 8px; border: 0; outline: none;" />
            </td>
            <td valign="middle" style="vertical-align: middle; line-height: 1;">
              <span style="font-size: 18px; font-weight: 900; color: #0F172A; letter-spacing: -0.02em; display: inline-block; vertical-align: middle; line-height: 1;">
                MyGroupTrip<span style="color: #FF3B30;">.</span>
              </span>
            </td>
            <td valign="middle" align="right" style="vertical-align: middle;">
              <span style="display: inline-block; background: ${isVip ? '#FEF3C7' : '#EFF6FF'}; color: ${isVip ? '#B45309' : '#002FA7'}; border: 1px solid ${isVip ? '#FDE68A' : '#DBEAFE'}; font-size: 11px; font-weight: 800; letter-spacing: 0.04em; text-transform: uppercase; padding: 4px 10px; border-radius: 20px;">
                ${isVip ? '👑 VIP PASS' : '🎟️ EVENT PASS'}
              </span>
            </td>
          </tr>
        </table>
      </div>

      <div style="padding: 28px 24px;">
        <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 800; color: #111827;">${params.eventTitle}</h2>
        <p style="margin: 0 0 20px; font-size: 14px; color: #4b5563;">Your digital ticket pass has been confirmed. See your booking details below:</p>

        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;">
          <tr>
            <td style="padding: 8px 0; color: #6b7280;">Attendee:</td>
            <td style="padding: 8px 0; font-weight: bold; color: #111827; text-align: right;">${params.name}</td>
          </tr>
          <tr>
            <td style="padding: 8px 0; color: #6b7280;">Pass Type:</td>
            <td style="padding: 8px 0; font-weight: bold; color: ${isVip ? '#d97706' : '#002FA7'}; text-align: right;">
              ${params.ticketName} (${params.ticketCount} ${params.ticketCount > 1 ? 'Seats' : 'Seat'})
            </td>
          </tr>
          <tr>
            <td style="padding: 8px 0; color: #6b7280;">Date & Time:</td>
            <td style="padding: 8px 0; font-weight: bold; color: #111827; text-align: right;">${params.startDate} at ${params.startTime}</td>
          </tr>
          <tr>
            <td style="padding: 8px 0; color: #6b7280;">Venue:</td>
            <td style="padding: 8px 0; font-weight: bold; color: #111827; text-align: right;">${params.venueName}, ${params.city}</td>
          </tr>
          <tr>
            <td style="padding: 8px 0; color: #6b7280;">Amount Paid:</td>
            <td style="padding: 8px 0; font-weight: bold; color: #059669; text-align: right;">${isFree ? 'FREE' : `₹${params.totalPrice}`}</td>
          </tr>
          ${displayOrderRef ? `
          <tr>
            <td style="padding: 8px 0; color: #6b7280;">Order Reference:</td>
            <td style="padding: 8px 0; font-family: monospace; font-weight: bold; color: #002FA7; text-align: right;">#${displayOrderRef}</td>
          </tr>` : ''}
          ${displayBookingRef ? `
          <tr>
            <td style="padding: 8px 0; color: #6b7280;">Booking Reference:</td>
            <td style="padding: 8px 0; font-family: monospace; font-weight: bold; color: #111827; text-align: right;">#${displayBookingRef}</td>
          </tr>` : ''}
        </table>

        <!-- QR Code Image -->
        <div style="text-align: center; margin: 24px 0; padding: 18px; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 12px;">
          <img src="https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(params.qrCodeHash)}" alt="QR Code Ticket" style="width: 160px; height: 160px; display: block; margin: 0 auto 8px;" />
          <p style="margin: 0; font-size: 11px; font-family: monospace; font-weight: 700; color: #6b7280;">SHOW THIS QR CODE AT VENUE ENTRANCE</p>
        </div>

        <p style="font-size: 12px; color: #6b7280; text-align: center; margin-top: 16px;">
          Need help? Reach out to our support team at <a href="mailto:support@mygrouptrip.in" style="color: #002FA7;">support@mygrouptrip.in</a>.
        </p>
      </div>

      <div style="background: #f9fafb; padding: 14px; text-align: center; font-size: 11px; color: #6b7280; border-top: 1px solid #e5e7eb;">
        © 2026 MyGroupTrip · Travel together. Arrive together.
      </div>
    </div>
  `;

  if (isConfigured()) {
    try {
      await sendEmail(params.email, `Your MyGroupTrip Event Ticket is Confirmed 🎟️`, html);
    } catch {
      // Non-blocking fallback if email fails
    }
  }
}

export async function sendEventBookingFailedEmail(params: {
  email: string;
  name: string;
  eventTitle: string;
  ticketName: string;
  reason?: string;
}): Promise<void> {
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06);">
      <!-- Brand Accent Strip -->
      <div style="height: 4px; background: linear-gradient(90deg, #DC2626, #EF4444);"></div>

      <!-- Brand Logo Header -->
      <div style="background: #ffffff; padding: 20px 28px 18px; border-bottom: 1px solid #eef2f6;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            <td valign="middle" style="vertical-align: middle; width: 40px; line-height: 0;">
              <img src="${getLogoUrl()}" width="40" height="40" alt="MyGroupTrip Logo" style="display: block; width: 40px; height: 40px; border-radius: 8px; border: 0; outline: none;" />
            </td>
            <td valign="middle" style="vertical-align: middle; line-height: 1;">
              <span style="font-size: 18px; font-weight: 900; color: #0F172A; letter-spacing: -0.02em; display: inline-block; vertical-align: middle; line-height: 1;">
                MyGroupTrip<span style="color: #FF3B30;">.</span>
              </span>
            </td>
            <td valign="middle" align="right" style="vertical-align: middle;">
              <span style="display: inline-block; background: #FEF2F2; color: #DC2626; border: 1px solid #FEE2E2; font-size: 11px; font-weight: 800; letter-spacing: 0.04em; text-transform: uppercase; padding: 4px 10px; border-radius: 20px;">
                Booking Status
              </span>
            </td>
          </tr>
        </table>
      </div>
      <div style="padding: 28px 24px;">
        <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 800; color: #111827;">❌ Event Booking Unsuccessful</h2>
        <p style="font-size: 14px; color: #374151;">Hi <strong>${params.name}</strong>,</p>
        <p style="font-size: 14px; color: #374151; line-height: 1.6;">Your payment for <strong>${params.eventTitle}</strong> (${params.ticketName}) was not completed. Your ticket has not been booked and no charges were made.</p>
        ${params.reason ? `<p style="font-size: 13px; color: #dc2626; background: #fef2f2; padding: 10px; border-radius: 8px; border: 1px solid #fee2e2;"><strong>Reason:</strong> ${params.reason}</p>` : ''}
        <p style="font-size: 13px; color: #6b7280;">You can try booking your ticket again anytime on the MyGroupTrip platform.</p>
      </div>
      <div style="background: #f9fafb; padding: 14px; text-align: center; font-size: 11px; color: #6b7280; border-top: 1px solid #e5e7eb;">
        © 2026 MyGroupTrip · Travel together. Arrive together.
      </div>
    </div>
  `;

  if (isConfigured()) {
    try {
      await sendEmail(params.email, `Payment Unsuccessful for ${params.eventTitle} ❌`, html);
    } catch {
      // Non-blocking fallback
    }
  }
}

export async function sendVerificationOtpEmail(
  email: string,
  otp: string,
): Promise<void> {
  const otpDigits = `
    <td align="center"
        style="
          font-family:'Courier New',monospace;
          font-size:32px;
          font-weight:800;
          letter-spacing:8px;
          color:#002FA7;
          background:#F4F6FF;
          border:1px solid #DCE3FF;
          border-radius:12px;
          padding:16px 28px;
        ">
        ${otp}
    </td>
  `;

  const html = await renderTemplate("verify_email.html", {
    email,
    otp_digits: otpDigits,
  });

  await sendEmail(
    email,
    "Verify your email address - MyGroupTrip",
    html,
  );
}

export async function sendEventCreationConfirmationEmail(params: {
  email: string;
  hostName: string;
  eventTitle: string;
  category: string;
  eventType: string;
  startDate: string;
  startTime: string;
  venueName: string;
  city: string;
  totalTickets: number;
  eventId: string;
}): Promise<void> {
  const isFree = params.eventType === 'free';

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06);">
      <!-- Brand Accent Strip -->
      <div style="height: 4px; background: linear-gradient(90deg, #059669, #10B981);"></div>

      <!-- Brand Logo Header -->
      <div style="background: #ffffff; padding: 20px 28px 18px; border-bottom: 1px solid #eef2f6;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            <td valign="middle" style="vertical-align: middle; width: 40px; line-height: 0;">
              <img src="${getLogoUrl()}" width="40" height="40" alt="MyGroupTrip Logo" style="display: block; width: 40px; height: 40px; border-radius: 8px; border: 0; outline: none;" />
            </td>
            <td valign="middle" style="vertical-align: middle; line-height: 1;">
              <span style="font-size: 18px; font-weight: 900; color: #0F172A; letter-spacing: -0.02em; display: inline-block; vertical-align: middle; line-height: 1;">
                MyGroupTrip<span style="color: #FF3B30;">.</span>
              </span>
            </td>
            <td valign="middle" align="right" style="vertical-align: middle;">
              <span style="display: inline-block; background: #F0FDF4; color: #059669; border: 1px solid #DCFCE7; font-size: 11px; font-weight: 800; letter-spacing: 0.04em; text-transform: uppercase; padding: 4px 10px; border-radius: 20px;">
                🎉 Event Live
              </span>
            </td>
          </tr>
        </table>
      </div>

      <div style="padding: 28px 24px;">
        <p style="font-size: 15px; color: #374151; margin-top: 0;">Hi <strong>${params.hostName}</strong>,</p>
        <p style="font-size: 14px; color: #4b5563; line-height: 1.6;">
          Congratulations! Your event <strong>"${params.eventTitle}"</strong> has been successfully created and published on MyGroupTrip.
        </p>

        <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 12px; padding: 18px; margin: 20px 0;">
          <h3 style="margin: 0 0 12px; font-size: 15px; font-weight: 700; color: #111827; border-bottom: 1px solid #e5e7eb; padding-bottom: 8px;">
            📍 Event Details
          </h3>

          <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
            <tr>
              <td style="padding: 6px 0; color: #6b7280;">Event Title:</td>
              <td style="padding: 6px 0; font-weight: bold; color: #111827; text-align: right;">${params.eventTitle}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #6b7280;">Category:</td>
              <td style="padding: 6px 0; font-weight: bold; color: #111827; text-align: right; text-transform: capitalize;">${params.category}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #6b7280;">Event Type:</td>
              <td style="padding: 6px 0; font-weight: bold; color: ${isFree ? '#059669' : '#002FA7'}; text-align: right;">
                ${isFree ? 'FREE EVENT PASS' : 'PAID EVENT'}
              </td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #6b7280;">Date & Time:</td>
              <td style="padding: 6px 0; font-weight: bold; color: #111827; text-align: right;">${params.startDate} at ${params.startTime}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #6b7280;">Venue:</td>
              <td style="padding: 6px 0; font-weight: bold; color: #111827; text-align: right;">${params.venueName || params.city}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; color: #6b7280;">Total Tickets Available:</td>
              <td style="padding: 6px 0; font-weight: bold; color: #059669; text-align: right;">${params.totalTickets} Passes</td>
            </tr>
          </table>
        </div>

        <div style="text-align: center; margin: 24px 0;">
          <a href="${env.FRONTEND_URL || env.CORS_ORIGINS?.split(',')[0] || ''}/event-host/events/${params.eventId}"
             style="display: inline-block; background: #059669; color: #ffffff; text-decoration: none; font-weight: bold; font-size: 14px; padding: 12px 28px; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
            Manage Event in Host Portal 
          </a>
        </div>

        <p style="font-size: 12px; color: #9ca3af; text-align: center; margin-bottom: 0;">
          Need support or have questions? Contact us at support@mygrouptrip.in
        </p>
      </div>

      <div style="background: #f9fafb; padding: 14px; text-align: center; font-size: 11px; color: #6b7280; border-top: 1px solid #e5e7eb;">
        © 2026 MyGroupTrip · Travel together. Arrive together.
      </div>
    </div>
  `;

  if (isConfigured()) {
    try {
      await sendEmail(params.email, `Event Created: ${params.eventTitle} 🎉`, html);
      logger.info({ email: params.email, eventId: params.eventId }, 'Event creation confirmation email sent successfully via Resend');
    } catch (err) {
      logger.error({ err }, 'Failed to send event creation confirmation email');
    }
  } else {
    logger.warn({ email: params.email, eventTitle: params.eventTitle }, '[DEV] Event Creation confirmation email logged (Email service not configured)');
  }
}
