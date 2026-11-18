import { z } from 'zod';

// -----------------------------------------------------------------------------
// Auth
// -----------------------------------------------------------------------------
export const RegisterIn = z.object({
  email: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().email().optional()),
  // Optional only for traveler phone-OTP signups; registerUser enforces it everywhere else.
  password: z.string().min(5).optional(),
  name: z.string().min(1),
  date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date of birth must be in YYYY-MM-DD format').optional(),
  gender: z.enum(['male', 'female', 'other', 'prefer_not_to_say']).optional(),
  phone: z.string().optional(),
  agency_name: z.string().optional(),
  account_type: z.enum(['USER', 'TOUR_OPERATOR']).optional(),
  registration_token: z.string().optional(),
  phone_token: z.string().optional(),
  email_token: z.string().optional(),
}).refine((data) => Boolean(data.email || data.registration_token || data.phone_token), {
  message: 'Email address is required',
  path: ['email'],
}).refine((data) => {
  if (data.account_type === 'TOUR_OPERATOR') {
    return Boolean(data.phone && data.phone.trim().length >= 7);
  }
  return true;
}, {
  message: 'Mobile phone number is mandatory for partner account registration',
  path: ['phone'],
});

export const LoginIn = z.object({
  email: z.string().optional(),
  identifier: z.string().optional(),
  password: z.string().min(1),
}).refine((data) => Boolean(data.email || data.identifier), {
  message: 'Email or phone identifier is required',
  path: ['email'],
});

export const LookupIn = z.object({
  identifier: z.string().min(3),
  partner_portal: z.boolean().optional().default(false),
});

export const ForgotIn = z.object({
  email: z.string().optional(),
  identifier: z.string().optional(),
  phone: z.string().optional(),
}).refine((data) => Boolean(data.email || data.identifier || data.phone), {
  message: 'Email or phone identifier is required',
  path: ['email'],
});

export const VerifyOtpIn = z.object({
  email: z.string().optional(),
  identifier: z.string().optional(),
  phone: z.string().optional(),
  otp: z.string().length(6),
}).refine((data) => Boolean(data.email || data.identifier || data.phone), {
  message: 'Email or phone identifier is required',
  path: ['email'],
});

export const ResetIn = z.object({
  token: z.string().min(1),
  password: z.string().min(5),
});

export const GoogleAuthIn = z.object({
  credential: z.string(),
  phone: z.string().nullish(),
  gender: z.string().nullish(),
  date_of_birth: z.string().nullish(),
  account_type: z.enum(['USER', 'TOUR_OPERATOR']).optional(),
});

export const GoogleLinkIn = z.object({
  credential: z.string().min(1, 'Google credential token is required.'),
  email: z.string().email().optional(),
  password: z.string().min(1).optional(),
});

export const AppleAuthIn = z.object({
  credential: z.string().min(1, 'Apple credential token is required.'),
  user: z.string().nullish(),
  name: z.string().nullish(),
  email: z.string().nullish(),
  phone: z.string().nullish(),
  gender: z.string().nullish(),
  date_of_birth: z.string().nullish(),
  account_type: z.enum(['USER', 'TOUR_OPERATOR']).optional(),
});

export const SetDirectPhoneIn = z.object({
  phone: z.string().min(7, 'A valid mobile phone number is required'),
  reqId: z.string().min(1, 'Verification request ID is required'),
  code: z.string().regex(/^\d{6}$/, 'A 6-digit verification code is required'),
  gender: z.string().nullish(),
  date_of_birth: z.string().nullish(),
});

export const AppleLinkIn = z.object({
  credential: z.string().min(1, 'Apple credential token is required.'),
  email: z.string().email().optional(),
  password: z.string().min(1).optional(),
  name: z.string().optional(),
});

// Manual email registration with OTP verification.
export const RegisterInitiateIn = z.object({
  email: z.string().email(),
  name: z.string().min(1),
  account_type: z.enum(['USER', 'TOUR_OPERATOR']).optional(),
});

export const RegisterVerifyOtpIn = z.object({
  email: z.string().email(),
  otp: z.string().length(6),
});

export const RegisterPhoneSendIn = z.object({
  phone: z.string().min(7),
});

export const RegisterPhoneVerifyIn = z.object({
  phone: z.string().min(7),
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  reqId: z.string().min(1),
});

export const RegisterEmailSendIn = z.object({
  email: z.string().trim().toLowerCase().email(),
});

export const RegisterEmailVerifyIn = z.object({
  email: z.string().trim().toLowerCase().email(),
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
});

export const RegisterCompleteIn = z.object({
  registration_token: z.string(),
  password: z.string().min(5),
  account_type: z.enum(['USER', 'TOUR_OPERATOR']).optional(),
});

// -----------------------------------------------------------------------------
// Profile
// -----------------------------------------------------------------------------
export {
  ProfileUpdateIn,
  ThemeIn,
  HiddenFeaturesIn,
  UserLocationIn,
} from '../modules/profile/profile.schema.js';

// -----------------------------------------------------------------------------
// Trips
// -----------------------------------------------------------------------------
export {
  TripIn,
  TripSettingsIn,
  UpdateRequestStatusIn,
  JoinTripIn,
  UpdateDestinationIn,
  UpdateMemberVehicleIn,
  AttendanceIn,
  LocationIn,
  MeetingPointIn,
} from '../modules/trips/trips.schema.js';

// -----------------------------------------------------------------------------
// Chat
// -----------------------------------------------------------------------------
export {
  ChatMessageIn,
} from '../modules/chat/chat.schema.js';


export const EditChatRequest = z.object({
  text: z.string(),
});

// -----------------------------------------------------------------------------
// Convoy
// -----------------------------------------------------------------------------
export {
  ConvoyOrderIn,
} from '../modules/convoy/convoy.schema.js';

// -----------------------------------------------------------------------------
// SOS
// -----------------------------------------------------------------------------
export {
  SOSIn,
  NearbyIn,
} from '../modules/sos/sos.schema.js';

// -----------------------------------------------------------------------------
// Expenses
// -----------------------------------------------------------------------------
export {
  ExpenseIn,
  SettleIn,
  SettlementCreateIn,
} from '../modules/expenses/expenses.schema.js';


// -----------------------------------------------------------------------------
// Polls
// -----------------------------------------------------------------------------
export {
  PollIn,
  VoteIn,
  CloseIn,
} from '../modules/polls/polls.schema.js';

// -----------------------------------------------------------------------------
// Checklist
// -----------------------------------------------------------------------------
export {
  ItemIn,
  ItemUpdate,
  ToggleIn,
  TemplateIn,
} from '../modules/checklist/checklist.schema.js';

// -----------------------------------------------------------------------------
// Voice
// -----------------------------------------------------------------------------
export const VoiceIn = z.object({
  audio_b64: z.string(),
  mime: z.string().optional().default('audio/webm'),
  duration_ms: z.number().int(),
});

// -----------------------------------------------------------------------------
// Gallery
// -----------------------------------------------------------------------------
export {
  CaptionUpdate,
} from '../modules/gallery/gallery.schema.js';

// -----------------------------------------------------------------------------
// Trip Stories (social feed)
// -----------------------------------------------------------------------------
export const TripPostIn = z.object({
  trip_id: z.string().nullish(),
  trip_name: z.string().min(1),
  caption: z.string().optional().default(''),
  // media_ids from prior POST /stories/upload calls. Legacy base64 `photos`

  // still accepted for a transition window — routed through the same R2/Sharp
  // pipeline server-side in postService.createPost.
  media_ids: z.array(z.string()).max(10).default([]),
  photos: z.array(z.string()).max(3).optional().default([]),
  location: z.string().nullish(),
  privacy: z.enum(['public', 'private']).default('public'),
});

export const TripPostCommentIn = z.object({
  text: z.string().min(1).max(500),
});

// -----------------------------------------------------------------------------
// Phase 2: Events Platform Schemas
// -----------------------------------------------------------------------------
export const EventTicketTypeIn = z.object({
  name: z.string().min(1),
  description: z.string().optional().default(''),
  price: z.number().min(0).default(0),
  quantity: z.number().int().min(1).default(100),
  max_per_user: z.number().int().min(1).default(5),
  sale_start: z.string().nullish(),
  sale_end: z.string().nullish(),
});

export const EventCreateIn = z.object({
  title: z.string().min(1).max(120),
  subtitle: z.string().optional().default(''),
  description: z.string().optional().default(''),
  category: z.string().default('Meetup'),
  event_type: z.enum(['free', 'paid']).default('free'),
  visibility: z.enum(['public', 'private', 'invite_only', 'password_protected']).default('public'),
  password: z.string().nullish(),
  join_mode: z.enum(['auto', 'approval', 'invite_only']).default('auto'),
  cover_thumbnail: z.string().optional().default(''),
  banner_url: z.string().optional().default(''),
  gallery_urls: z.array(z.string()).optional().default([]),
  start_date: z.string(),
  start_time: z.string().default('09:00'),
  end_date: z.string().nullish(),
  end_time: z.string().nullish(),
  reg_close_date: z.string().nullish(),
  venue_name: z.string().optional().default(''),
  meeting_location: z.string().optional().default(''),
  destination: z.string().optional().default(''),
  lat: z.number().nullish(),
  lng: z.number().nullish(),
  city: z.string().optional().default(''),
  state: z.string().optional().default(''),
  country: z.string().optional().default(''),
  difficulty: z.enum(['Easy', 'Moderate', 'Hard', 'Expert']).default('Easy'),
  languages: z.string().default('English'),
  age_restriction: z.string().default('All Ages'),
  max_participants: z.number().int().nullish(),
  waitlist_enabled: z.boolean().default(true),
  contact_info: z.string().optional().default(''),
  website: z.string().optional().default(''),
  modules_config: z.record(z.boolean()).optional().default({}),
  ticket_types: z.array(EventTicketTypeIn).optional().default([]),
  status: z.string().optional().default('published'),
  allow_booking: z.boolean().optional().default(true),
});

export const EventBookingIn = z.object({
  ticket_type_id: z.string(),
  ticket_count: z.number().int().min(1).max(10).default(1),
  participant_name: z.string().min(1),
  participant_email: z.string().email(),
  participant_phone: z.string().optional().default(''),
  attendee_names: z.array(z.string()).max(10).optional(),
  attendee_emails: z.array(z.string().email().or(z.literal(''))).max(10).optional(),
  payment_method: z.enum(['upi', 'card', 'netbanking', 'wallet', 'free', 'razorpay']).default('razorpay'),
});

export const EventAnnouncementIn = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  is_pinned: z.boolean().default(true),
});

export const EventReviewIn = z.object({
  rating: z.number().int().min(1).max(5).default(5),
  comment: z.string().min(1).max(1000),
  photos: z.array(z.string()).optional().default([]),
});

export const HostKycIn = z.object({
  pan_number: z.string().min(10).max(10),
  bank_account_number: z.string().min(8).max(20),
  ifsc_code: z.string().min(4).max(11),
  account_holder_name: z.string().min(1),
  upi_id: z
    .string()
    .nullish()
    .refine(
      (val) => !val || /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z0-9.\-_]{2,64}$/.test(val.trim()),
      { message: 'Invalid UPI ID (VPA) format. Expected format: username@bankhandle (e.g. name@okicici, 9876543210@upi)' }
    ),
  gst_number: z.string().nullish(),
});