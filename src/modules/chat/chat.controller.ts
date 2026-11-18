import type { FastifyRequest } from 'fastify';
import { requireUser } from '../../middleware/auth.js';
import { ChatMessageIn } from './chat.schema.js';
import { EditChatRequest } from '../../validators/schemas.js';
import * as cs from './chat.service.js';
import { assertCanAccessTripChat } from './chat.auth.js';

export async function sendMessageHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const access = await assertCanAccessTripChat(user.user_id, trip_id);
  const data = ChatMessageIn.parse(request.body);
  return cs.saveAndBroadcastChat(
    access.room_id,
    user,
    data.text ?? '',
    data.image ?? null,
    data.audio_b64 ?? undefined,
    data.audio_mime,
    data.audio_duration_ms ?? undefined,
    data.reply_to_id,
    data.reply_to_text,
    data.reply_to_user_name,
  );
}

export async function listMessagesHandler(request: FastifyRequest) {
  const { trip_id } = request.params as { trip_id: string };
  const user = requireUser(request);
  const access = await assertCanAccessTripChat(user.user_id, trip_id);
  const q = request.query as { limit?: string; before?: string };
  const limit = Math.max(1, Math.min(parseInt(q.limit ?? '25', 10) || 25, 100));
  return cs.listChatMessages(access.room_id, limit, q.before);
}

export async function editMessageHandler(request: FastifyRequest) {
  const { trip_id, msg_id } = request.params as { trip_id: string; msg_id: string };
  const user = requireUser(request);
  const access = await assertCanAccessTripChat(user.user_id, trip_id);
  const data = EditChatRequest.parse(request.body);
  return cs.editChatMessage(access.room_id, msg_id, user.user_id, data.text);
}

export async function deleteMessageHandler(request: FastifyRequest) {
  const { trip_id, msg_id } = request.params as { trip_id: string; msg_id: string };
  const user = requireUser(request);
  const access = await assertCanAccessTripChat(user.user_id, trip_id);
  return cs.deleteChatMessage(access.room_id, msg_id, user.user_id);
}
