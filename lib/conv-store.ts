import { Redis } from "@upstash/redis";

export type Msg = { role: "user" | "assistant"; content: string };

export interface KV {
  get(key: string): Promise<Msg[] | null>;
  set(key: string, val: Msg[]): Promise<void>;
}

export class ConvStore {
  constructor(private kv: KV, private maxTurns = 20) {}

  private key(context: string): string {
    return `conv:${context}`;
  }

  async load(context: string): Promise<Msg[]> {
    return (await this.kv.get(this.key(context))) ?? [];
  }

  async append(context: string, user: Msg, assistant: Msg): Promise<void> {
    const prior = await this.load(context);
    const next = [...prior, user, assistant].slice(-this.maxTurns * 2);
    await this.kv.set(this.key(context), next);
  }
}

// Reálny adaptér (integrácia; @upstash/redis serializuje JSON automaticky).
export function redisKV(url: string, token: string): KV {
  const redis = new Redis({ url, token });
  return {
    async get(key) {
      return (await redis.get<Msg[]>(key)) ?? null;
    },
    async set(key, val) {
      await redis.set(key, val);
    },
  };
}
