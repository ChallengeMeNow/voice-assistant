import { Redis } from "@upstash/redis";

// Pripravená (nepotvrdená) chat odpoveď — drží presné id vlákna medzi ťahmi.
export interface PendingReply {
  accountKey: string;
  space: string; // resolved spaces/… id
  thread?: string; // spaces/…/threads/… alebo undefined (nová správa)
  text: string; // finálne telo (vrátane @mention prefixu)
}

export interface PendingStore {
  save(v: PendingReply): Promise<void>;
  load(): Promise<PendingReply | null>;
  clear(): Promise<void>;
}

const KEY = "chat:pending";

export function redisPending(url: string, token: string): PendingStore {
  const redis = new Redis({ url, token });
  return {
    async save(v) {
      await redis.set(KEY, v, { ex: 900 }); // 15 min TTL
    },
    async load() {
      return (await redis.get<PendingReply>(KEY)) ?? null;
    },
    async clear() {
      await redis.del(KEY);
    },
  };
}
