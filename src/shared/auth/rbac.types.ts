// =============================================================================
// MyGroupTrip RBAC - Type Definitions & Role-Permission Matrix
// =============================================================================

export type PlatformRole = 'USER' | 'ADMIN';

export type TripRole = 'ORGANIZER' | 'CO_ORGANIZER' | 'DRIVER' | 'MEMBER';

// Extensible Resource Role union for future resources
export type ResourceRole = TripRole;

// Platform-level permissions
export type PlatformPermission =
  | 'PLATFORM_ADMIN'
  | 'KYC_MANAGE'
  | 'USER_MANAGE'
  | 'AUDIT_LOG_VIEW'
  | 'PLATFORM_SETTINGS_MANAGE';

// Trip-level permissions
export type TripPermission =
  | 'TRIP_VIEW'
  | 'TRIP_EDIT'
  | 'TRIP_DELETE'
  | 'TRIP_TRANSFER'
  | 'TRIP_SETTINGS_MANAGE'
  | 'FEATURE_VISIBILITY_MANAGE'
  | 'MEMBER_INVITE'
  | 'MEMBER_APPROVE'
  | 'MEMBER_REMOVE'
  | 'ROLE_ASSIGN'
  | 'CHAT_SEND'
  | 'VOICE_SEND'
  | 'EXPENSE_VIEW'
  | 'EXPENSE_CREATE'
  | 'EXPENSE_MANAGE'
  | 'POLL_VOTE'
  | 'POLL_MANAGE'
  | 'CHECKLIST_VIEW'
  | 'CHECKLIST_ITEM_TOGGLE'
  | 'CHECKLIST_MANAGE'
  | 'CONVOY_VIEW'
  | 'CONVOY_TELEMETRY_BROADCAST'
  | 'CONVOY_MANAGE'
  | 'SOS_TRIGGER'
  | 'SOS_RESOLVE'
  | 'TIMELINE_MANAGE';

export const PLATFORM_ROLE_PERMISSIONS: Record<PlatformRole, PlatformPermission[]> = {
  USER: [],
  ADMIN: [
    'PLATFORM_ADMIN',
    'KYC_MANAGE',
    'USER_MANAGE',
    'AUDIT_LOG_VIEW',
    'PLATFORM_SETTINGS_MANAGE',
  ],
};

export const TRIP_ROLE_PERMISSIONS: Record<TripRole, TripPermission[]> = {
  ORGANIZER: [
    'TRIP_VIEW',
    'TRIP_EDIT',
    'TRIP_DELETE',
    'TRIP_TRANSFER',
    'TRIP_SETTINGS_MANAGE',
    'FEATURE_VISIBILITY_MANAGE',
    'MEMBER_INVITE',
    'MEMBER_APPROVE',
    'MEMBER_REMOVE',
    'ROLE_ASSIGN',
    'CHAT_SEND',
    'VOICE_SEND',
    'EXPENSE_VIEW',
    'EXPENSE_CREATE',
    'EXPENSE_MANAGE',
    'POLL_VOTE',
    'POLL_MANAGE',
    'CHECKLIST_VIEW',
    'CHECKLIST_ITEM_TOGGLE',
    'CHECKLIST_MANAGE',
    'CONVOY_VIEW',
    'CONVOY_TELEMETRY_BROADCAST',
    'CONVOY_MANAGE',
    'SOS_TRIGGER',
    'SOS_RESOLVE',
    'TIMELINE_MANAGE',
  ],
  CO_ORGANIZER: [
    'TRIP_VIEW',
    'TRIP_EDIT',
    'MEMBER_INVITE',
    'MEMBER_APPROVE',
    'CHAT_SEND',
    'VOICE_SEND',
    'EXPENSE_VIEW',
    'EXPENSE_CREATE',
    'POLL_VOTE',
    'POLL_MANAGE',
    'CHECKLIST_VIEW',
    'CHECKLIST_ITEM_TOGGLE',
    'CHECKLIST_MANAGE',
    'CONVOY_VIEW',
    'CONVOY_TELEMETRY_BROADCAST',
    'SOS_TRIGGER',
    'SOS_RESOLVE',
    'TIMELINE_MANAGE',
  ],
  DRIVER: [
    'TRIP_VIEW',
    'CHAT_SEND',
    'VOICE_SEND',
    'EXPENSE_VIEW',
    'EXPENSE_CREATE',
    'POLL_VOTE',
    'CHECKLIST_VIEW',
    'CHECKLIST_ITEM_TOGGLE',
    'CONVOY_VIEW',
    'CONVOY_TELEMETRY_BROADCAST',
    'SOS_TRIGGER',
  ],
  MEMBER: [
    'TRIP_VIEW',
    'CHAT_SEND',
    'VOICE_SEND',
    'EXPENSE_VIEW',
    'EXPENSE_CREATE',
    'POLL_VOTE',
    'CHECKLIST_VIEW',
    'CHECKLIST_ITEM_TOGGLE',
    'CONVOY_VIEW',
    'SOS_TRIGGER',
  ],
};
