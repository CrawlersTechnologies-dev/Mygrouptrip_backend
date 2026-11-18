import { z } from 'zod';

export const AgencyDraftIn = z.object({
  display_name: z.string().optional(),
  username: z.string().optional(),
  slug: z.string().optional(),
  tagline: z.string().optional(),
  bio: z.string().optional(),
  logo_url: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  country: z.string().optional(),
  office_address: z.string().optional(),
  address: z.string().optional(),
  contact_email: z.string().optional(),
  contact_phone: z.string().optional(),
  website: z.string().optional(),
  social_links: z.object({
    instagram: z.string().optional(),
    facebook: z.string().optional(),
    youtube: z.string().optional(),
    twitter: z.string().optional(),
  }).optional(),
  destinations_served: z.array(z.string()).optional(),
  years_of_experience: z.union([z.number(), z.string().transform((v) => (v ? parseInt(v, 10) : 0))]).optional(),
  legal_business_name: z.string().optional(),
  business_type: z.string().optional(),
  registration_number: z.string().optional(),
  pan_number: z.string().optional(),
  pan_card_url: z.string().optional(),
  verification_photo_url: z.string().optional(),
  verification_photos: z.array(z.string()).optional(),
  has_gstin: z.boolean().optional(),
  gst_number: z.string().optional(),
  gst_doc_url: z.string().optional(),
  has_business_doc: z.boolean().optional(),
  business_doc_url: z.string().optional(),
  step_completed: z.union([z.number(), z.string().transform((v) => (v ? parseInt(v, 10) : 1))]).optional(),
  is_influencer: z.boolean().optional(),
  influencer_platforms: z.array(z.string()).optional(),
  influencer_data: z.record(z.unknown()).optional(),
  default_cancellation_policy: z.string().optional(),
  draft_data: z.record(z.unknown()).optional(),
});

export const AgencyBankAccountIn = z.object({
  bank_name: z.string().trim().optional().default('State Bank of India'),
  bank_account_number: z.string().trim().min(6, 'Account number must be at least 6 characters').max(30, 'Account number cannot exceed 30 characters'),
  ifsc_code: z.string().trim().min(4, 'IFSC code must be at least 4 characters').max(20, 'IFSC code cannot exceed 20 characters'),
  account_holder_name: z.string().trim().min(1, 'Account holder name is required').max(100, 'Account holder name cannot exceed 100 characters'),
  upi_id: z.string().trim().optional().nullable(),
});

export const PassengerInfoIn = z.object({
  name: z.string().default('Traveler'),
  email: z.string().optional(),
  phone: z.string().optional(),
  age: z.number().optional(),
  gender: z.string().optional(),
});

export const CreateAgencyTripOrderIn = z.object({
  expected_total_paise: z.string().regex(/^\d{1,16}$/).optional(),
  seats: z.number().int('Seats must be an integer').min(1, 'At least 1 seat is required').max(100, 'Cannot book more than 100 seats at once'),
  passenger_details: PassengerInfoIn.optional(),
  passengers: z.array(PassengerInfoIn).optional(),
});

export const VerifyAgencyTripPaymentIn = z.object({
  order_id: z.string().optional(),
  razorpay_order_id: z.string().optional(),
  razorpay_payment_id: z.string().optional(),
  razorpay_signature: z.string().optional(),
  payment_id: z.string().optional(),
  signature: z.string().optional(),
  provider: z.enum(['razorpay', 'cashfree', 'custom']).optional(),
  passenger_details: PassengerInfoIn.optional(),
});

export const AgencyConversationIn = z.object({
  host_profile_id: z.string().optional(),
  agency_id: z.string().optional(),
  trip_id: z.string().optional(),
  tour_id: z.string().optional(),
  trip_name: z.string().optional(),
  initial_message: z.string().optional(),
});

export const SendConversationMessageIn = z.object({
  message: z.string().optional(),
  text: z.string().optional(),
  sender_role: z.enum(['CUSTOMER', 'AGENCY', 'customer', 'agency']).optional(),
  role: z.enum(['CUSTOMER', 'AGENCY', 'customer', 'agency']).optional(),
  reply_to_id: z.string().min(1).optional(),
}).refine((data) => Boolean((data.message && data.message.trim().length > 0) || (data.text && data.text.trim().length > 0)), {
  message: 'Message text cannot be empty',
  path: ['message'],
});

export const CancelAgencyBookingIn = z.object({
  reason: z.string().max(500, 'Cancellation reason must be 500 characters or less').optional(),
});

export const CreateManualAgencyBookingIn = z.object({
  booking_source: z.enum(['MANUAL', 'EXTERNAL', 'MYGROUPTRIP']).default('MANUAL'),
  sales_channel: z.enum(['WHATSAPP', 'PHONE', 'WALK_IN', 'INSTAGRAM', 'PARTNER', 'OTHER']).default('WHATSAPP'),
  passenger_name: z.string().trim().min(1, 'Passenger name is required'),
  passenger_phone: z.string().trim().min(6, 'Valid phone number is required'),
  passenger_email: z.string().email().optional().or(z.literal('')),
  passenger_notes: z.string().max(500).optional(),
  seats: z.number().int().min(1, 'At least 1 seat is required').max(100),
  seat_numbers: z.array(z.string()).optional(),
  unit_price: z.number().nonnegative().optional(),
  total_amount: z.number().nonnegative().optional(),
  amount_received: z.number().nonnegative().optional(),
  payment_status: z.enum(['paid', 'partially_paid', 'pending']).default('paid'),
  payment_method: z.enum(['UPI', 'CASH', 'BANK_TRANSFER', 'CARD', 'OTHER']).default('UPI'),
  transaction_ref: z.string().optional(),
});
