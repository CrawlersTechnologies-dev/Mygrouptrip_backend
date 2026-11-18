-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('ACTIVE', 'PENDING_DELETION', 'DELETED');

-- CreateTable
CREATE TABLE "users" (
    "user_id" TEXT NOT NULL,
    "phone" TEXT,
    "phone_verified_at" TIMESTAMP(3),
    "email" TEXT,
    "email_verified" BOOLEAN NOT NULL DEFAULT false,
    "name" TEXT NOT NULL,
    "password_hash" TEXT,
    "picture" TEXT NOT NULL DEFAULT '',
    "role" TEXT NOT NULL DEFAULT 'user',
    "auth_provider" TEXT NOT NULL DEFAULT 'email',
    "google_sub" TEXT,
    "theme" TEXT,
    "profile_completed_at" TIMESTAMP(3),
    "gender" TEXT,
    "hidden_features" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_login_at" TIMESTAMP(3),
    "account_status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "deletion_requested_at" TIMESTAMP(3),
    "deletion_scheduled_at" TIMESTAMP(3),
    "deletion_reason" TEXT,
    "deactivated_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "country" TEXT,
    "state" TEXT,
    "district" TEXT,
    "city" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "timezone" TEXT,
    "location_updated_at" TIMESTAMP(3),
    "manual_location" BOOLEAN NOT NULL DEFAULT false,
    "share_location" BOOLEAN NOT NULL DEFAULT true,
    "allow_nearby_recommendations" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "users_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "account_deletion_requests" (
    "deletion_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "reason" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "scheduled_for" TIMESTAMP(3) NOT NULL,
    "cancelled_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "cancelled_by" TEXT,
    "completed_by" TEXT,
    "metadata" JSONB,

    CONSTRAINT "account_deletion_requests_pkey" PRIMARY KEY ("deletion_id")
);

-- CreateTable
CREATE TABLE "user_roles" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_sessions" (
    "session_token" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("session_token")
);

-- CreateTable
CREATE TABLE "password_reset_tokens" (
    "token" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("token")
);

-- CreateTable
CREATE TABLE "password_reset_otps" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "otp" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_otps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pending_registrations" (
    "id" TEXT NOT NULL,
    "email" TEXT,
    "phone" TEXT,
    "name" TEXT,
    "otp" TEXT,
    "otp_expires_at" TIMESTAMP(3),
    "otp_verified" BOOLEAN NOT NULL DEFAULT false,
    "registration_token" TEXT,
    "token_expires_at" TIMESTAMP(3),
    "consumed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pending_registrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trips" (
    "trip_id" TEXT NOT NULL,
    "invite_code" TEXT NOT NULL,
    "leader_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'planning',
    "visibility" TEXT NOT NULL DEFAULT 'private',
    "join_mode" TEXT NOT NULL DEFAULT 'auto',
    "max_members" INTEGER,
    "joining_open" BOOLEAN NOT NULL DEFAULT true,
    "waitlist_enabled" BOOLEAN NOT NULL DEFAULT false,
    "invite_link_enabled" BOOLEAN NOT NULL DEFAULT true,
    "trip_code_enabled" BOOLEAN NOT NULL DEFAULT true,
    "name" TEXT NOT NULL,
    "start_location" TEXT NOT NULL,
    "start_lat" DOUBLE PRECISION NOT NULL,
    "start_lng" DOUBLE PRECISION NOT NULL,
    "destination" TEXT NOT NULL,
    "dest_lat" DOUBLE PRECISION NOT NULL,
    "dest_lng" DOUBLE PRECISION NOT NULL,
    "travel_date" TEXT NOT NULL,
    "travel_time" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "vehicle_type" TEXT NOT NULL DEFAULT 'Car',
    "cover_url" TEXT,
    "images" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "disabled_features" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "creator_type" TEXT NOT NULL DEFAULT 'INDIVIDUAL',
    "professional_type" TEXT,
    "host_profile_id" TEXT,
    "end_date" TEXT,
    "price_per_person" DOUBLE PRECISION,
    "original_price" DOUBLE PRECISION DEFAULT 0,
    "min_members" INTEGER,
    "itinerary" JSONB,
    "inclusions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "exclusions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "cancellation_policy" TEXT,
    "refund_policy" TEXT,
    "booking_deadline" TEXT,
    "difficulty_level" TEXT,
    "age_requirement" TEXT,
    "slug" TEXT,

    CONSTRAINT "trips_pkey" PRIMARY KEY ("trip_id")
);

-- CreateTable
CREATE TABLE "trip_members" (
    "trip_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "picture" TEXT NOT NULL DEFAULT '',
    "role" TEXT NOT NULL DEFAULT 'member',
    "status" TEXT NOT NULL DEFAULT 'active',
    "request_status" TEXT NOT NULL DEFAULT 'approved',
    "vehicle_type" TEXT NOT NULL DEFAULT 'Car',
    "joined_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_members_pkey" PRIMARY KEY ("trip_id","user_id")
);

-- CreateTable
CREATE TABLE "locations" (
    "id" BIGSERIAL NOT NULL,
    "trip_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "speed" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "heading" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_activities" (
    "activity_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_activities_pkey" PRIMARY KEY ("activity_id")
);

-- CreateTable
CREATE TABLE "meeting_points" (
    "mp_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "address" TEXT,
    "photo_url" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meeting_points_pkey" PRIMARY KEY ("mp_id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "notif_id" TEXT NOT NULL,
    "recipient_user_id" TEXT NOT NULL,
    "trip_id" TEXT,
    "kind" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("notif_id")
);

-- CreateTable
CREATE TABLE "chat_messages" (
    "msg_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name" TEXT NOT NULL,
    "user_picture" TEXT NOT NULL DEFAULT '',
    "text" TEXT NOT NULL DEFAULT '',
    "image" TEXT,
    "image_key" TEXT,
    "voice_id" TEXT,
    "audio_url" TEXT,
    "audio_key" TEXT,
    "audio_mime" TEXT,
    "audio_duration_ms" INTEGER,
    "reply_to_id" TEXT,
    "reply_to_text" TEXT,
    "reply_to_user_name" TEXT,
    "edited" BOOLEAN NOT NULL DEFAULT false,
    "deleted" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("msg_id")
);

-- CreateTable
CREATE TABLE "polls" (
    "poll_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "options" JSONB NOT NULL,
    "votes" JSONB NOT NULL DEFAULT '{}',
    "created_by" TEXT NOT NULL,
    "created_by_name" TEXT,
    "closed" BOOLEAN NOT NULL DEFAULT false,
    "finalized_option_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "polls_pkey" PRIMARY KEY ("poll_id")
);

-- CreateTable
CREATE TABLE "checklist_items" (
    "item_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'general',
    "created_by" TEXT NOT NULL,
    "created_by_name" TEXT,
    "completions" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "checklist_items_pkey" PRIMARY KEY ("item_id")
);

-- CreateTable
CREATE TABLE "convoy_state" (
    "trip_id" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "order" JSONB NOT NULL DEFAULT '[]',
    "started_at" TIMESTAMP(3),
    "stopped_at" TIMESTAMP(3),
    "started_by" TEXT,
    "stopped_by" TEXT,

    CONSTRAINT "convoy_state_pkey" PRIMARY KEY ("trip_id")
);

-- CreateTable
CREATE TABLE "sos_events" (
    "sos_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name" TEXT,
    "emergency_type" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'active',
    "resolved_at" TIMESTAMP(3),
    "resolved_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sos_events_pkey" PRIMARY KEY ("sos_id")
);

-- CreateTable
CREATE TABLE "expenses" (
    "expense_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "paid_by" TEXT NOT NULL,
    "split_type" TEXT NOT NULL DEFAULT 'equal',
    "selected_members" JSONB NOT NULL DEFAULT '[]',
    "shares" JSONB NOT NULL DEFAULT '{}',
    "notes" TEXT NOT NULL DEFAULT '',
    "settled_by" JSONB NOT NULL DEFAULT '[]',
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "expenses_pkey" PRIMARY KEY ("expense_id")
);

-- CreateTable
CREATE TABLE "voice_clips" (
    "voice_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name" TEXT,
    "picture" TEXT,
    "url" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "voice_clips_pkey" PRIMARY KEY ("voice_id")
);

-- CreateTable
CREATE TABLE "gallery_images" (
    "image_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "uploaded_by" TEXT NOT NULL,
    "uploaded_by_name" TEXT,
    "uploaded_by_picture" TEXT,
    "url" TEXT NOT NULL,
    "thumbnail_url" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "thumbnail_key" TEXT NOT NULL,
    "caption" TEXT NOT NULL DEFAULT '',
    "mime_type" TEXT NOT NULL DEFAULT 'image/webp',
    "size" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gallery_images_pkey" PRIMARY KEY ("image_id")
);

-- CreateTable
CREATE TABLE "trip_stops" (
    "stop_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "name" TEXT NOT NULL DEFAULT '',
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_stops_pkey" PRIMARY KEY ("stop_id")
);

-- CreateTable
CREATE TABLE "trip_vehicles" (
    "vehicle_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT '',
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_vehicles_pkey" PRIMARY KEY ("vehicle_id")
);

-- CreateTable
CREATE TABLE "trip_posts" (
    "post_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name" TEXT NOT NULL,
    "user_picture" TEXT NOT NULL DEFAULT '',
    "trip_id" TEXT,
    "trip_name" TEXT NOT NULL,
    "caption" TEXT NOT NULL DEFAULT '',
    "location" TEXT,
    "post_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "privacy" TEXT NOT NULL DEFAULT 'public',
    "like_count" INTEGER NOT NULL DEFAULT 0,
    "comment_count" INTEGER NOT NULL DEFAULT 0,
    "share_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_posts_pkey" PRIMARY KEY ("post_id")
);

-- CreateTable
CREATE TABLE "trip_post_media" (
    "media_id" TEXT NOT NULL,
    "post_id" TEXT,
    "user_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "thumbnail" TEXT,
    "storage_key" TEXT NOT NULL,
    "thumbnail_key" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "duration" INTEGER,
    "size" INTEGER NOT NULL DEFAULT 0,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_post_media_pkey" PRIMARY KEY ("media_id")
);

-- CreateTable
CREATE TABLE "trip_post_likes" (
    "post_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_post_likes_pkey" PRIMARY KEY ("post_id","user_id")
);

-- CreateTable
CREATE TABLE "trip_post_comments" (
    "comment_id" TEXT NOT NULL,
    "post_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name" TEXT NOT NULL,
    "user_picture" TEXT NOT NULL DEFAULT '',
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trip_post_comments_pkey" PRIMARY KEY ("comment_id")
);

-- CreateTable
CREATE TABLE "community_events" (
    "event_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "trip_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'published',
    "active_version_id" TEXT,
    "title" TEXT NOT NULL,
    "subtitle" TEXT DEFAULT '',
    "description" TEXT NOT NULL DEFAULT '',
    "category" TEXT NOT NULL DEFAULT 'Meetup',
    "event_type" TEXT NOT NULL DEFAULT 'free',
    "visibility" TEXT NOT NULL DEFAULT 'public',
    "password_hash" TEXT,
    "join_mode" TEXT NOT NULL DEFAULT 'auto',
    "cover_thumbnail" TEXT NOT NULL DEFAULT '',
    "banner_url" TEXT NOT NULL DEFAULT '',
    "gallery_urls" JSONB,
    "start_date" TEXT NOT NULL,
    "start_time" TEXT NOT NULL DEFAULT '09:00',
    "end_date" TEXT,
    "end_time" TEXT,
    "reg_close_date" TEXT,
    "venue_name" TEXT NOT NULL DEFAULT '',
    "meeting_location" TEXT NOT NULL DEFAULT '',
    "destination" TEXT NOT NULL DEFAULT '',
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "city" TEXT NOT NULL DEFAULT '',
    "state" TEXT NOT NULL DEFAULT '',
    "country" TEXT NOT NULL DEFAULT '',
    "difficulty" TEXT NOT NULL DEFAULT 'Easy',
    "languages" TEXT NOT NULL DEFAULT 'English',
    "age_restriction" TEXT NOT NULL DEFAULT 'All Ages',
    "max_participants" INTEGER,
    "waitlist_enabled" BOOLEAN NOT NULL DEFAULT true,
    "contact_info" TEXT NOT NULL DEFAULT '',
    "website" TEXT NOT NULL DEFAULT '',
    "modules_config" JSONB,
    "enable_trip_features" BOOLEAN NOT NULL DEFAULT true,
    "allow_booking" BOOLEAN NOT NULL DEFAULT true,
    "commission_rate" DOUBLE PRECISION NOT NULL DEFAULT 5.0,
    "pricing_type" TEXT NOT NULL DEFAULT 'FREE',
    "publish_payment_status" TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
    "publish_fee_amount" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "publish_razorpay_order_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "community_events_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "event_versions" (
    "version_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "version_number" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "title" TEXT NOT NULL,
    "subtitle" TEXT,
    "description" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "event_type" TEXT NOT NULL DEFAULT 'free',
    "cover_thumbnail" TEXT NOT NULL DEFAULT '',
    "start_date" TEXT NOT NULL,
    "start_time" TEXT NOT NULL DEFAULT '09:00',
    "end_date" TEXT,
    "end_time" TEXT,
    "venue_name" TEXT NOT NULL DEFAULT '',
    "city" TEXT NOT NULL DEFAULT '',
    "state" TEXT NOT NULL DEFAULT '',
    "country" TEXT NOT NULL DEFAULT '',
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "max_participants" INTEGER,
    "version_metadata" JSONB,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_versions_pkey" PRIMARY KEY ("version_id")
);

-- CreateTable
CREATE TABLE "event_audit_logs" (
    "log_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_role" TEXT NOT NULL DEFAULT 'host',
    "action" TEXT NOT NULL,
    "changes_diff" JSONB,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_audit_logs_pkey" PRIMARY KEY ("log_id")
);

-- CreateTable
CREATE TABLE "event_ticket_types" (
    "ticket_type_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT DEFAULT '',
    "price" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "quantity" INTEGER NOT NULL DEFAULT 100,
    "quantity_sold" INTEGER NOT NULL DEFAULT 0,
    "reserved_quantity" INTEGER NOT NULL DEFAULT 0,
    "max_per_user" INTEGER NOT NULL DEFAULT 5,
    "sale_start" TEXT,
    "sale_end" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_ticket_types_pkey" PRIMARY KEY ("ticket_type_id")
);

-- CreateTable
CREATE TABLE "event_bookings" (
    "booking_id" TEXT NOT NULL,
    "order_reference" TEXT,
    "booking_reference" TEXT,
    "event_id" TEXT NOT NULL,
    "version_id" TEXT,
    "ticket_type_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "ticket_count" INTEGER NOT NULL DEFAULT 1,
    "unit_price_snapshot" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "total_price" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "commission_amount" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "settlement_amount" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "status" TEXT NOT NULL DEFAULT 'confirmed',
    "payment_provider" TEXT NOT NULL DEFAULT 'razorpay',
    "razorpay_order_id" TEXT,
    "payment_id" TEXT,
    "payment_status" TEXT NOT NULL DEFAULT 'completed',
    "settlement_status" TEXT NOT NULL DEFAULT 'pending',
    "refund_status" TEXT NOT NULL DEFAULT 'none',
    "refund_reason" TEXT,
    "refunded_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "qr_code_hash" TEXT NOT NULL,
    "snapshot_title" TEXT NOT NULL DEFAULT '',
    "snapshot_venue" TEXT NOT NULL DEFAULT '',
    "snapshot_start_date" TEXT NOT NULL DEFAULT '',
    "snapshot_start_time" TEXT NOT NULL DEFAULT '',
    "participant_name" TEXT NOT NULL DEFAULT '',
    "participant_email" TEXT NOT NULL DEFAULT '',
    "participant_phone" TEXT NOT NULL DEFAULT '',
    "checked_in" BOOLEAN NOT NULL DEFAULT false,
    "checked_in_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_bookings_pkey" PRIMARY KEY ("booking_id")
);

-- CreateTable
CREATE TABLE "event_announcements" (
    "announcement_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "author_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "is_pinned" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_announcements_pkey" PRIMARY KEY ("announcement_id")
);

-- CreateTable
CREATE TABLE "event_reviews" (
    "review_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name" TEXT NOT NULL,
    "user_pic" TEXT NOT NULL DEFAULT '',
    "rating" INTEGER NOT NULL DEFAULT 5,
    "comment" TEXT NOT NULL,
    "photos" JSONB,
    "reply" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_reviews_pkey" PRIMARY KEY ("review_id")
);

-- CreateTable
CREATE TABLE "admin_audit_logs" (
    "log_id" TEXT NOT NULL,
    "admin_id" TEXT NOT NULL,
    "admin_name" TEXT NOT NULL DEFAULT 'System Admin',
    "action" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "details" TEXT DEFAULT '',
    "ip_address" TEXT DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("log_id")
);

-- CreateTable
CREATE TABLE "platform_settings" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "description" TEXT DEFAULT '',
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "host_profiles" (
    "host_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "host_type" TEXT NOT NULL DEFAULT 'individual',
    "professional_type" TEXT,
    "display_name" TEXT DEFAULT '',
    "legal_business_name" TEXT DEFAULT '',
    "slug" TEXT,
    "business_type" TEXT DEFAULT 'proprietorship',
    "registration_number" TEXT,
    "bio" TEXT DEFAULT '',
    "tagline" TEXT DEFAULT '',
    "logo_url" TEXT DEFAULT '',
    "city" TEXT DEFAULT '',
    "state" TEXT DEFAULT '',
    "country" TEXT DEFAULT 'India',
    "contact_email" TEXT DEFAULT '',
    "contact_phone" TEXT DEFAULT '',
    "website" TEXT DEFAULT '',
    "social_links" JSONB,
    "destinations_served" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "years_of_experience" INTEGER DEFAULT 0,
    "step_completed" INTEGER NOT NULL DEFAULT 1,
    "draft_data" JSONB,
    "rejection_reason" TEXT,
    "review_notes" TEXT,
    "submitted_at" TIMESTAMP(3),
    "approved_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "host_profiles_pkey" PRIMARY KEY ("host_id")
);

-- CreateTable
CREATE TABLE "host_kyc" (
    "kyc_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "doc_type" TEXT NOT NULL DEFAULT 'pan',
    "pan_number" TEXT,
    "aadhaar_number" TEXT,
    "pan_status" TEXT NOT NULL DEFAULT 'pending',
    "identity_proof_url" TEXT,
    "address_proof_url" TEXT,
    "verification_photo_url" TEXT,
    "verification_photos" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pan_card_url" TEXT,
    "has_gstin" BOOLEAN NOT NULL DEFAULT false,
    "gst_number" TEXT,
    "gst_doc_url" TEXT,
    "has_business_doc" BOOLEAN NOT NULL DEFAULT false,
    "business_name" TEXT,
    "business_type" TEXT,
    "business_doc_url" TEXT,
    "verification_attempts" INTEGER NOT NULL DEFAULT 0,
    "verified_at" TIMESTAMP(3),

    CONSTRAINT "host_kyc_pkey" PRIMARY KEY ("kyc_id")
);

-- CreateTable
CREATE TABLE "host_documents" (
    "document_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "doc_type" TEXT NOT NULL,
    "file_url" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "uploaded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "host_documents_pkey" PRIMARY KEY ("document_id")
);

-- CreateTable
CREATE TABLE "host_bank_accounts" (
    "account_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "bank_name" TEXT NOT NULL DEFAULT 'State Bank of India',
    "bank_account_number" TEXT NOT NULL,
    "ifsc_code" TEXT NOT NULL,
    "account_holder_name" TEXT NOT NULL,
    "upi_id" TEXT,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "verification_status" TEXT NOT NULL DEFAULT 'pending',
    "rejection_reason" TEXT,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "verified_at" TIMESTAMP(3),

    CONSTRAINT "host_bank_accounts_pkey" PRIMARY KEY ("account_id")
);

-- CreateTable
CREATE TABLE "payouts" (
    "payout_id" TEXT NOT NULL,
    "source_type" TEXT NOT NULL DEFAULT 'AGENCY_TRIP',
    "source_id" TEXT NOT NULL,
    "event_id" TEXT,
    "host_id" TEXT NOT NULL,
    "user_id" TEXT,
    "bank_account_id" TEXT,
    "gross_amount" BIGINT NOT NULL DEFAULT 0,
    "commission_amount" BIGINT NOT NULL DEFAULT 0,
    "net_payout_amount" BIGINT NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "idempotency_key" TEXT,
    "razorpay_payout_id" TEXT,
    "utr" TEXT,
    "failure_reason" TEXT,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payouts_pkey" PRIMARY KEY ("payout_id")
);

-- CreateTable
CREATE TABLE "host_review_history" (
    "history_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "admin_id" TEXT NOT NULL,
    "admin_name" TEXT NOT NULL DEFAULT 'System Admin',
    "action" TEXT NOT NULL,
    "rejection_reason" TEXT DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "host_review_history_pkey" PRIMARY KEY ("history_id")
);

-- CreateTable
CREATE TABLE "payment_orders" (
    "order_id" TEXT NOT NULL,
    "order_reference" TEXT,
    "booking_id" TEXT,
    "event_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "ticket_type_id" TEXT NOT NULL,
    "ticket_count" INTEGER NOT NULL DEFAULT 1,
    "amount" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "razorpay_order_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'created',
    "reservation_status" TEXT NOT NULL DEFAULT 'reserved',
    "expires_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "trip_id" TEXT,

    CONSTRAINT "payment_orders_pkey" PRIMARY KEY ("order_id")
);

-- CreateTable
CREATE TABLE "ticket_batches" (
    "batch_id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "payment_order_id" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ticket_batches_pkey" PRIMARY KEY ("batch_id")
);

-- CreateTable
CREATE TABLE "attendee_tickets" (
    "ticket_id" TEXT NOT NULL,
    "ticket_code" TEXT,
    "batch_id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "ticket_type_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "qr_code_hash" TEXT NOT NULL,
    "attendee_name" TEXT,
    "attendee_email" TEXT,
    "checked_in" BOOLEAN NOT NULL DEFAULT false,
    "checked_in_at" TIMESTAMP(3),
    "ticket_status" TEXT NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "attendee_tickets_pkey" PRIMARY KEY ("ticket_id")
);

-- CreateTable
CREATE TABLE "payment_transactions" (
    "transaction_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "payment_id" TEXT NOT NULL,
    "razorpay_signature" TEXT DEFAULT '',
    "amount" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "status" TEXT NOT NULL DEFAULT 'success',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_transactions_pkey" PRIMARY KEY ("transaction_id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "refund_id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    "reason" TEXT DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'requested',
    "razorpay_refund_id" TEXT,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("refund_id")
);

-- CreateTable
CREATE TABLE "admin_users" (
    "admin_id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'admin',
    "status" TEXT NOT NULL DEFAULT 'active',
    "last_login_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_users_pkey" PRIMARY KEY ("admin_id")
);

-- CreateTable
CREATE TABLE "webhook_idempotency_logs" (
    "id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'razorpay',
    "payload" JSONB,
    "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_idempotency_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "analytics_sessions" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "anonymous_id" TEXT NOT NULL,
    "user_id" TEXT,
    "landing_page" TEXT NOT NULL DEFAULT '/',
    "landing_page_path" TEXT NOT NULL DEFAULT '/',
    "landing_page_title" TEXT,
    "source" TEXT NOT NULL DEFAULT 'direct',
    "medium" TEXT NOT NULL DEFAULT 'none',
    "campaign" TEXT,
    "term" TEXT,
    "content" TEXT,
    "referrer" TEXT,
    "referrer_domain" TEXT,
    "device_type" TEXT NOT NULL DEFAULT 'desktop',
    "browser" TEXT,
    "os" TEXT,
    "country" TEXT,
    "region" TEXT,
    "city" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_active_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analytics_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "analytics_events" (
    "id" TEXT NOT NULL,
    "event_name" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "anonymous_id" TEXT NOT NULL,
    "user_id" TEXT,
    "path" TEXT NOT NULL DEFAULT '/',
    "source" TEXT,
    "medium" TEXT,
    "campaign" TEXT,
    "properties" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analytics_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_attributions" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "first_source" TEXT NOT NULL DEFAULT 'direct',
    "first_medium" TEXT NOT NULL DEFAULT 'none',
    "first_campaign" TEXT,
    "first_term" TEXT,
    "first_content" TEXT,
    "first_landing_page" TEXT NOT NULL DEFAULT '/',
    "first_referrer" TEXT,
    "last_source" TEXT NOT NULL DEFAULT 'direct',
    "last_medium" TEXT NOT NULL DEFAULT 'none',
    "last_campaign" TEXT,
    "last_term" TEXT,
    "last_content" TEXT,
    "last_landing_page" TEXT NOT NULL DEFAULT '/',
    "last_referrer" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_attributions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agency_conversations" (
    "conversation_id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "host_profile_id" TEXT NOT NULL,
    "trip_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "last_message_text" TEXT DEFAULT '',
    "last_message_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agency_conversations_pkey" PRIMARY KEY ("conversation_id")
);

-- CreateTable
CREATE TABLE "agency_conversation_messages" (
    "message_id" TEXT NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "sender_id" TEXT NOT NULL,
    "sender_role" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "read_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agency_conversation_messages_pkey" PRIMARY KEY ("message_id")
);

-- CreateTable
CREATE TABLE "business_members" (
    "id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'OWNER',
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "business_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guide_profiles" (
    "guide_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "bio" TEXT NOT NULL DEFAULT '',
    "languages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "certifications" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "experience_years" INTEGER NOT NULL DEFAULT 0,
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guide_profiles_pkey" PRIMARY KEY ("guide_id")
);

-- CreateTable
CREATE TABLE "guide_availabilities" (
    "availability_id" TEXT NOT NULL,
    "guide_id" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "is_available" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "guide_availabilities_pkey" PRIMARY KEY ("availability_id")
);

-- CreateTable
CREATE TABLE "guide_assignments" (
    "assignment_id" TEXT NOT NULL,
    "guide_id" TEXT NOT NULL,
    "trip_id" TEXT NOT NULL,
    "assigned_by" TEXT NOT NULL,
    "role_note" TEXT DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guide_assignments_pkey" PRIMARY KEY ("assignment_id")
);

-- CreateTable
CREATE TABLE "tours" (
    "tour_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "summary" TEXT NOT NULL DEFAULT '',
    "description" TEXT NOT NULL DEFAULT '',
    "duration_days" INTEGER NOT NULL DEFAULT 1,
    "duration_nights" INTEGER NOT NULL DEFAULT 0,
    "start_city" TEXT NOT NULL,
    "destination_city" TEXT NOT NULL,
    "cover_image_url" TEXT NOT NULL DEFAULT '',
    "gallery_images" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "itinerary" JSONB NOT NULL DEFAULT '[]',
    "inclusions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "exclusions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "cancellation_policy" TEXT NOT NULL DEFAULT '',
    "is_featured" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PUBLISHED',
    "base_price" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "original_price" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "total_seats" INTEGER NOT NULL DEFAULT 18,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tours_pkey" PRIMARY KEY ("tour_id")
);

-- CreateTable
CREATE TABLE "departures" (
    "departure_id" TEXT NOT NULL,
    "tour_id" TEXT NOT NULL,
    "start_date" TIMESTAMP(3) NOT NULL,
    "end_date" TIMESTAMP(3) NOT NULL,
    "price_paise" BIGINT NOT NULL,
    "total_seats" INTEGER NOT NULL,
    "booked_seats" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "departures_pkey" PRIMARY KEY ("departure_id")
);

-- CreateTable
CREATE TABLE "seat_holds" (
    "hold_id" TEXT NOT NULL,
    "departure_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "seats_count" INTEGER NOT NULL DEFAULT 1,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "seat_holds_pkey" PRIMARY KEY ("hold_id")
);

-- CreateTable
CREATE TABLE "bookings" (
    "booking_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "booking_reference" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
    "total_price_paise" BIGINT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "provider_order_id" TEXT,
    "provider_payment_id" TEXT,
    "seat_hold_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bookings_pkey" PRIMARY KEY ("booking_id")
);

-- CreateTable
CREATE TABLE "tour_tickets" (
    "ticket_id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "attendee_name" TEXT NOT NULL,
    "attendee_email" TEXT,
    "qr_code_hash" TEXT NOT NULL,
    "checked_in" BOOLEAN NOT NULL DEFAULT false,
    "checked_in_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tour_tickets_pkey" PRIMARY KEY ("ticket_id")
);

-- CreateTable
CREATE TABLE "booking_items" (
    "booking_item_id" TEXT NOT NULL,
    "booking_id" TEXT NOT NULL,
    "departure_id" TEXT,
    "event_ticket_type_id" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "unit_price_paise" BIGINT NOT NULL,
    "total_price_paise" BIGINT NOT NULL,

    CONSTRAINT "booking_items_pkey" PRIMARY KEY ("booking_item_id")
);

-- CreateTable
CREATE TABLE "agency_media" (
    "media_id" TEXT NOT NULL,
    "host_profile_id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "storage_key" TEXT DEFAULT '',
    "filename" TEXT DEFAULT '',
    "mime_type" TEXT DEFAULT 'image/jpeg',
    "size_bytes" INTEGER DEFAULT 0,
    "caption" TEXT DEFAULT '',
    "media_type" TEXT DEFAULT 'PROMOTIONAL',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agency_media_pkey" PRIMARY KEY ("media_id")
);

-- CreateTable
CREATE TABLE "tour_media" (
    "id" TEXT NOT NULL,
    "tour_id" TEXT,
    "trip_id" TEXT,
    "media_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tour_media_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agency_media_folders" (
    "folder_id" TEXT NOT NULL,
    "host_profile_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "color" TEXT DEFAULT '#3b82f6',
    "icon" TEXT DEFAULT 'folder',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agency_media_folders_pkey" PRIMARY KEY ("folder_id")
);

-- CreateTable
CREATE TABLE "agency_media_folder_items" (
    "id" TEXT NOT NULL,
    "folder_id" TEXT NOT NULL,
    "media_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agency_media_folder_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_google_sub_key" ON "users"("google_sub");

-- CreateIndex
CREATE INDEX "users_email_idx" ON "users"("email");

-- CreateIndex
CREATE INDEX "users_account_status_idx" ON "users"("account_status");

-- CreateIndex
CREATE INDEX "users_city_state_idx" ON "users"("city", "state");

-- CreateIndex
CREATE INDEX "account_deletion_requests_user_id_idx" ON "account_deletion_requests"("user_id");

-- CreateIndex
CREATE INDEX "account_deletion_requests_status_scheduled_for_idx" ON "account_deletion_requests"("status", "scheduled_for");

-- CreateIndex
CREATE UNIQUE INDEX "user_roles_user_id_role_key" ON "user_roles"("user_id", "role");

-- CreateIndex
CREATE INDEX "user_sessions_user_id_idx" ON "user_sessions"("user_id");

-- CreateIndex
CREATE INDEX "user_sessions_expires_at_idx" ON "user_sessions"("expires_at");

-- CreateIndex
CREATE INDEX "password_reset_tokens_user_id_idx" ON "password_reset_tokens"("user_id");

-- CreateIndex
CREATE INDEX "password_reset_tokens_expires_at_idx" ON "password_reset_tokens"("expires_at");

-- CreateIndex
CREATE INDEX "password_reset_otps_email_idx" ON "password_reset_otps"("email");

-- CreateIndex
CREATE INDEX "password_reset_otps_user_id_idx" ON "password_reset_otps"("user_id");

-- CreateIndex
CREATE INDEX "password_reset_otps_expires_at_idx" ON "password_reset_otps"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "pending_registrations_registration_token_key" ON "pending_registrations"("registration_token");

-- CreateIndex
CREATE INDEX "pending_registrations_email_idx" ON "pending_registrations"("email");

-- CreateIndex
CREATE INDEX "pending_registrations_phone_idx" ON "pending_registrations"("phone");

-- CreateIndex
CREATE INDEX "pending_registrations_otp_expires_at_idx" ON "pending_registrations"("otp_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "trips_invite_code_key" ON "trips"("invite_code");

-- CreateIndex
CREATE INDEX "trips_slug_idx" ON "trips"("slug");

-- CreateIndex
CREATE INDEX "trips_leader_id_idx" ON "trips"("leader_id");

-- CreateIndex
CREATE INDEX "trips_visibility_idx" ON "trips"("visibility");

-- CreateIndex
CREATE INDEX "trips_creator_type_idx" ON "trips"("creator_type");

-- CreateIndex
CREATE INDEX "trips_host_profile_id_idx" ON "trips"("host_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "trips_host_profile_id_slug_key" ON "trips"("host_profile_id", "slug");

-- CreateIndex
CREATE INDEX "trip_members_user_id_idx" ON "trip_members"("user_id");

-- CreateIndex
CREATE INDEX "trip_members_trip_id_idx" ON "trip_members"("trip_id");

-- CreateIndex
CREATE INDEX "trip_members_request_status_idx" ON "trip_members"("request_status");

-- CreateIndex
CREATE INDEX "locations_trip_id_user_id_ts_idx" ON "locations"("trip_id", "user_id", "ts" DESC);

-- CreateIndex
CREATE INDEX "locations_trip_id_ts_idx" ON "locations"("trip_id", "ts" DESC);

-- CreateIndex
CREATE INDEX "trip_activities_trip_id_created_at_idx" ON "trip_activities"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "trip_activities_trip_id_kind_idx" ON "trip_activities"("trip_id", "kind");

-- CreateIndex
CREATE INDEX "meeting_points_trip_id_created_at_idx" ON "meeting_points"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "notifications_recipient_user_id_read_idx" ON "notifications"("recipient_user_id", "read");

-- CreateIndex
CREATE INDEX "notifications_recipient_user_id_created_at_idx" ON "notifications"("recipient_user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "chat_messages_trip_id_created_at_idx" ON "chat_messages"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "chat_messages_trip_id_created_at_asc_idx" ON "chat_messages"("trip_id", "created_at");

-- CreateIndex
CREATE INDEX "chat_messages_user_id_idx" ON "chat_messages"("user_id");

-- CreateIndex
CREATE INDEX "polls_trip_id_created_at_idx" ON "polls"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "checklist_items_trip_id_created_at_idx" ON "checklist_items"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "sos_events_trip_id_created_at_idx" ON "sos_events"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "expenses_trip_id_created_at_idx" ON "expenses"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "voice_clips_trip_id_created_at_idx" ON "voice_clips"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "gallery_images_trip_id_created_at_idx" ON "gallery_images"("trip_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "gallery_images_uploaded_by_idx" ON "gallery_images"("uploaded_by");

-- CreateIndex
CREATE INDEX "trip_stops_trip_id_order_idx" ON "trip_stops"("trip_id", "order");

-- CreateIndex
CREATE INDEX "trip_vehicles_trip_id_created_at_idx" ON "trip_vehicles"("trip_id", "created_at");

-- CreateIndex
CREATE INDEX "trip_posts_user_id_idx" ON "trip_posts"("user_id");

-- CreateIndex
CREATE INDEX "trip_posts_trip_id_idx" ON "trip_posts"("trip_id");

-- CreateIndex
CREATE INDEX "trip_posts_privacy_created_at_idx" ON "trip_posts"("privacy", "created_at" DESC);

-- CreateIndex
CREATE INDEX "trip_posts_created_at_idx" ON "trip_posts"("created_at" DESC);

-- CreateIndex
CREATE INDEX "trip_post_media_post_id_position_idx" ON "trip_post_media"("post_id", "position");

-- CreateIndex
CREATE INDEX "trip_post_media_user_id_post_id_idx" ON "trip_post_media"("user_id", "post_id");

-- CreateIndex
CREATE INDEX "trip_post_likes_user_id_idx" ON "trip_post_likes"("user_id");

-- CreateIndex
CREATE INDEX "trip_post_comments_post_id_created_at_idx" ON "trip_post_comments"("post_id", "created_at");

-- CreateIndex
CREATE INDEX "trip_post_comments_user_id_idx" ON "trip_post_comments"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "community_events_trip_id_key" ON "community_events"("trip_id");

-- CreateIndex
CREATE INDEX "community_events_host_id_idx" ON "community_events"("host_id");

-- CreateIndex
CREATE INDEX "community_events_host_id_status_idx" ON "community_events"("host_id", "status");

-- CreateIndex
CREATE INDEX "community_events_visibility_status_idx" ON "community_events"("visibility", "status");

-- CreateIndex
CREATE INDEX "community_events_visibility_event_type_idx" ON "community_events"("visibility", "event_type");

-- CreateIndex
CREATE INDEX "community_events_city_state_idx" ON "community_events"("city", "state");

-- CreateIndex
CREATE INDEX "community_events_start_date_idx" ON "community_events"("start_date");

-- CreateIndex
CREATE INDEX "community_events_status_idx" ON "community_events"("status");

-- CreateIndex
CREATE INDEX "event_versions_event_id_version_number_idx" ON "event_versions"("event_id", "version_number");

-- CreateIndex
CREATE INDEX "event_audit_logs_event_id_created_at_idx" ON "event_audit_logs"("event_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "event_ticket_types_event_id_idx" ON "event_ticket_types"("event_id");

-- CreateIndex
CREATE UNIQUE INDEX "event_bookings_order_reference_key" ON "event_bookings"("order_reference");

-- CreateIndex
CREATE UNIQUE INDEX "event_bookings_booking_reference_key" ON "event_bookings"("booking_reference");

-- CreateIndex
CREATE UNIQUE INDEX "event_bookings_razorpay_order_id_key" ON "event_bookings"("razorpay_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "event_bookings_qr_code_hash_key" ON "event_bookings"("qr_code_hash");

-- CreateIndex
CREATE INDEX "event_bookings_booking_reference_idx" ON "event_bookings"("booking_reference");

-- CreateIndex
CREATE INDEX "event_bookings_order_reference_idx" ON "event_bookings"("order_reference");

-- CreateIndex
CREATE INDEX "event_bookings_event_id_user_id_idx" ON "event_bookings"("event_id", "user_id");

-- CreateIndex
CREATE INDEX "event_bookings_user_id_status_idx" ON "event_bookings"("user_id", "status");

-- CreateIndex
CREATE INDEX "event_bookings_event_id_status_idx" ON "event_bookings"("event_id", "status");

-- CreateIndex
CREATE INDEX "event_bookings_qr_code_hash_idx" ON "event_bookings"("qr_code_hash");

-- CreateIndex
CREATE INDEX "event_announcements_event_id_created_at_idx" ON "event_announcements"("event_id", "created_at");

-- CreateIndex
CREATE INDEX "event_reviews_event_id_rating_idx" ON "event_reviews"("event_id", "rating");

-- CreateIndex
CREATE INDEX "admin_audit_logs_admin_id_idx" ON "admin_audit_logs"("admin_id");

-- CreateIndex
CREATE INDEX "admin_audit_logs_target_type_target_id_idx" ON "admin_audit_logs"("target_type", "target_id");

-- CreateIndex
CREATE INDEX "admin_audit_logs_created_at_idx" ON "admin_audit_logs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "host_profiles_user_id_key" ON "host_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "host_profiles_slug_key" ON "host_profiles"("slug");

-- CreateIndex
CREATE INDEX "host_profiles_user_id_idx" ON "host_profiles"("user_id");

-- CreateIndex
CREATE INDEX "host_profiles_status_idx" ON "host_profiles"("status");

-- CreateIndex
CREATE INDEX "host_profiles_professional_type_idx" ON "host_profiles"("professional_type");

-- CreateIndex
CREATE UNIQUE INDEX "host_kyc_host_id_key" ON "host_kyc"("host_id");

-- CreateIndex
CREATE INDEX "host_kyc_host_id_idx" ON "host_kyc"("host_id");

-- CreateIndex
CREATE INDEX "host_kyc_user_id_idx" ON "host_kyc"("user_id");

-- CreateIndex
CREATE INDEX "host_documents_host_id_idx" ON "host_documents"("host_id");

-- CreateIndex
CREATE INDEX "host_bank_accounts_host_id_idx" ON "host_bank_accounts"("host_id");

-- CreateIndex
CREATE INDEX "host_bank_accounts_user_id_idx" ON "host_bank_accounts"("user_id");

-- CreateIndex
CREATE INDEX "host_bank_accounts_is_deleted_idx" ON "host_bank_accounts"("is_deleted");

-- CreateIndex
CREATE UNIQUE INDEX "payouts_idempotency_key_key" ON "payouts"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "payouts_razorpay_payout_id_key" ON "payouts"("razorpay_payout_id");

-- CreateIndex
CREATE INDEX "payouts_host_id_idx" ON "payouts"("host_id");

-- CreateIndex
CREATE INDEX "payouts_user_id_idx" ON "payouts"("user_id");

-- CreateIndex
CREATE INDEX "payouts_source_type_source_id_idx" ON "payouts"("source_type", "source_id");

-- CreateIndex
CREATE INDEX "payouts_bank_account_id_idx" ON "payouts"("bank_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "payouts_source_type_source_id_key" ON "payouts"("source_type", "source_id");

-- CreateIndex
CREATE INDEX "host_review_history_host_id_idx" ON "host_review_history"("host_id");

-- CreateIndex
CREATE INDEX "host_review_history_admin_id_idx" ON "host_review_history"("admin_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_orders_order_reference_key" ON "payment_orders"("order_reference");

-- CreateIndex
CREATE UNIQUE INDEX "payment_orders_razorpay_order_id_key" ON "payment_orders"("razorpay_order_id");

-- CreateIndex
CREATE INDEX "payment_orders_order_reference_idx" ON "payment_orders"("order_reference");

-- CreateIndex
CREATE INDEX "payment_orders_event_id_idx" ON "payment_orders"("event_id");

-- CreateIndex
CREATE INDEX "payment_orders_trip_id_idx" ON "payment_orders"("trip_id");

-- CreateIndex
CREATE INDEX "payment_orders_user_id_idx" ON "payment_orders"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_batches_payment_order_id_key" ON "ticket_batches"("payment_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "attendee_tickets_ticket_code_key" ON "attendee_tickets"("ticket_code");

-- CreateIndex
CREATE UNIQUE INDEX "attendee_tickets_qr_code_hash_key" ON "attendee_tickets"("qr_code_hash");

-- CreateIndex
CREATE INDEX "attendee_tickets_booking_id_idx" ON "attendee_tickets"("booking_id");

-- CreateIndex
CREATE INDEX "attendee_tickets_ticket_code_idx" ON "attendee_tickets"("ticket_code");

-- CreateIndex
CREATE INDEX "attendee_tickets_qr_code_hash_idx" ON "attendee_tickets"("qr_code_hash");

-- CreateIndex
CREATE UNIQUE INDEX "payment_transactions_payment_id_key" ON "payment_transactions"("payment_id");

-- CreateIndex
CREATE INDEX "payment_transactions_order_id_idx" ON "payment_transactions"("order_id");

-- CreateIndex
CREATE INDEX "refunds_booking_id_idx" ON "refunds"("booking_id");

-- CreateIndex
CREATE INDEX "refunds_user_id_idx" ON "refunds"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "admin_users_email_key" ON "admin_users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_idempotency_logs_event_id_key" ON "webhook_idempotency_logs"("event_id");

-- CreateIndex
CREATE INDEX "webhook_idempotency_logs_provider_event_type_idx" ON "webhook_idempotency_logs"("provider", "event_type");

-- CreateIndex
CREATE UNIQUE INDEX "analytics_sessions_session_id_key" ON "analytics_sessions"("session_id");

-- CreateIndex
CREATE INDEX "analytics_sessions_session_id_idx" ON "analytics_sessions"("session_id");

-- CreateIndex
CREATE INDEX "analytics_sessions_anonymous_id_idx" ON "analytics_sessions"("anonymous_id");

-- CreateIndex
CREATE INDEX "analytics_sessions_user_id_idx" ON "analytics_sessions"("user_id");

-- CreateIndex
CREATE INDEX "analytics_sessions_source_medium_idx" ON "analytics_sessions"("source", "medium");

-- CreateIndex
CREATE INDEX "analytics_sessions_created_at_idx" ON "analytics_sessions"("created_at");

-- CreateIndex
CREATE INDEX "analytics_sessions_created_at_source_idx" ON "analytics_sessions"("created_at", "source");

-- CreateIndex
CREATE INDEX "analytics_sessions_created_at_landing_page_path_idx" ON "analytics_sessions"("created_at", "landing_page_path");

-- CreateIndex
CREATE INDEX "analytics_sessions_created_at_device_type_idx" ON "analytics_sessions"("created_at", "device_type");

-- CreateIndex
CREATE INDEX "analytics_events_event_name_idx" ON "analytics_events"("event_name");

-- CreateIndex
CREATE INDEX "analytics_events_session_id_idx" ON "analytics_events"("session_id");

-- CreateIndex
CREATE INDEX "analytics_events_anonymous_id_idx" ON "analytics_events"("anonymous_id");

-- CreateIndex
CREATE INDEX "analytics_events_user_id_idx" ON "analytics_events"("user_id");

-- CreateIndex
CREATE INDEX "analytics_events_created_at_idx" ON "analytics_events"("created_at");

-- CreateIndex
CREATE INDEX "analytics_events_event_name_created_at_idx" ON "analytics_events"("event_name", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "user_attributions_user_id_key" ON "user_attributions"("user_id");

-- CreateIndex
CREATE INDEX "user_attributions_user_id_idx" ON "user_attributions"("user_id");

-- CreateIndex
CREATE INDEX "user_attributions_first_source_first_medium_idx" ON "user_attributions"("first_source", "first_medium");

-- CreateIndex
CREATE INDEX "user_attributions_last_source_last_medium_idx" ON "user_attributions"("last_source", "last_medium");

-- CreateIndex
CREATE INDEX "agency_conversations_host_profile_id_last_message_at_idx" ON "agency_conversations"("host_profile_id", "last_message_at" DESC);

-- CreateIndex
CREATE INDEX "agency_conversations_customer_id_idx" ON "agency_conversations"("customer_id");

-- CreateIndex
CREATE INDEX "agency_conversations_trip_id_idx" ON "agency_conversations"("trip_id");

-- CreateIndex
CREATE UNIQUE INDEX "agency_conversations_customer_id_host_profile_id_trip_id_key" ON "agency_conversations"("customer_id", "host_profile_id", "trip_id");

-- CreateIndex
CREATE INDEX "agency_conversation_messages_conversation_id_created_at_idx" ON "agency_conversation_messages"("conversation_id", "created_at" ASC);

-- CreateIndex
CREATE INDEX "agency_conversation_messages_sender_id_idx" ON "agency_conversation_messages"("sender_id");

-- CreateIndex
CREATE INDEX "business_members_user_id_idx" ON "business_members"("user_id");

-- CreateIndex
CREATE INDEX "business_members_host_id_idx" ON "business_members"("host_id");

-- CreateIndex
CREATE UNIQUE INDEX "business_members_host_id_user_id_key" ON "business_members"("host_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "guide_profiles_user_id_key" ON "guide_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "guide_availabilities_guide_id_date_key" ON "guide_availabilities"("guide_id", "date");

-- CreateIndex
CREATE UNIQUE INDEX "guide_assignments_guide_id_trip_id_key" ON "guide_assignments"("guide_id", "trip_id");

-- CreateIndex
CREATE UNIQUE INDEX "tours_slug_key" ON "tours"("slug");

-- CreateIndex
CREATE INDEX "tours_host_id_idx" ON "tours"("host_id");

-- CreateIndex
CREATE INDEX "tours_status_idx" ON "tours"("status");

-- CreateIndex
CREATE INDEX "departures_tour_id_start_date_idx" ON "departures"("tour_id", "start_date");

-- CreateIndex
CREATE INDEX "seat_holds_departure_id_expires_at_idx" ON "seat_holds"("departure_id", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "bookings_booking_reference_key" ON "bookings"("booking_reference");

-- CreateIndex
CREATE UNIQUE INDEX "bookings_provider_order_id_key" ON "bookings"("provider_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "bookings_provider_payment_id_key" ON "bookings"("provider_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "bookings_seat_hold_id_key" ON "bookings"("seat_hold_id");

-- CreateIndex
CREATE INDEX "bookings_user_id_idx" ON "bookings"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tour_tickets_qr_code_hash_key" ON "tour_tickets"("qr_code_hash");

-- CreateIndex
CREATE INDEX "tour_tickets_booking_id_idx" ON "tour_tickets"("booking_id");

-- CreateIndex
CREATE INDEX "booking_items_booking_id_idx" ON "booking_items"("booking_id");

-- CreateIndex
CREATE INDEX "agency_media_host_profile_id_idx" ON "agency_media"("host_profile_id");

-- CreateIndex
CREATE INDEX "agency_media_media_type_idx" ON "agency_media"("media_type");

-- CreateIndex
CREATE INDEX "agency_media_created_at_idx" ON "agency_media"("created_at");

-- CreateIndex
CREATE INDEX "tour_media_tour_id_position_idx" ON "tour_media"("tour_id", "position");

-- CreateIndex
CREATE INDEX "tour_media_trip_id_position_idx" ON "tour_media"("trip_id", "position");

-- CreateIndex
CREATE INDEX "tour_media_media_id_idx" ON "tour_media"("media_id");

-- CreateIndex
CREATE INDEX "agency_media_folders_host_profile_id_idx" ON "agency_media_folders"("host_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "agency_media_folders_host_profile_id_name_key" ON "agency_media_folders"("host_profile_id", "name");

-- CreateIndex
CREATE INDEX "agency_media_folder_items_folder_id_idx" ON "agency_media_folder_items"("folder_id");

-- CreateIndex
CREATE INDEX "agency_media_folder_items_media_id_idx" ON "agency_media_folder_items"("media_id");

-- CreateIndex
CREATE UNIQUE INDEX "agency_media_folder_items_folder_id_media_id_key" ON "agency_media_folder_items"("folder_id", "media_id");

-- AddForeignKey
ALTER TABLE "account_deletion_requests" ADD CONSTRAINT "account_deletion_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "password_reset_otps" ADD CONSTRAINT "password_reset_otps_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "trips_leader_id_fkey" FOREIGN KEY ("leader_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "trips_host_profile_id_fkey" FOREIGN KEY ("host_profile_id") REFERENCES "host_profiles"("host_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_members" ADD CONSTRAINT "trip_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "locations" ADD CONSTRAINT "locations_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "locations" ADD CONSTRAINT "locations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_activities" ADD CONSTRAINT "trip_activities_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_activities" ADD CONSTRAINT "trip_activities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_points" ADD CONSTRAINT "meeting_points_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "polls" ADD CONSTRAINT "polls_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "polls" ADD CONSTRAINT "polls_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checklist_items" ADD CONSTRAINT "checklist_items_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "convoy_state" ADD CONSTRAINT "convoy_state_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_events" ADD CONSTRAINT "sos_events_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_events" ADD CONSTRAINT "sos_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_clips" ADD CONSTRAINT "voice_clips_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "voice_clips" ADD CONSTRAINT "voice_clips_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gallery_images" ADD CONSTRAINT "gallery_images_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gallery_images" ADD CONSTRAINT "gallery_images_uploaded_by_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_stops" ADD CONSTRAINT "trip_stops_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_vehicles" ADD CONSTRAINT "trip_vehicles_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_posts" ADD CONSTRAINT "trip_posts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_posts" ADD CONSTRAINT "trip_posts_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_post_media" ADD CONSTRAINT "trip_post_media_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "trip_posts"("post_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_post_media" ADD CONSTRAINT "trip_post_media_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_post_likes" ADD CONSTRAINT "trip_post_likes_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "trip_posts"("post_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_post_likes" ADD CONSTRAINT "trip_post_likes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_post_comments" ADD CONSTRAINT "trip_post_comments_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "trip_posts"("post_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_post_comments" ADD CONSTRAINT "trip_post_comments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_events" ADD CONSTRAINT "community_events_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_events" ADD CONSTRAINT "community_events_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_versions" ADD CONSTRAINT "event_versions_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "community_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_audit_logs" ADD CONSTRAINT "event_audit_logs_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "community_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_ticket_types" ADD CONSTRAINT "event_ticket_types_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "community_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_bookings" ADD CONSTRAINT "event_bookings_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "community_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_bookings" ADD CONSTRAINT "event_bookings_ticket_type_id_fkey" FOREIGN KEY ("ticket_type_id") REFERENCES "event_ticket_types"("ticket_type_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_bookings" ADD CONSTRAINT "event_bookings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_announcements" ADD CONSTRAINT "event_announcements_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "community_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_reviews" ADD CONSTRAINT "event_reviews_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "community_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_reviews" ADD CONSTRAINT "event_reviews_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_profiles" ADD CONSTRAINT "host_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_kyc" ADD CONSTRAINT "host_kyc_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_documents" ADD CONSTRAINT "host_documents_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_bank_accounts" ADD CONSTRAINT "host_bank_accounts_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_bank_account_id_fkey" FOREIGN KEY ("bank_account_id") REFERENCES "host_bank_accounts"("account_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "host_review_history" ADD CONSTRAINT "host_review_history_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "event_bookings"("booking_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_batches" ADD CONSTRAINT "ticket_batches_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "event_bookings"("booking_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_batches" ADD CONSTRAINT "ticket_batches_payment_order_id_fkey" FOREIGN KEY ("payment_order_id") REFERENCES "payment_orders"("order_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendee_tickets" ADD CONSTRAINT "attendee_tickets_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "ticket_batches"("batch_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendee_tickets" ADD CONSTRAINT "attendee_tickets_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "event_bookings"("booking_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendee_tickets" ADD CONSTRAINT "attendee_tickets_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "community_events"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendee_tickets" ADD CONSTRAINT "attendee_tickets_ticket_type_id_fkey" FOREIGN KEY ("ticket_type_id") REFERENCES "event_ticket_types"("ticket_type_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendee_tickets" ADD CONSTRAINT "attendee_tickets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analytics_sessions" ADD CONSTRAINT "analytics_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analytics_events" ADD CONSTRAINT "analytics_events_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "analytics_sessions"("session_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analytics_events" ADD CONSTRAINT "analytics_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_attributions" ADD CONSTRAINT "user_attributions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_conversations" ADD CONSTRAINT "agency_conversations_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_conversations" ADD CONSTRAINT "agency_conversations_host_profile_id_fkey" FOREIGN KEY ("host_profile_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_conversations" ADD CONSTRAINT "agency_conversations_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_conversation_messages" ADD CONSTRAINT "agency_conversation_messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "agency_conversations"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_conversation_messages" ADD CONSTRAINT "agency_conversation_messages_sender_id_fkey" FOREIGN KEY ("sender_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_members" ADD CONSTRAINT "business_members_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_members" ADD CONSTRAINT "business_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guide_profiles" ADD CONSTRAINT "guide_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guide_availabilities" ADD CONSTRAINT "guide_availabilities_guide_id_fkey" FOREIGN KEY ("guide_id") REFERENCES "guide_profiles"("guide_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guide_assignments" ADD CONSTRAINT "guide_assignments_guide_id_fkey" FOREIGN KEY ("guide_id") REFERENCES "guide_profiles"("guide_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guide_assignments" ADD CONSTRAINT "guide_assignments_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tours" ADD CONSTRAINT "tours_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "departures" ADD CONSTRAINT "departures_tour_id_fkey" FOREIGN KEY ("tour_id") REFERENCES "tours"("tour_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_holds" ADD CONSTRAINT "seat_holds_departure_id_fkey" FOREIGN KEY ("departure_id") REFERENCES "departures"("departure_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_holds" ADD CONSTRAINT "seat_holds_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tour_tickets" ADD CONSTRAINT "tour_tickets_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("booking_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_items" ADD CONSTRAINT "booking_items_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("booking_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_items" ADD CONSTRAINT "booking_items_departure_id_fkey" FOREIGN KEY ("departure_id") REFERENCES "departures"("departure_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_media" ADD CONSTRAINT "agency_media_host_profile_id_fkey" FOREIGN KEY ("host_profile_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tour_media" ADD CONSTRAINT "tour_media_tour_id_fkey" FOREIGN KEY ("tour_id") REFERENCES "tours"("tour_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tour_media" ADD CONSTRAINT "tour_media_trip_id_fkey" FOREIGN KEY ("trip_id") REFERENCES "trips"("trip_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tour_media" ADD CONSTRAINT "tour_media_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "agency_media"("media_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_media_folders" ADD CONSTRAINT "agency_media_folders_host_profile_id_fkey" FOREIGN KEY ("host_profile_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_media_folder_items" ADD CONSTRAINT "agency_media_folder_items_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "agency_media_folders"("folder_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_media_folder_items" ADD CONSTRAINT "agency_media_folder_items_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "agency_media"("media_id") ON DELETE CASCADE ON UPDATE CASCADE;

