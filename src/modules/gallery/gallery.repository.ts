import { prisma } from '../../shared/database/prisma.client.js';
import type { GalleryImage } from '@prisma/client';

export async function findTripMember(trip_id: string, user_id: string) {
  return prisma.tripMember.findUnique({ where: { trip_id_user_id: { trip_id, user_id } } });
}

export async function findTripById(trip_id: string) {
  let trip = await prisma.trip.findUnique({ where: { trip_id } });
  if (!trip) {
    trip = await prisma.trip.findFirst({ where: { slug: trip_id } });
  }
  return trip;
}

export async function createGalleryImage(data: any): Promise<GalleryImage> {
  return prisma.galleryImage.create({ data });
}

export async function findTripGalleryImages(trip_id: string): Promise<GalleryImage[]> {
  return prisma.galleryImage.findMany({
    where: { trip_id },
    orderBy: { created_at: 'desc' },
  });
}

export async function findRecentGalleryImages(trip_id: string, limit = 5): Promise<GalleryImage[]> {
  return prisma.galleryImage.findMany({
    where: { trip_id },
    orderBy: { created_at: 'desc' },
    take: limit,
  });
}

export async function findImageById(image_id: string): Promise<GalleryImage | null> {
  return prisma.galleryImage.findUnique({ where: { image_id } });
}

export async function updateImageCaption(image_id: string, caption: string): Promise<GalleryImage> {
  return prisma.galleryImage.update({ where: { image_id }, data: { caption } });
}

export async function deleteGalleryImage(image_id: string): Promise<void> {
  await prisma.galleryImage.delete({ where: { image_id } });
}

export async function findUserUploadedImages(uploaded_by: string): Promise<GalleryImage[]> {
  return prisma.galleryImage.findMany({
    where: { uploaded_by },
    orderBy: { created_at: 'desc' },
  });
}
