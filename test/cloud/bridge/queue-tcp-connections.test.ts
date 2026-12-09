import { describe, it, expect } from "vitest";
import { tcpBridge, type RedisFactory } from "../../../lib/bridge/queue-tcp.js";
import { KEY_BEAT, keyClaimed } from "../../../lib/bridge/queue.js";

// Atrapa ioredis: zaznamená, aký príkaz išiel na ktorú instanciu. Žiadna sieť.
function fakeFactory() {
  const instances: {
    opts: Record<string, unknown>;
    cmds: string[];
    closed: boolean;
    resolveBrpop?: (v: [string, string] | null) => void;
    r: unknown;
  }[] = [];
  const factory = ((_url: string, opts: Record<string, unknown>) => {
    const inst = { opts, cmds: [] as string[], closed: false, r: undefined as unknown } as (typeof instances)[number];
    const guard = () => {
      if (inst.closed) throw new Error("Connection is closed.");
    };
    inst.r = {
      on: () => {},
      disconnect: () => {
        inst.closed = true;
      },
      brpop: (key: string) =>
        new Promise((res) => {
          inst.cmds.push(`brpop ${key}`);
          inst.resolveBrpop = res;
        }),
      set: async (key: string, ..._rest: unknown[]) => {
        guard();
        inst.cmds.push(`set ${key}`);
        return "OK";
      },
      lpush: async () => 1,
      lrange: async () => [],
      lrem: async () => 0,
      get: async () => null,
      getdel: async () => null,
      exists: async () => 0,
    };
    instances.push(inst);
    return inst.r;
  }) as unknown as RedisFactory;
  return { factory, instances };
}

describe("tcpBridge: rozdelenie spojení (R26)", () => {
  it("heartbeat ide na iné spojenie než BRPOP (a to s ohraničeným časom príkazu)", async () => {
    const { factory, instances } = fakeFactory();
    const b = tcpBridge("rediss://x", undefined, factory);
    expect(instances).toHaveLength(2); // [0] = heartbeat, [1] = blokujúce (BRPOP)
    void b.claim(60_000); // BRPOP visí na spojení 0
    await b.beat(123);
    expect(instances[1].cmds).toEqual(["brpop bridge:jobs"]);
    expect(instances[0].cmds).toEqual([`set ${KEY_BEAT}`]);
    expect(instances[1].opts.maxRetriesPerRequest).toBeNull();
    expect(instances[0].opts.commandTimeout).toBeGreaterThan(0);
    b.close();
  });

  it("opustený claim po reset() dobehne na STAROM spojení, nie na novom (žiadna tichá strata)", async () => {
    const { factory, instances } = fakeFactory();
    const b = tcpBridge("rediss://x", undefined, factory);
    const abandoned = b.claim(60_000).catch((e: Error) => e);
    b.reset();
    expect(instances).toHaveLength(3); // nové blokujúce spojenie [2]
    // BRPOP starého spojenia sa dokončí s úlohou až teraz (po strope démona)
    instances[1].resolveBrpop?.(["bridge:jobs", JSON.stringify({ id: "J", context: "c", text: "t", at: Date.now() })]);
    const res = await abandoned;
    // SET NX značky 'prevzaté' mal ísť na staré (zatvorené) spojenie a zlyhať; na novom nič nie je
    expect(res).toBeInstanceOf(Error);
    expect(instances[2].cmds.some((c) => c.includes(keyClaimed("J")))).toBe(false);
    expect(instances[2].cmds).toEqual([]);
    b.close();
  });

  it("po reset() nové volania idú na nové spojenie", async () => {
    const { factory, instances } = fakeFactory();
    const b = tcpBridge("rediss://x", undefined, factory);
    b.reset();
    void b.claim(60_000);
    expect(instances[2].cmds).toEqual(["brpop bridge:jobs"]);
    expect(instances[1].cmds).toEqual([]);
    b.close();
  });
});
