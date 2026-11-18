import type { SosEvent } from '@prisma/client';

export interface SOSInput {
  emergency_type: 'police' | 'hospital' | 'fire' | 'breakdown' | 'medical' | 'other';
  lat: number;
  lng: number;
  note?: string;
}

export interface NearbyInput {
  emergency_type: string;
  lat: number;
  lng: number;
  radius_m?: number;
}

export type Res<T> = [T | null, string | null];
