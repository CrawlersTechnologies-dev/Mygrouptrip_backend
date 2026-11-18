import type { ConvoyState } from '@prisma/client';

export interface LocationInput {
  lat: number;
  lng: number;
  speed_kmh?: number;
  heading_deg?: number;
}

export interface ReorderInput {
  order: string[];
}

export type Res<T> = [T | null, string | null];
