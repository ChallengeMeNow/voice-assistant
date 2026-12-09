// Relé (Vercel): iba REST. Tento súbor nesmie importovať ioredis ani nič TCP:
// každá Vercel route, čo siahne po restBridge, by ho inak natiahla do bundlu.
import { Redis } from "@upstash/redis";
import { makeBridge, type Ops } from "./queue.js";
import type { BridgeStore } from "./types.js";

/** Bez automatickej deserializácie, aby LREM dostal presný reťazec. */
export function restBridge(url: string, token: string): BridgeStore {
  const r = new Redis({ url, token, automaticDeserialization: false });
  const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  const ops: Ops = {
    async lpush(key, val) {
      await r.lpush(key, val);
    },
    async lrange(key, a, b) {
      return (await r.lrange(key, a, b)).map(String);
    },
    async lrem(key, val) {
      return r.lrem(key, 0, val); // 0 = všetky kópie, pozri Ops.lrem v queue.ts
    },
    async set(key, val, ex) {
      await r.set(key, val, { ex });
    },
    async setnx(key, val, ex) {
      return (await r.set(key, val, { ex, nx: true })) === "OK";
    },
    async get(key) {
      return str(await r.get(key));
    },
    async getdel(key) {
      return str(await r.getdel(key));
    },
    async exists(key) {
      return (await r.exists(key)) > 0;
    },
    async del(key) {
      await r.del(key);
    },
  };
  return makeBridge(ops, "relay");
}
