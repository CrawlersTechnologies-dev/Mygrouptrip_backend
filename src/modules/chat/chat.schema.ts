import { z } from 'zod';

export const ChatMessageIn = z.object({
  text: z.string().optional().default(''),
  image: z.string().nullable().optional(),
  audio_b64: z.string().nullable().optional(),
  audio_mime: z.string().optional().default('audio/webm'),
  audio_duration_ms: z.number().int().nullable().optional(),
  reply_to_id: z.string().nullable().optional(),
  reply_to_text: z.string().nullable().optional(),
  reply_to_user_name: z.string().nullable().optional(),
});
