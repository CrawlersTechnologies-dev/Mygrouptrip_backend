/**
 * Canonical Platform Constants for MyGroupTrip Backend
 */

export const PROFESSIONAL_TYPES = {
  TOUR_OPERATOR: 'TOUR_OPERATOR',
  EVENT_ORGANIZER: 'EVENT_ORGANIZER',
  COMMUNITY_HOST: 'COMMUNITY_HOST',
} as const;

export const CREATOR_TYPES = {
  INDIVIDUAL: 'INDIVIDUAL',
  PROFESSIONAL: 'PROFESSIONAL',
} as const;

export const TRIP_TYPES = {
  AGENCY: 'agency',
  COMMUNITY: 'community',
} as const;

export const AGENCY_STATUS = {
  DRAFT: 'draft',
  SUBMITTED: 'submitted',
  UNDER_REVIEW: 'under_review',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  BLOCKED: 'blocked',
} as const;

export const TRIP_STATUS = {
  PLANNING: 'planning',
  ACTIVE: 'active',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
} as const;

export const SETTLEMENT_STATUS = {
  PENDING: 'PENDING',
  ELIGIBLE: 'ELIGIBLE',
  ON_HOLD: 'ON_HOLD',
  PROCESSING: 'PROCESSING',
  SETTLED: 'SETTLED',
  FAILED: 'FAILED',
} as const;

export const SETTLEMENT_RULES = {
  TRIP_COMPLETED: 'TRIP_COMPLETED',
  DAYS_AFTER_DEPARTURE: 'DAYS_AFTER_DEPARTURE',
  IMMEDIATE: 'IMMEDIATE',
} as const;

export const ACCOUNT_TYPES = {
  ADMIN: 'ADMIN',
  TOUR_OPERATOR: 'TOUR_OPERATOR',
  EVENT_ORGANIZER: 'EVENT_ORGANIZER',
  USER: 'USER',
} as const;


export const EVENT_STATUS = {
  DRAFT: 'draft',
  PUBLISHED: 'published',
  LIVE: 'live',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
} as const;

export const BOOKING_STATUS = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  CONFIRMED: 'confirmed',
  CHECKED_IN: 'checked_in',
  CANCELLED: 'cancelled',
  EXPIRED: 'EXPIRED',
  REFUNDED: 'refunded',
} as const;

export const PAYMENT_STATUS = {
  PENDING: 'pending',
  COMPLETED: 'completed',
  FAILED: 'failed',
  REFUNDED: 'refunded',
} as const;
