/**
 * ============================================================================
 * TRIPS SERVICE - BACKWARD COMPATIBLE FACADE
 * ============================================================================
 * Decomposed from monolithic 2,189-line God file into focused sub-domain services:
 * - ./utils/tripMapper.js         - Data mapping & serialization
 * - ./utils/tripMedia.js          - Image upload & R2 storage management
 * - ./services/tripBooking.js     - Booking status evaluation & inventory snapshots
 * - ./services/tripCrud.js        - Core Trip CRUD
 * - ./services/tripMembership.js  - Member joins, leave, removals & join requests
 * - ./services/tripRoles.js       - Role assignment & ownership transfer
 * - ./services/tripDiscovery.js   - Public search, distance sorting & summary
 * - ./services/tripTelemetry.js   - GPS locations, distance & regroup analysis
 * - ./services/tripMeetingPoints.js- Meeting points & destination routes
 * - ./services/tripLifecycle.js   - Start, complete, cancel, attendance & recap
 * - ./services/tripSettings.js    - Access & feature visibility settings
 * ============================================================================
 */

export * from './utils/tripMapper.js';
export * from './utils/tripMedia.js';
export * from './services/tripBooking.service.js';
export * from './services/tripCrud.service.js';
export * from './services/tripMembership.service.js';
export * from './services/tripRoles.service.js';
export * from './services/tripDiscovery.service.js';
export * from './services/tripTelemetry.service.js';
export * from './services/tripMeetingPoints.service.js';
export * from './services/tripLifecycle.service.js';
export * from './services/tripSettings.service.js';
