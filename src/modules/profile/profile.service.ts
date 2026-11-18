import { isConfigured, uploadBytes, getUrl, generateStorageKey } from '../../utils/storage.js';
import { sanitizeImageUpload } from '../../utils/media.js';
import * as repo from './profile.repository.js';
import { isAdminRole, isOperableHostStatus } from '../../utils/roles.js';

export function stripUser(u: Record<string, unknown>, hostProfile?: Record<string, unknown> | null): Record<string, unknown> {
  const out = { ...u };
  delete out.password_hash;
  if (out.created_at instanceof Date) out.created_at = (out.created_at as Date).toISOString();

  const rawHf = (out.hidden_features as Record<string, unknown>) || {};
  const hiddenList = Array.isArray(rawHf) ? rawHf : ((rawHf.hidden as string[]) || []);
  const bio = (typeof rawHf.bio === 'string' ? rawHf.bio : '') || ((out.host_profile as any)?.bio as string) || ((hostProfile?.bio as string) || '');
  const location = (typeof rawHf.location === 'string' ? rawHf.location : '') || (out.city ? `${out.city}${out.country ? ', ' + out.country : ''}` : '');
  const travelStyle = Array.isArray(rawHf.travel_style) ? rawHf.travel_style : (typeof rawHf.travel_style === 'string' ? [rawHf.travel_style] : []);

  const isHostApproved = isOperableHostStatus((out.host_profile as any)?.status) || isOperableHostStatus(hostProfile?.status as string | null | undefined);

  const isAdmin = isAdminRole(out.role as string | null | undefined);
  const isVerified = Boolean(isAdmin || isHostApproved || rawHf.is_verified || out.email_verified);

  out.bio = bio;
  out.location = location;
  out.travel_style = travelStyle;
  out.hidden_features = hiddenList;
  out.is_verified = isVerified;
  out.is_verified_host = Boolean(isHostApproved);
  return out;
}

export async function processAvatarUpload(user_id: string, pictureUrl: string, log?: any): Promise<string> {
  if (typeof pictureUrl === 'string' && pictureUrl.startsWith('data:')) {
    const matches = pictureUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (matches && matches.length === 3) {
      // Content-sniff + re-encode to a bounded WebP. Invalid/non-raster images
      // throw here instead of being persisted, so a raw attacker-controlled
      // data URL is never stored or served.
      const raw = Buffer.from(matches[2], 'base64');
      const { buffer, contentType, ext } = await sanitizeImageUpload(raw);
      const key = generateStorageKey('avatars', user_id, ext);

      if (isConfigured()) {
        try {
          await uploadBytes(key, buffer, contentType);
          const r2Url = await getUrl(key);
          if (log?.info) log.info({ key, url: r2Url }, '[AVATAR_R2] Successfully uploaded profile avatar to Cloudflare R2');
          return r2Url;
        } catch (err) {
          if (log?.warn) log.warn({ err, key }, '[AVATAR_R2] Failed to upload avatar to R2, falling back to data URL');
        }
      }

      // No storage configured: return the sanitised WebP as a data URL rather
      // than the raw user-supplied payload.
      return `data:${contentType};base64,${buffer.toString('base64')}`;
    }
  }
  return pictureUrl;
}
