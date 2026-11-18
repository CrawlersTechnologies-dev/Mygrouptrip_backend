import type { GalleryImage } from '@prisma/client';

export interface CaptionUpdateInput {
  caption: string;
}

export type Res<T> = [T | null, string | null];
