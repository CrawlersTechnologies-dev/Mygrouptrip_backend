import type { ChatMessage } from '@prisma/client';

export interface ChatMessageInput {
  text?: string;
  image?: string | null;
  audio_b64?: string | null;
  audio_mime?: string;
  audio_duration_ms?: number | null;
  reply_to_id?: string | null;
  reply_to_text?: string | null;
  reply_to_user_name?: string | null;
}

export type Res<T> = [T | null, string | null];
