import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import {
  chatManager,
  tripManager,
  notifManager,
  bookingManager,
  eventInventoryManager,
  tripInventoryManager,
  agencyChatManager,
} from './manager.js';

const CHANNEL = 'ws:pubsub:events';

let subscriber: Redis | null = null;
let publisher: Redis | null = null;
let isPubSubActive = false;

export async function initWsPubSub(): Promise<void> {
  if (!env.REDIS_URL) {
    logger.info('[ws-pubsub] REDIS_URL not set — using local in-memory WebSocket fanout');
    return;
  }

  const redisOptions = {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: true,
    retryStrategy(times: number) {
      if (times > 1) return null; // Stop retrying after 1 attempt if Redis server is down
      return 200;
    },
  };

  try {
    const sub = new Redis(env.REDIS_URL, redisOptions);
    const pub = new Redis(env.REDIS_URL, redisOptions);

    sub.on('error', () => { });
    pub.on('error', () => { });

    await sub.connect();
    await pub.connect();

    await sub.subscribe(CHANNEL);
    subscriber = sub;
    publisher = pub;
    isPubSubActive = true;

    subscriber.on('message', (channel, rawMessage) => {
      if (channel !== CHANNEL) return;
      try {
        const payload = JSON.parse(rawMessage);
        const { target, id, message } = payload;

        switch (target) {
          case 'chat':
            chatManager.broadcastLocal(id, message);
            break;
          case 'agency_chat':
            agencyChatManager.broadcastLocal(id, message);
            break;
          case 'trip':
          case 'track':
            tripManager.broadcastLocal(id, message);
            break;
          case 'trip_inventory':
            tripInventoryManager.broadcastLocal(id, message);
            if (id !== 'all' && !message.suppress_aggregate) {
              tripInventoryManager.broadcastLocal('all', message);
            }
            break;
          case 'user':
            notifManager.sendToUserLocal(id, message);
            break;
          case 'booking':
            bookingManager.broadcastLocal(id, message);
            break;
          case 'event':
            eventInventoryManager.broadcastLocal(id, message);
            if (id !== 'all' && !message.suppress_aggregate) {
              eventInventoryManager.broadcastLocal('all', message);
            }
            break;
        }
      } catch (err) {
        logger.warn('[ws-pubsub] failed to parse message: ' + (err as Error).message);
      }
    });

    logger.info('[ws-pubsub] Redis Pub/Sub WebSocket adapter activated');
  } catch (err) {
    logger.warn('[ws-pubsub] Redis server not reachable — using local in-memory WebSocket fanout');
    isPubSubActive = false;
    if (subscriber) {
      subscriber.disconnect();
      subscriber = null;
    }
    if (publisher) {
      publisher.disconnect();
      publisher = null;
    }
  }
}

export async function publishWsEvent(
  target: 'chat' | 'agency_chat' | 'trip' | 'track' | 'user' | 'booking' | 'event' | 'trip_inventory',
  id: string,
  message: Record<string, unknown>
): Promise<void> {
  const versionedMessage = {
    version: 1,
    timestamp: new Date().toISOString(),
    ...message,
  };

  if (isPubSubActive && publisher) {
    try {
      await publisher.publish(
        CHANNEL,
        JSON.stringify({ target, id, message: versionedMessage })
      );
      return;
    } catch {
      isPubSubActive = false;
    }
  }

  // Fallback to direct local fanout if Pub/Sub is inactive or fails
  switch (target) {
    case 'chat':
      chatManager.broadcastLocal(id, versionedMessage);
      break;
    case 'agency_chat':
      agencyChatManager.broadcastLocal(id, versionedMessage);
      break;
    case 'trip':
    case 'track':
      tripManager.broadcastLocal(id, versionedMessage);
      break;
    case 'trip_inventory':
      tripInventoryManager.broadcastLocal(id, versionedMessage);
      if (id !== 'all' && !message.suppress_aggregate) {
        tripInventoryManager.broadcastLocal('all', versionedMessage);
      }
      break;
    case 'user':
      notifManager.sendToUserLocal(id, versionedMessage);
      break;
    case 'booking':
      bookingManager.broadcastLocal(id, versionedMessage);
      break;
    case 'event':
      eventInventoryManager.broadcastLocal(id, versionedMessage);
      if (id !== 'all' && !message.suppress_aggregate) {
        eventInventoryManager.broadcastLocal('all', versionedMessage);
      }
      break;
  }
}

export async function closeWsPubSub(): Promise<void> {
  isPubSubActive = false;
  if (subscriber) {
    await subscriber.unsubscribe(CHANNEL).catch(() => { });
    await subscriber.quit().catch(() => { });
    subscriber = null;
  }
  if (publisher) {
    await publisher.quit().catch(() => { });
    publisher = null;
  }
}
