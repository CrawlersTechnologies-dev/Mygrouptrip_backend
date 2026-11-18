import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { prisma } from '../../shared/database/prisma.client.js';
import { httpError } from '../../utils/httpError.js';
import { EVIDENCE_STATES as E, PAYOUT_STATES as S, DEPARTURE_STATUSES, normalizeRole } from '../../utils/roles.js';
import { BusinessTeamService } from '../business/business-team.service.js';
import { sanitizeImageUpload } from '../../utils/media.js';
import { uploadPrivateBytes, resolveSecureUrl } from '../../utils/storage.js';

export class DepartureEvidenceService {
  static async access(departureId: string, userId: string) {
    const dep = await prisma.departure.findUnique({ where: { departure_id: departureId }, include: { tour: true } });
    if (!dep) throw httpError(404, 'Departure not found. Please refresh the departure list.');
    await BusinessTeamService.assertPermission(dep.tour.host_id, userId, 'DEPARTURE_OPERATE');
    return dep;
  }
  static async upload(departureId: string, userId: string, bytes: Buffer) {
    const dep = await this.access(departureId, userId);
    const image = await sanitizeImageUpload(bytes, 8 * 1024 * 1024);
    const key = `departure-evidence/${dep.tour.host_id}/${departureId}/${randomUUID()}.webp`;
    try { await uploadPrivateBytes(key, image.buffer, image.contentType); }
    catch { throw httpError(502, 'Evidence image could not be stored privately. Please try again.'); }
    return prisma.departureEvidenceAsset.create({ data: { departure_id: departureId, host_id: dep.tour.host_id, uploaded_by: userId, storage_key: key }, select: { asset_id: true } });
  }
  static async submit(departureId: string, userId: string, body: unknown) {
    const dep = await this.access(departureId, userId);
    const parsed = z.object({ revision: z.number().int().min(0), photos: z.array(z.string().min(1)).min(1).max(10), notes: z.string().trim().min(10).max(3000) }).strict().safeParse(body);
    if (!parsed.success) throw httpError(400, 'Provide 1–10 uploaded evidence photos, a note of at least 10 characters and the current revision.');
    if (normalizeRole(dep.status) !== DEPARTURE_STATUSES.COMPLETED || !dep.completed_at || dep.end_date > new Date()) throw httpError(409, 'Evidence for payment clearance requires a recorded completed departure after its scheduled end.');
    const ids = [...new Set(parsed.data.photos)];
    const assets = await prisma.departureEvidenceAsset.findMany({ where: { asset_id: { in: ids }, host_id: dep.tour.host_id, departure_id: departureId } });
    if (assets.length !== ids.length || assets.some(asset => asset.created_at < dep.start_date)) throw httpError(400, 'Use photos uploaded for this departure during or after its travel dates.');
    // The manifest comes from the server, never an untrusted operator URL.
    const items = await prisma.bookingItem.findMany({ where: { departure_id: departureId }, include: { booking: { include: { tickets: true } } } });
    const manifest = items.map(item => ({ booking_reference: item.booking.booking_reference, seats: item.quantity, status: item.booking.status,
      travelers: item.booking.tickets.map(ticket => ticket.attendee_name) }));
    const key = `departure-evidence/${dep.tour.host_id}/${departureId}/manifest-${randomUUID()}.json`;
    try { await uploadPrivateBytes(key, Buffer.from(JSON.stringify(manifest)), 'application/json'); }
    catch { throw httpError(502, 'The private passenger manifest could not be generated. Please try again.'); }
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;
      const plan = await tx.departurePayoutPlan.findUnique({ where: { departure_id: departureId }, include: { stages: true } });
      if (plan?.stages.some(stage => stage.dispatched_at && stage.stage.endsWith('POST_DEPARTURE'))) throw httpError(409, 'Evidence is locked because the final payout has been submitted. Contact finance for corrections.');
      const current = await tx.departureEvidence.findUnique({ where: { departure_id: departureId } });
      if ((current?.revision || 0) !== parsed.data.revision) throw httpError(409, 'Evidence changed in another session. Refresh before submitting.');
      return tx.departureEvidence.upsert({ where: { departure_id: departureId }, create: { departure_id: departureId, host_id: dep.tour.host_id, submitted_by: userId,
        photos: ids, notes: parsed.data.notes, manifest_url: key, revision: 1 }, update: { photos: ids, notes: parsed.data.notes, manifest_url: key,
        revision: parsed.data.revision + 1, status: E.PENDING, reviewed_at: null, reviewed_by: null, rejection_reason: null } });
    });
  }
  static async view(departureId: string) {
    const evidence = await prisma.departureEvidence.findUnique({ where: { departure_id: departureId } });
    if (!evidence) return null;
    const assets = await prisma.departureEvidenceAsset.findMany({ where: { asset_id: { in: evidence.photos }, host_id: evidence.host_id, departure_id: departureId } });
    return { ...evidence, photos: await Promise.all(assets.map(async asset => ({ asset_id: asset.asset_id, url: await resolveSecureUrl(asset.storage_key, [evidence.host_id]) }))),
      manifest_url: evidence.manifest_url ? await resolveSecureUrl(evidence.manifest_url, [evidence.host_id]) : null };
  }
  static async review(departureId: string, body: unknown, adminId: string) {
    const parsed = z.object({ revision: z.number().int().nonnegative(), approved: z.boolean(), reason: z.string().trim().min(5).max(500) }).strict().safeParse(body);
    if (!parsed.success) throw httpError(400, 'Review the current evidence revision and provide an approval decision and reason.');
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT departure_id FROM departures WHERE departure_id = ${departureId} FOR UPDATE`;
      const evidence = await tx.departureEvidence.findUnique({ where: { departure_id: departureId } });
      if (!evidence || evidence.revision !== parsed.data.revision) throw httpError(409, 'Evidence is missing or changed. Refresh before reviewing.');
      if (parsed.data.approved) {
        const departure = await tx.departure.findUniqueOrThrow({ where: { departure_id: departureId } });
        const count = await tx.departureEvidenceAsset.count({ where: { asset_id: { in: evidence.photos }, host_id: evidence.host_id, departure_id: departureId } });
        if (normalizeRole(departure.status) !== DEPARTURE_STATUSES.COMPLETED || !departure.completed_at || departure.end_date > new Date() || !evidence.manifest_url || count < 1 || count !== evidence.photos.length) {
          throw httpError(409, 'Evidence cannot be approved without recorded completion, owned photos and a server manifest.');
        }
      }
      const plan = await tx.departurePayoutPlan.findUnique({ where: { departure_id: departureId }, include: { stages: true } });
      if (plan?.stages.some(stage => stage.dispatched_at && stage.stage.endsWith('POST_DEPARTURE'))) throw httpError(409, 'The final transfer is already submitted. Use reconciliation instead.');
      const updated = await tx.departureEvidence.update({ where: { evidence_id: evidence.evidence_id }, data: { status: parsed.data.approved ? E.APPROVED : E.REJECTED,
        reviewed_by: adminId, reviewed_at: new Date(), revision: evidence.revision + 1, rejection_reason: parsed.data.approved ? null : parsed.data.reason } });
      await tx.adminAuditLog.create({ data: { admin_id: adminId, action: 'REVIEW_DEPARTURE_EVIDENCE', target_type: 'DEPARTURE', target_id: departureId,
        details: JSON.stringify({ reason: parsed.data.reason, status: updated.status, revision: updated.revision }) } });
      return updated;
    });
  }
}
