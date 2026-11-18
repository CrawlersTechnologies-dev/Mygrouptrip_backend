import {
  sendWelcomeEmail,
  sendOtpEmail,
  sendSecurityOtpEmail,
  sendVerificationOtpEmail,
  sendEventBookingConfirmationEmail,
  sendEventBookingFailedEmail,
  sendEventCreationConfirmationEmail,
  isConfigured,
  getLogoUrl,
} from '../src/services/emailService.js';
import { AgencyEmailService } from '../src/modules/agency/agency-email.service.js';
import { logger } from '../src/utils/logger.js';

// Read target email from command line arguments or fallback to default
const targetEmail = process.argv[2] || process.env.TEST_EMAIL || 'admin@mygrouptrip.com';
const templateType = process.argv[3] || 'all';

console.log('\n======================================================');
console.log('       ✉️  MYGROUPTRIP EMAIL TEMPLATES TEST RUNNER');
console.log('======================================================');
console.log(`🎯 Recipient Email : ${targetEmail}`);
console.log(`🖼️  Cloud Logo URL   : ${getLogoUrl()}`);
console.log(`⚙️  Resend Configured: ${isConfigured() ? '✅ YES' : '❌ NO'}`);
console.log(`📋 Filter           : ${templateType.toUpperCase()}`);
console.log('======================================================\n');

if (!isConfigured()) {
  console.warn('⚠️  WARNING: RESEND_API_KEY is not set in .env. Emails will be logged to console instead of sent.\n');
}

async function runTests() {
  const tests: Array<{
    name: string;
    key: string;
    action: () => Promise<void>;
  }> = [
    {
      name: '1. Welcome Email (New User Signup)',
      key: 'welcome',
      action: async () => {
        await sendWelcomeEmail(targetEmail, 'Rahul');
      },
    },
    {
      name: '2. Password Reset OTP Email',
      key: 'otp',
      action: async () => {
        await sendOtpEmail(targetEmail, '489201');
      },
    },
    {
      name: '3. Security Verification OTP Email',
      key: 'security_otp',
      action: async () => {
        await sendSecurityOtpEmail(targetEmail, '830219', 'Account Deletion & Data Wipe');
      },
    },
    {
      name: '4. Registration Email Verification OTP',
      key: 'verify',
      action: async () => {
        await sendVerificationOtpEmail(targetEmail, '592184');
      },
    },
    {
      name: '5. Event Booking Confirmation Pass (with QR Code)',
      key: 'booking_success',
      action: async () => {
        await sendEventBookingConfirmationEmail({
          email: targetEmail,
          name: 'Rahul Sharma',
          eventTitle: 'Manali High-Altitude Mountain Expedition 🏔️',
          ticketName: 'VIP Explorer Pass',
          ticketCount: 2,
          totalPrice: 4999,
          bookingId: 'MGT-MNL-2026-8849',
          qrCodeHash: 'MGT-QR-TICKET-8849-VALIDATED',
          startDate: '25 Oct 2026',
          startTime: '06:30 AM',
          venueName: 'Solang Valley Base Camp',
          city: 'Manali, Himachal Pradesh',
        });
      },
    },
    {
      name: '6. Event Booking Failed / Payment Unsuccessful',
      key: 'booking_failed',
      action: async () => {
        await sendEventBookingFailedEmail({
          email: targetEmail,
          name: 'Rahul Sharma',
          eventTitle: 'Goa Coastal Sunset Bike Tour 🏍️',
          ticketName: 'Standard Rider Pass',
          reason: 'Bank transaction declined by issuer (Insufficient funds)',
        });
      },
    },
    {
      name: '7. Event Host Published Confirmation',
      key: 'event_created',
      action: async () => {
        await sendEventCreationConfirmationEmail({
          email: targetEmail,
          hostName: 'Rahul (Trip Leader)',
          eventTitle: 'Gokarna Beach Trek & Camping Night 🔥',
          category: 'Adventure & Trekking',
          eventType: 'paid',
          startDate: '12 Nov 2026',
          startTime: '04:00 PM',
          venueName: 'Om Beach Campsite',
          city: 'Gokarna, Karnataka',
          totalTickets: 30,
          eventId: 'evt_sample_9841',
        });
      },
    },
    {
      name: '8. Tour Operator Welcome / Onboarding Email',
      key: 'operator_welcome',
      action: async () => {
        await AgencyEmailService.sendOperatorWelcomeEmail({
          to: targetEmail,
          operatorName: 'Wander Trails Expeditions',
        });
      },
    },
    {
      name: '9. Tour Operator KYC Submitted (Under Review) Email',
      key: 'operator_kyc_submitted',
      action: async () => {
        await AgencyEmailService.sendOperatorKycSubmittedEmail({
          to: targetEmail,
          operatorName: 'Wander Trails Expeditions',
        });
      },
    },
    {
      name: '10. Tour Operator KYC Approved Email',
      key: 'operator_kyc_approved',
      action: async () => {
        await AgencyEmailService.sendOperatorKycApprovedEmail({
          to: targetEmail,
          operatorName: 'Wander Trails Expeditions',
        });
      },
    },
    {
      name: '11. Tour Operator KYC Action Required (Updates Needed) Email',
      key: 'operator_kyc_action_required',
      action: async () => {
        await AgencyEmailService.sendOperatorKycActionRequiredEmail({
          to: targetEmail,
          operatorName: 'Wander Trails Expeditions',
          reason: 'Company registration certificate scan is blurred and missing page 2. Please re-upload.',
        });
      },
    },
  ];

  for (const test of tests) {
    if (templateType !== 'all' && templateType !== test.key) {
      continue;
    }

    console.log(`🚀 Sending: ${test.name}...`);
    try {
      await test.action();
      console.log(`   ✅ Success: Sent ${test.name}\n`);
    } catch (err: any) {
      console.error(`   ❌ Failed to send ${test.name}:`, err.message || err);
      console.log('');
    }
  }

  console.log('======================================================');
  console.log('🎉 Email test sequence completed!');
  console.log('======================================================\n');
}

runTests().catch((err) => {
  logger.error({ err }, 'Fatal error during email tests execution');
  process.exit(1);
});
