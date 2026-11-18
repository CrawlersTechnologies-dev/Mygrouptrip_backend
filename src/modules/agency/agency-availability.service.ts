import { prisma } from '../../shared/database/prisma.client.js';

export const RESERVED_USERNAMES = new Set([
  'admin',
  'administrator',
  'agency',
  'agencies',
  'api',
  'app',
  'auth',
  'billing',
  'blog',
  'careers',
  'checkout',
  'contact',
  'dashboard',
  'dev',
  'developer',
  'docs',
  'explore',
  'feed',
  'help',
  'home',
  'host',
  'hosts',
  'info',
  'internal',
  'jobs',
  'legal',
  'login',
  'logout',
  'manage',
  'marketplace',
  'mygrouptrip',
  'notification',
  'notifications',
  'operator',
  'operators',
  'partner',
  'partners',
  'payment',
  'payments',
  'payout',
  'payouts',
  'privacy',
  'profile',
  'register',
  'root',
  'security',
  'settings',
  'signin',
  'signup',
  'status',
  'support',
  'terms',
  'tour',
  'tours',
  'trip',
  'trips',
  'user',
  'users',
  'webhook',
  'webhooks',
]);

export interface UsernameCheckResult {
  available: boolean;
  username: string;
  reason?: 'USERNAME_EMPTY' | 'USERNAME_INVALID' | 'USERNAME_RESERVED' | 'USERNAME_TAKEN';
  message?: string;
}

export interface BrandNameCheckResult {
  available: boolean;
  brandName: string;
  isDuplicate: boolean;
  reason?: 'BRAND_EMPTY' | 'BRAND_DUPLICATE';
  message?: string;
}

export class AgencyAvailabilityService {
  /**
   * Normalizes a raw username:
   * - Strips leading '@'
   * - Trims whitespace
   * - Converts to lowercase
   */
  static normalizeUsername(raw: string): string {
    return (raw || '').trim().replace(/^@+/, '').toLowerCase();
  }

  /**
   * Normalizes a brand name:
   * - Trims leading/trailing whitespace
   * - Collapses multiple spaces into single space
   * - Converts to lowercase
   */
  static normalizeBrandName(raw: string): string {
    return (raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  /**
   * Validates username availability against format, reserved list, and database uniqueness.
   */
  static async checkUsername(rawUsername: string, excludeHostId?: string): Promise<UsernameCheckResult> {
    const normalized = this.normalizeUsername(rawUsername);

    if (!normalized) {
      return {
        available: false,
        username: normalized,
        reason: 'USERNAME_EMPTY',
        message: 'Username is required.',
      };
    }

    // Format: 3 to 30 characters, alphanumeric, hyphens, and underscores
    const formatRegex = /^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/;
    if (normalized.length < 3 || normalized.length > 30 || !formatRegex.test(normalized)) {
      return {
        available: false,
        username: normalized,
        reason: 'USERNAME_INVALID',
        message: 'Username must be 3–30 characters using lowercase letters, numbers, hyphens, or underscores, and cannot start or end with a symbol.',
      };
    }

    if (RESERVED_USERNAMES.has(normalized)) {
      return {
        available: false,
        username: normalized,
        reason: 'USERNAME_RESERVED',
        message: "This username isn't available. Try another username.",
      };
    }

    // Check database uniqueness against HostProfile slug
    const existing = await prisma.hostProfile.findFirst({
      where: {
        slug: { equals: normalized, mode: 'insensitive' },
        ...(excludeHostId ? { NOT: { host_id: excludeHostId } } : {}),
      },
      select: { host_id: true },
    }).catch(() => null);

    if (existing) {
      return {
        available: false,
        username: normalized,
        reason: 'USERNAME_TAKEN',
        message: "This username isn't available. Try another username.",
      };
    }

    return {
      available: true,
      username: normalized,
      message: `@${normalized} is available!`,
    };
  }

  /**
   * Validates brand name duplicate check against all active, pending, and approved partners.
   */
  static async checkBrandName(rawBrandName: string, excludeHostId?: string): Promise<BrandNameCheckResult> {
    const trimmedDisplay = (rawBrandName || '').replace(/\s+/g, ' ').trim();
    const normalized = this.normalizeBrandName(rawBrandName);

    if (!normalized) {
      return {
        available: false,
        brandName: trimmedDisplay,
        isDuplicate: false,
        reason: 'BRAND_EMPTY',
        message: 'Brand name is required.',
      };
    }

    // Check all existing partner/business profiles with non-empty display_name
    const existingProfiles = await prisma.hostProfile.findMany({
      where: {
        display_name: { not: '' },
        ...(excludeHostId ? { NOT: { host_id: excludeHostId } } : {}),
      },
      select: { host_id: true, display_name: true },
    }).catch(() => []);

    const isDuplicate = existingProfiles.some((p) => {
      const existingNormalized = this.normalizeBrandName(p.display_name || '');
      return existingNormalized === normalized;
    });

    if (isDuplicate) {
      return {
        available: false,
        brandName: trimmedDisplay,
        isDuplicate: true,
        reason: 'BRAND_DUPLICATE',
        message:
          'This brand name is already registered on MyGroupTrip. If this is your business, sign in to the existing partner account or contact MyGroupTrip support for access.',
      };
    }

    return {
      available: true,
      brandName: trimmedDisplay,
      isDuplicate: false,
      message: 'Brand name is available!',
    };
  }
}
