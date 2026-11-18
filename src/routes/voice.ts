import type { FastifyInstance, FastifyRequest } from 'fastify';
import { VoiceIn } from '../validators/schemas.js';
import { authGuard, requireUser } from '../middleware/auth.js';
import { httpError } from '../utils/httpError.js';
import { assertApprovedTripAccess } from '../utils/tripAccess.js';
import * as vs from '../services/voiceService.js';

async function verifyMember(trip_id: string, user_id: string): Promise<void> {
  await assertApprovedTripAccess(trip_id, user_id);
}

/**
 * Voice endpoints — currently unregistered by the FastAPI router (voice notes
 * live on chat messages). Preserved here at parity for any callers that still
 * hit them. Mount via `voiceRoutes` in `app.ts` if you want them active.
 */
export default async function voiceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:trip_id/voice', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const q = request.query as { limit?: string; before_id?: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    const limit = Math.max(1, Math.min(parseInt(q.limit ?? '50', 10) || 50, 100));
    return vs.listClips(trip_id, limit, q.before_id ?? null);
  });

  app.post('/:trip_id/voice', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id } = request.params as { trip_id: string };
    const user = requireUser(request);
    await verifyMember(trip_id, user.user_id);
    const data = VoiceIn.parse(request.body);
    const [result, err] = await vs.createClip(trip_id, data, user);
    if (err || !result) throw httpError(400, err ?? 'Invalid clip');
    return result;
  });

  app.get('/:trip_id/voice/:voice_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id, voice_id } = request.params as { trip_id: string; voice_id: string };
    await verifyMember(trip_id, requireUser(request).user_id);
    const clip = await vs.getClip(trip_id, voice_id);
    if (!clip) throw httpError(404, 'Clip not found');
    return clip;
  });

  app.delete('/:trip_id/voice/:voice_id', { preHandler: authGuard }, async (request: FastifyRequest) => {
    const { trip_id, voice_id } = request.params as { trip_id: string; voice_id: string };
    const user = requireUser(request);
    await verifyMember(trip_id, user.user_id);
    const [result, err] = await vs.deleteClip(trip_id, voice_id, user);
    if (err || !result) {
      const low = (err ?? '').toLowerCase();
      throw httpError(low.includes('leader') || low.includes('owner') ? 403 : 404, err ?? 'Clip not found');
    }
    return result;
  });
}
