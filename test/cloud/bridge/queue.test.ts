import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  makeBridge,
  keyClaimed,
  CLAIM_MIN_TIMEOUT_MS,
  MAX_JOB_AGE_MS,
  POLL_MS,
  POLL_FAST_WINDOW_MS,
  POLL_SLOW_MS,
  type Ops,
  type Clock,
} from "../../../lib/bridge/queue.js";
import { restBridge } from "../../../lib/bridge/queue-rest.js";
import { tcpBridge } from "../../../lib/bridge/queue-tcp.js";
import type { BridgeStore } from "../../../lib/bridge/types.js";

// Fake blízky Redisu: TTL sa dodržiava (podľa fake hodín), SET NX, LREM s počtom 0 (všetky kópie),
// BRPOP naozaj blokuje do LPUSH (timeout je v teste skrátený na ~15 ms reálneho času).
function fakeRedis(clock: { now(): number }) {
  const lists = new Map<string, string[]>();
  const kv = new Map<string, { val: string; exp: number }>();
  const waiters: Array<{ key: string; resolve: (v: string | null) => void; timer: ReturnType<typeof setTimeout> }> = [];
  const brpopCalls: number[] = [];
  const live = (k: string) => {
    const e = kv.get(k);
    if (e && e.exp <= clock.now()) kv.delete(k);
    return kv.get(k);
  };
  const ops: Ops = {
    async lpush(k, v) {
      const w = waiters.findIndex((x) => x.key === k);
      if (w >= 0) {
        const [x] = waiters.splice(w, 1);
        clearTimeout(x.timer);
        x.resolve(v); // čakajúci BRPOP dostane položku priamo
        return;
      }
      lists.set(k, [v, ...(lists.get(k) ?? [])]);
    },
    async brpop(k, sec) {
      brpopCalls.push(sec);
      const l = lists.get(k) ?? [];
      if (l.length) return l.pop()!;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiters.splice(waiters.findIndex((x) => x.resolve === resolve), 1);
          resolve(null);
        }, 15);
        waiters.push({ key: k, resolve, timer });
      });
    },
    async lrange(k, a, b) { const l = lists.get(k) ?? []; return l.slice(a, b === -1 ? undefined : b + 1); },
    async lrem(k, v) {
      // reálne: count 0 = VŠETKY rovnaké položky (ops posiela 0, pozri Ops.lrem)
      const l = lists.get(k) ?? [];
      let n = 0;
      for (let i = l.length - 1; i >= 0; i--) {
        if (l[i] === v) {
          l.splice(i, 1);
          n++;
        }
      }
      return n;
    },
    async set(k, v, ex) { kv.set(k, { val: v, exp: clock.now() + ex * 1000 }); },
    async setnx(k, v, ex) {
      if (live(k)) return false;
      kv.set(k, { val: v, exp: clock.now() + ex * 1000 });
      return true;
    },
    async get(k) { return live(k)?.val ?? null; },
    async getdel(k) { const v = live(k)?.val ?? null; kv.delete(k); return v; },
    async exists(k) { return !!live(k); },
    async del(k) { kv.delete(k); },
  };
  return { ops, lists, brpopCalls };
}

function fakeClock() {
  let t = 1_000_000;
  const c: Clock & { advance(ms: number): void } = {
    now: () => t,
    sleep: async (ms) => { t += ms; },
    advance: (ms) => { t += ms; },
  };
  return c;
}

function pair() {
  const clock = fakeClock();
  const redis = fakeRedis(clock);
  return {
    clock,
    ...redis,
    relay: makeBridge(redis.ops, "relay", clock),
    daemon: makeBridge(redis.ops, "daemon", clock),
  };
}

const job = (id: string) => ({ id, context: "c", text: "ahoj " + id });

describe("front úloh", () => {
  it("claim vráti zaradenú úlohu a druhý claim už nič", async () => {
    const { relay, daemon } = pair();
    await relay.enqueue(job("1"));
    expect(await daemon.claim(1000)).toEqual(job("1"));
    expect(await daemon.claim(1000)).toBeNull();
  });

  it("úlohy sa vydávajú v poradí zaradenia", async () => {
    const { relay, daemon } = pair();
    await relay.enqueue(job("1"));
    await relay.enqueue(job("2"));
    expect((await daemon.claim(1000))?.id).toBe("1");
    expect((await daemon.claim(1000))?.id).toBe("2");
  });

  it("claim blokuje a prebudí sa, keď úloha príde", async () => {
    const { relay, daemon } = pair();
    const p = daemon.claim(1000);
    await new Promise((r) => setTimeout(r, 3));
    await relay.enqueue(job("1"));
    expect(await p).toEqual(job("1"));
  });

  it("výsledok sa páruje podľa id, nie poradia", async () => {
    const { relay, daemon } = pair();
    await daemon.putResult({ id: "b", reply: "B" });
    await daemon.putResult({ id: "a", reply: "A" });
    expect(await relay.takeResult("a", 1000)).toEqual({ id: "a", reply: "A" });
    expect(await relay.takeResult("b", 1000)).toEqual({ id: "b", reply: "B" });
    expect(await relay.takeResult("a", 0)).toBeNull();
  });

  it("takeResult vráti null po uplynutí čakania", async () => {
    const { relay } = pair();
    expect(await relay.takeResult("nic", 2000)).toBeNull();
  });

  it("takeResult počká na výsledok, ktorý príde počas čakania", async () => {
    const clock = fakeClock();
    const { ops } = fakeRedis(clock);
    const slow: Clock = {
      now: clock.now,
      sleep: async (ms) => {
        clock.advance(ms);
        await makeBridge(ops, "daemon", clock).putResult({ id: "x", reply: "X" });
      },
    };
    expect(await makeBridge(ops, "relay", slow).takeResult("x", 5000)).toEqual({ id: "x", reply: "X" });
  });

  // R38: odstupňované dopytovanie. Úvodné okno je tvrdá podmienka — bežný povel je hotový
  // do niekoľkých sekúnd a používateľ v aute vníma ako dlhé už 2–4 s.
  it("takeResult sa PRVÝCH 10 s pýta každých 500 ms, až potom redšie", async () => {
    const clock = fakeClock();
    const { ops } = fakeRedis(clock);
    const sleeps: number[] = [];
    const rec: Clock = {
      now: clock.now,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.advance(ms);
      },
    };
    // Hodnoty samé sú tvrdá podmienka (R38), nie len ich vzájomný vzťah: inak by sa dalo
    // úvodné okno zmenšiť na nulu a tento test by aj tak ostal zelený.
    expect(POLL_MS).toBe(500);
    expect(POLL_FAST_WINDOW_MS).toBeGreaterThanOrEqual(10_000);
    expect(POLL_SLOW_MS).toBeGreaterThan(POLL_MS);
    expect(await makeBridge(ops, "relay", rec).takeResult("x", 30_000)).toBeNull();
    const fastSteps = POLL_FAST_WINDOW_MS / POLL_MS; // 20 krokov po 500 ms
    expect(sleeps.slice(0, fastSteps)).toEqual(Array(fastSteps).fill(POLL_MS));
    // a po okne sa už nikdy nepýta tak husto
    expect([...new Set(sleeps.slice(fastSteps))]).toEqual([POLL_SLOW_MS]);
    expect(sleeps).toHaveLength(fastSteps + (30_000 - POLL_FAST_WINDOW_MS) / POLL_SLOW_MS);
  });

  it("odstupňovanie šetrí príkazy: 90 s čakania = 61 GETDEL namiesto 181", async () => {
    const clock = fakeClock();
    const { ops } = fakeRedis(clock);
    let getdels = 0;
    const counting: Ops = {
      ...ops,
      async getdel(k) {
        getdels++;
        return ops.getdel(k);
      },
    };
    const rec: Clock = { now: clock.now, sleep: async (ms) => clock.advance(ms) };
    expect(await makeBridge(counting, "relay", rec).takeResult("x", 90_000)).toBeNull();
    expect(getdels).toBe(61); // 21 v úvodnom okne + 40 po 2 s
  });

  it("výsledok v úvodnom okne dorazí do 500 ms, nie do 2 s", async () => {
    const clock = fakeClock();
    const { ops } = fakeRedis(clock);
    // výsledok sa objaví 1,2 s po štarte; hustý dopyt ho musí nájsť najneskôr v 1,5 s
    const t0 = clock.now();
    const rec: Clock = {
      now: clock.now,
      sleep: async (ms) => {
        clock.advance(ms);
        if (clock.now() - t0 >= 1_200) await makeBridge(ops, "daemon", clock).putResult({ id: "x", reply: "X" });
      },
    };
    expect(await makeBridge(ops, "relay", rec).takeResult("x", 90_000)).toEqual({ id: "x", reply: "X" });
    expect(clock.now() - t0).toBeLessThanOrEqual(1_500);
  });

  it("isMacAlive je true do 90 s od beat a potom false", async () => {
    const { relay, daemon } = pair();
    const t = 1_000_000;
    expect(await relay.isMacAlive(t)).toBe(false);
    await daemon.beat(t);
    expect(await relay.isMacAlive(t + 89_000)).toBe(true);
    expect(await relay.isMacAlive(t + 91_000)).toBe(false);
  });
});

describe("dropIfUnclaimed", () => {
  it("zahodí nepreberanú úlohu, prevzatú nie", async () => {
    const { relay, daemon, ops } = pair();
    await relay.enqueue(job("A"));
    expect(await ops.exists(keyClaimed("A"))).toBe(false);
    expect(await relay.dropIfUnclaimed("A")).toBe(true);
    expect(await daemon.claim(1000)).toBeNull();

    await relay.enqueue(job("B"));
    expect((await daemon.claim(1000))?.id).toBe("B");
    expect(await relay.dropIfUnclaimed("B")).toBe(false);
    expect(await ops.exists(keyClaimed("B"))).toBe(true);
  });

  it("zahodí iba tú úlohu, ostatné ostanú; neznáme id vráti false", async () => {
    const { relay, daemon, ops } = pair();
    await relay.enqueue(job("A"));
    await relay.enqueue(job("B"));
    expect(await relay.dropIfUnclaimed("B")).toBe(true);
    expect((await daemon.claim(1000))?.id).toBe("A");
    expect(await relay.dropIfUnclaimed("neexistuje")).toBe(false);
  });

  it("súbeh: démon vyberie úlohu medzi LRANGE a LREM, drop vráti false", async () => {
    const { relay, daemon, ops } = pair();
    await relay.enqueue(job("R"));
    let claimed: unknown = null;
    const racing: Ops = {
      ...ops,
      async lrange(k, a, b) {
        const snapshot = await ops.lrange(k, a, b);
        claimed = await daemon.claim(1000); // BRPOP vstúpi po LRANGE, pred LREM
        return snapshot;
      },
    };
    const racingRelay = makeBridge(racing, "relay");
    expect(await racingRelay.dropIfUnclaimed("R")).toBe(false);
    expect(claimed).toEqual(job("R"));
  });

  // R33: samotné odstránenie položky nie je dôkaz, že ju Mac nedostal — vo fronte môžu byť
  // duplikáty (retry POST v @upstash/redis). Preto je stráž na značke 'prevzaté'.
  it("odstránené a BEZ značky prevzatia -> true (cloud je bezpečný)", async () => {
    const { relay, ops } = pair();
    await relay.enqueue(job("U"));
    expect(await ops.exists(keyClaimed("U"))).toBe(false);
    expect(await relay.dropIfUnclaimed("U")).toBe(true);
  });

  it("odstránené, ale SO značkou prevzatia -> false (duplikát vo fronte nesmie pustiť cloud)", async () => {
    const { relay, daemon, ops, clock } = pair();
    const raw = JSON.stringify({ ...job("D2"), at: clock.now() });
    await ops.lpush("bridge:jobs", raw);
    await ops.lpush("bridge:jobs", raw); // duplikát zo zopakovaného LPUSH
    expect((await daemon.claim(1000))?.id).toBe("D2"); // kópiu 1 vykonáva démon (mail odišiel)
    // Pred R33 tu LREM zmazal kópiu 2, vrátil true a cloud by povel vykonal DRUHÝ RAZ.
    expect(await relay.dropIfUnclaimed("D2")).toBe(false);
  });

  it("LREM zmaže VŠETKY kópie, nielen jednu (inak by ju démon ešte vydal)", async () => {
    const { relay, daemon, ops, clock } = pair();
    const raw = JSON.stringify({ ...job("M"), at: clock.now() });
    await ops.lpush("bridge:jobs", raw);
    await ops.lpush("bridge:jobs", raw);
    expect(await relay.dropIfUnclaimed("M")).toBe(true); // nikto ju neprevzal
    expect(await daemon.claim(1000)).toBeNull(); // a už nie je čo vydať
  });

  it("duplicitná kópia vo fronte: značka je po prevzatí jednej kópie vidieť a druhú démon nevydá", async () => {
    const { relay, daemon, ops, clock } = pair();
    const raw = JSON.stringify({ ...job("D"), at: clock.now() });
    await ops.lpush("bridge:jobs", raw);
    await ops.lpush("bridge:jobs", raw); // duplikát obišiel enqueue
    expect((await daemon.claim(1000))?.id).toBe("D"); // jednu kópiu má démon
    // zostala druhá kópia: LREM ju zmaže (1 kus), ale značka už existuje
    expect(await ops.exists(keyClaimed("D"))).toBe(true);
    // démon druhú kópiu už nikdy nevydá
    expect(await daemon.claim(1000)).toBeNull();
  });
});

describe("jedno id sa vykoná najviac raz", () => {
  it("dva súbežné claim na jednu úlohu: jeden ju dostane, druhý nič", async () => {
    const { relay, daemon } = pair();
    await relay.enqueue(job("1"));
    const [a, b] = await Promise.all([daemon.claim(1000), daemon.claim(1000)]);
    expect([a, b].filter(Boolean)).toEqual([job("1")]);
  });

  it("enqueue rovnakého id dvakrát zaradí úlohu raz", async () => {
    const { relay, daemon, lists } = pair();
    await relay.enqueue(job("1"));
    await relay.enqueue(job("1"));
    expect(lists.get("bridge:jobs")).toHaveLength(1);
    expect((await daemon.claim(1000))?.id).toBe("1");
    expect(await daemon.claim(1000)).toBeNull();
  });

  it("duplikát, ktorý sa do frontu dostal mimo enqueue, claim zahodí (značka existuje)", async () => {
    const { daemon, ops, clock } = pair();
    const raw = JSON.stringify({ ...job("D"), at: clock.now() });
    await ops.lpush("bridge:jobs", raw);
    await ops.lpush("bridge:jobs", raw);
    const first = await daemon.claim(1000);
    const second = await daemon.claim(1000);
    expect(first?.id).toBe("D");
    expect(second).toBeNull();
  });
});

describe("čas: TTL, vek a hranica timeoutu", () => {
  it("značky claimed aj výsledok vypršia po 600 s", async () => {
    const { relay, daemon, clock, ops } = pair();
    await relay.enqueue(job("1"));
    await daemon.claim(1000);
    await daemon.putResult({ id: "1", reply: "x" });
    clock.advance(599_000);
    expect(await ops.exists(keyClaimed("1"))).toBe(true);
    clock.advance(2_000);
    expect(await ops.exists(keyClaimed("1"))).toBe(false);
    expect(await relay.takeResult("1", 0)).toBeNull();
  });

  it("úloha staršia ako strop sa zahodí, mladšia sa vydá", async () => {
    const { relay, daemon, clock, lists, ops } = pair();
    await relay.enqueue(job("old"));
    clock.advance(MAX_JOB_AGE_MS + 1000);
    await relay.enqueue(job("new"));
    expect((await daemon.claim(1000))?.id).toBe("new"); // old preskočená
    expect(lists.get("bridge:jobs")).toHaveLength(0); // a nezostala vo fronte
    expect(await ops.exists(keyClaimed("old"))).toBe(false); // nikdy sa neprevzala
  });

  it("úloha tesne pod stropom sa vydá", async () => {
    const { relay, daemon, clock } = pair();
    await relay.enqueue(job("ok"));
    clock.advance(MAX_JOB_AGE_MS - 1000);
    expect((await daemon.claim(1000))?.id).toBe("ok");
  });

  it("claim nikdy neblokuje kratšie než 60 s", async () => {
    const { daemon, brpopCalls } = pair();
    await daemon.claim(5000);
    await daemon.claim(1);
    expect(CLAIM_MIN_TIMEOUT_MS).toBe(60_000);
    expect(brpopCalls.every((s) => s >= 60)).toBe(true);
  });
});

describe("rozdelenie transportov", () => {
  const rej = async (f: () => Promise<unknown>) => {
    await expect(f()).rejects.toThrow(/nie je dostupná/);
  };

  it("relé (REST) nevie claim, putResult ani beat", async () => {
    const { relay } = pair();
    await rej(() => relay.claim(1000));
    await rej(() => relay.putResult({ id: "1", reply: "x" }));
    await rej(() => relay.beat(1));
  });

  it("démon (TCP) nevie enqueue, takeResult, dropIfUnclaimed, isMacAlive ani ukazovateľ", async () => {
    const { daemon } = pair();
    await rej(() => daemon.enqueue(job("1")));
    await rej(() => daemon.takeResult("1", 0));
    await rej(() => daemon.dropIfUnclaimed("1"));
    await rej(() => daemon.isMacAlive(1));
    await rej(() => daemon.putPending("auto", "1"));
    await rej(() => daemon.pendingId("auto"));
    await rej(() => daemon.clearPending("auto"));
  });

  it("reálne továrne držia to isté rozdelenie (bez sieťového spojenia)", async () => {
    const rest: BridgeStore = restBridge("https://example.invalid", "x");
    await expect(rest.claim(1)).rejects.toThrow(/nie je dostupná/);
    const tcp = tcpBridge("rediss://:x@127.0.0.1:1");
    try {
      await expect(tcp.enqueue(job("1"))).rejects.toThrow(/nie je dostupná/);
      await expect(tcp.isMacAlive(1)).rejects.toThrow(/nie je dostupná/);
    } finally {
      tcp.close();
    }
  });

  it("štrukturálne: ani queue.ts ani queue-rest.ts neimportujú ioredis", () => {
    for (const f of ["queue.ts", "queue-rest.ts"]) {
      const src = readFileSync(new URL(`../../../lib/bridge/${f}`, import.meta.url), "utf8");
      expect(src, f).not.toMatch(/from\s+["']ioredis["']/);
    }
  });
});

// R35: ukazovateľ na úlohu, ktorej odpoveď relé nestihlo prečítať.
describe("ukazovateľ na čakajúcu úlohu", () => {
  it("zapíše, prečíta bez mazania a zmaže sa zvlášť; neznámy kontext je null", async () => {
    const { relay } = pair();
    expect(await relay.pendingId("auto")).toBeNull();
    await relay.putPending("auto", "J1");
    expect(await relay.pendingId("auto")).toBe("J1"); // čítanie nemaže
    expect(await relay.pendingId("auto")).toBe("J1");
    await relay.clearPending("auto");
    expect(await relay.pendingId("auto")).toBeNull();
  });

  it("kontexty sa nemiešajú", async () => {
    const { relay } = pair();
    await relay.putPending("auto", "A");
    await relay.putPending("praca", "V");
    expect(await relay.pendingId("auto")).toBe("A");
    expect(await relay.pendingId("praca")).toBe("V");
  });

  it("vyprší s tým istým TTL ako výsledok (10 min)", async () => {
    const { relay, clock } = pair();
    await relay.putPending("auto", "J1");
    clock.advance(599_000);
    expect(await relay.pendingId("auto")).toBe("J1");
    clock.advance(2_000);
    expect(await relay.pendingId("auto")).toBeNull();
  });
});
