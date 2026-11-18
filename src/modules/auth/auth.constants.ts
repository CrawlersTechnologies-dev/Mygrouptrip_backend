/**
 * Canonical Business Categories & Account Types across MyGroupTrip v1.0-CANONICAL
 *
 * Hierarchy:
 *  1. ADMIN: Platform Super Admin -> Admin Portal (/admin/*)
 *  2. TOUR_OPERATOR: Approved Commercial Tour Operator -> Operator Portal (/agency/:host_id/manage/*)
 *  3. EVENT_ORGANIZER: Approved Event Organizer -> Event Host Portal (/event-host/*)
 *  4. USER: Standard Traveler & Peer Trip Planner -> Traveler App (/user/*)
 */

export const BUSINESS_CATEGORIES = {
  TOUR_OPERATOR: 'TOUR_OPERATOR',
  EVENT_ORGANIZER: 'EVENT_ORGANIZER',
} as const;

export type BusinessCategory = (typeof BUSINESS_CATEGORIES)[keyof typeof BUSINESS_CATEGORIES];

export const ACCOUNT_TYPES = {
  ADMIN: 'ADMIN',
  TOUR_OPERATOR: 'TOUR_OPERATOR',
  EVENT_ORGANIZER: 'EVENT_ORGANIZER',
  USER: 'USER',
} as const;

export type AccountType = (typeof ACCOUNT_TYPES)[keyof typeof ACCOUNT_TYPES];

/**
 * Canonical Host & Business Classification Resolver
 * Single Source of Truth for identifying Tour Operators, Event Organizers, and Community Hosts.
 */
export function resolveHostClassification(hostProfile: any) {
  const status = (hostProfile?.status || '').toLowerCase();
  const isApproved = status === 'approved';
  if (!isApproved) {
    return {
      isApproved: false,
      isTourOperator: false,
      isEventOrganizer: false,
      isIndividualHost: false,
    };
  }

  const profType = hostProfile?.professional_type || hostProfile?.business_category;
  const isTourOperator = profType === 'TOUR_OPERATOR';
  const isEventOrganizer = profType === 'EVENT_ORGANIZER' || hostProfile?.host_type === 'event_organizer';
  const isIndividualHost = !isTourOperator && !isEventOrganizer;

  return {
    isApproved: true,
    isTourOperator,
    isEventOrganizer,
    isIndividualHost,
  };
}



