import type { WebSocket } from '@fastify/websocket';

type Message = Record<string, unknown>;

function safeSend(ws: WebSocket, data: string): boolean {
  try {
    ws.send(data);
    return true;
  } catch {
    return false;
  }
}

async function fanout(targets: Set<WebSocket>, message: Message): Promise<WebSocket[]> {
  if (targets.size === 0) return [];
  const payload = JSON.stringify(message);
  const dead: WebSocket[] = [];
  await Promise.all(
    Array.from(targets).map(async (ws) => {
      if (!safeSend(ws, payload)) dead.push(ws);
    }),
  );
  return dead;
}

const socketOwners = new WeakMap<WebSocket, string>();
const MEMBERSHIP_REVOKED_EVENTS = new Set(['member_removed', 'member_left']);

export class RoomManager {
  rooms = new Map<string, Set<WebSocket>>();

  add(roomId: string, ws: WebSocket, userId?: string): void {
    let set = this.rooms.get(roomId);
    if (!set) {
      set = new Set();
      this.rooms.set(roomId, set);
    }
    set.add(ws);
    if (userId) socketOwners.set(ws, userId);
  }

  evictUser(roomId: string, userId: string): void {
    const set = this.rooms.get(roomId);
    if (!set) return;
    for (const ws of Array.from(set)) {
      if (socketOwners.get(ws) !== userId) continue;
      this.remove(roomId, ws);
      try {
        ws.close(4403, 'Trip membership revoked');
      } catch {
        /* ignore */
      }
    }
  }

  remove(roomId: string, ws: WebSocket): void {
    const set = this.rooms.get(roomId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) this.rooms.delete(roomId);
  }

  async broadcastLocal(roomId: string, message: Message): Promise<void> {
    const set = this.rooms.get(roomId);
    if (!set) return;
    const dead = await fanout(set, message);
    for (const ws of dead) this.remove(roomId, ws);
    if (MEMBERSHIP_REVOKED_EVENTS.has(String(message.type))) {
      const revokedUserId = (message.data as { user_id?: unknown } | undefined)?.user_id;
      if (typeof revokedUserId === 'string') this.evictUser(roomId, revokedUserId);
    }
  }

  async broadcast(roomId: string, message: Message): Promise<void> {
    return this.broadcastLocal(roomId, message);
  }
}

export class UserChannelManager {
  channels = new Map<string, Set<WebSocket>>();

  add(userId: string, ws: WebSocket): void {
    let set = this.channels.get(userId);
    if (!set) {
      set = new Set();
      this.channels.set(userId, set);
    }
    set.add(ws);
  }

  remove(userId: string, ws: WebSocket): void {
    const set = this.channels.get(userId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) this.channels.delete(userId);
  }

  async sendToUserLocal(userId: string, message: Message): Promise<void> {
    const set = this.channels.get(userId);
    if (!set) return;
    const dead = await fanout(set, message);
    for (const ws of dead) this.remove(userId, ws);
  }

  async sendToUser(userId: string, message: Message): Promise<void> {
    return this.sendToUserLocal(userId, message);
  }
}

// Singletons — chat room, unified trip room, user notifications, event booking status, real-time event inventory, real-time trip inventory, agency live chat
export const chatManager = new RoomManager();
export const tripManager = new RoomManager();
export const trackManager = tripManager;
export const notifManager = new UserChannelManager();
export const bookingManager = new RoomManager();
export const eventInventoryManager = new RoomManager();
export const tripInventoryManager = new RoomManager();
export const agencyChatManager = new RoomManager();
