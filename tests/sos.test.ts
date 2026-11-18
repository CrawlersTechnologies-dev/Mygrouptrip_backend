import { describe, it, expect, vi } from 'vitest';
import { SOSIn, NearbyIn } from '../src/modules/sos/sos.schema.js';
import {
  triggerSos,
  listSos,
  resolveSos,
  nearbyEmergencyPlaces,
} from '../src/modules/sos/sos.service.js';
import * as repo from '../src/modules/sos/sos.repository.js';
import { trackManager, notifManager } from '../src/websocket/manager.js';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/shared/database/prisma.client.js';

describe('SOS Module Comprehensive Traceability & Verification', () => {
  // --------------------------------------------------------------------------
  // 1. Schema Validation Tests
  // --------------------------------------------------------------------------
  it('[SOS-VAL-01] validates SOS trigger and nearby places search schemas', () => {
    // Valid SOS input
    const validSos = SOSIn.parse({
      emergency_type: 'medical',
      lat: 12.9716,
      lng: 77.5946,
      note: 'Need urgent first aid kit at checkpoint 2',
    });
    expect(validSos.emergency_type).toBe('medical');
    expect(validSos.lat).toBe(12.9716);

    // Invalid emergency type
    expect(() => SOSIn.parse({
      emergency_type: 'unknown_type' as any,
      lat: 12.9716,
      lng: 77.5946,
    })).toThrow();

    // Valid nearby places input
    const validNearby = NearbyIn.parse({
      emergency_type: 'hospital',
      lat: 12.9716,
      lng: 77.5946,
      radius_m: 10000,
    });
    expect(validNearby.radius_m).toBe(10000);
  });

  // --------------------------------------------------------------------------
  // 2. SOS Triggering, Fanout & Notification Flow
  // --------------------------------------------------------------------------
  it('[SOS-SRV-01] triggers SOS alert, broadcasts real-time events, and dispatches member alerts', async () => {
    let savedEvent: any = null;

    const createSosSpy = vi.spyOn(repo, 'createSOSEvent').mockImplementation(async (data: any) => {
      savedEvent = {
        ...data,
        status: 'active',
        resolved_at: null,
        resolved_by: null,
        created_at: new Date('2026-08-27T14:00:00Z'),
      };
      return savedEvent;
    });

    const findMembersSpy = vi.spyOn(repo, 'findTripMembers').mockResolvedValue([
      { user_id: 'usr_sos_victim', name: 'Victim', role: 'MEMBER', trip_id: 'trip_sos_1' },
      { user_id: 'usr_sos_rescuer', name: 'Rescuer', role: 'LEADER', trip_id: 'trip_sos_1' },
    ] as any);

    const trackBroadcastSpy = vi.spyOn(trackManager, 'broadcast').mockResolvedValue(undefined as any);
    const notifSendSpy = vi.spyOn(notifManager, 'sendToUser').mockResolvedValue(undefined as any);

    if (prisma.tripActivity) {
      vi.spyOn(prisma.tripActivity, 'create').mockResolvedValue({} as any);
    }
    if (prisma.notification) {
      vi.spyOn(prisma.notification, 'create').mockResolvedValue({} as any);
    }

    try {
      const userVictim = {
        user_id: 'usr_sos_victim',
        name: 'Victim',
        role: 'user',
        email: 'victim@example.com',
      } as any;

      const [res, err] = await triggerSos('trip_sos_1', userVictim, {
        emergency_type: 'medical',
        lat: 12.9716,
        lng: 77.5946,
        note: 'Severe ankle sprain',
      });

      expect(err).toBeNull();
      expect(res?.status).toBe('active');
      expect(res?.emergency_type).toBe('medical');
      expect(trackBroadcastSpy).toHaveBeenCalledWith('trip_sos_1', expect.objectContaining({ type: 'sos' }));
      expect(notifSendSpy).toHaveBeenCalledWith('usr_sos_rescuer', expect.objectContaining({ type: 'sos_alert' }));
    } finally {
      createSosSpy.mockRestore();
      findMembersSpy.mockRestore();
      trackBroadcastSpy.mockRestore();
      notifSendSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 3. SOS Query & Resolution
  // --------------------------------------------------------------------------
  it('[SOS-SRV-02] lists trip SOS events and resolves active emergency with audit trail', async () => {
    let mockSosEvent: any = {
      sos_id: 'sos_active_1',
      trip_id: 'trip_sos_res',
      user_id: 'usr_victim',
      user_name: 'Victim',
      emergency_type: 'vehicle_breakdown',
      lat: 12.9716,
      lng: 77.5946,
      note: 'Puncture',
      status: 'active',
      resolved_at: null,
      resolved_by: null,
      created_at: new Date('2026-08-27T10:00:00Z'),
    };

    const findSosListSpy = vi.spyOn(repo, 'findTripSOSEvents').mockResolvedValue([mockSosEvent]);
    const findSosByIdSpy = vi.spyOn(repo, 'findSOSById').mockResolvedValue(mockSosEvent);
    const resolveSosSpy = vi.spyOn(repo, 'resolveSOSEvent').mockImplementation(async (_id: string, resolved_by: string) => {
      mockSosEvent = { ...mockSosEvent, status: 'resolved', resolved_at: new Date(), resolved_by };
      return mockSosEvent;
    });

    const trackBroadcastSpy = vi.spyOn(trackManager, 'broadcast').mockResolvedValue(undefined as any);

    try {
      // 1. List active SOS events
      const list = await listSos('trip_sos_res');
      expect(list).toHaveLength(1);
      expect(list[0].sos_id).toBe('sos_active_1');

      // 2. Resolve SOS event
      const rescuerUser = {
        user_id: 'usr_mechanic_lead',
        name: 'Mechanic Lead',
        role: 'user',
        email: 'lead@example.com',
      } as any;

      const [resResolve, errResolve] = await resolveSos('trip_sos_res', 'sos_active_1', rescuerUser);
      expect(errResolve).toBeNull();
      expect(resResolve?.status).toBe('resolved');
      expect(resResolve?.resolved_by).toBe('usr_mechanic_lead');
      expect(trackBroadcastSpy).toHaveBeenCalledWith('trip_sos_res', expect.objectContaining({ type: 'sos_resolved' }));
    } finally {
      findSosListSpy.mockRestore();
      findSosByIdSpy.mockRestore();
      resolveSosSpy.mockRestore();
      trackBroadcastSpy.mockRestore();
    }
  });

  // --------------------------------------------------------------------------
  // 4. Fastify Route & Guard Verification
  // --------------------------------------------------------------------------
  it('[SOS-RTE-01] enforces authentication guards across all SOS endpoints', async () => {
    const app = await buildApp();

    // 1. POST /api/trips/:trip_id/sos without auth -> 401
    const resPost = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/sos',
      payload: { emergency_type: 'medical', lat: 12.0, lng: 77.0 },
    });
    expect(resPost.statusCode).toBe(401);

    // 2. GET /api/trips/:trip_id/sos without auth -> 401
    const resGet = await app.inject({
      method: 'GET',
      url: '/api/trips/trip_1/sos',
    });
    expect(resGet.statusCode).toBe(401);

    // 3. POST /api/trips/:trip_id/sos/sos_1/resolve without auth -> 401
    const resResolve = await app.inject({
      method: 'POST',
      url: '/api/trips/trip_1/sos/sos_1/resolve',
    });
    expect(resResolve.statusCode).toBe(401);
  });
});
