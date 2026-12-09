import { describe, it, expect, vi } from "vitest";
import { resolve, isAbsolute } from "node:path";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import {
  makeDaemon,
  runLoop,
  backoffMs,
  emptyToolsetMessage,
  outcomeToReply,
  describeDrop,
  startupProblem,
  SHUTDOWN_REPLY,
  REPO_ROOT,
  trackedSpawn,
  type Runner,
} from "../../mac/daemon.js";
import type { BridgeStore, Job } from "../../lib/bridge/types.js";
import type { RunOutcome } from "../../mac/claude-runner.js";
import { makeBridge, type DropInfo, type Ops } from "../../lib/bridge/queue.js";
import { loadCloudConfig } from "../../lib/config.js";

function fakeStore(jobs: Job[] = []) {
  const beats: number[] = [];
  const results: { id: string; reply: string }[] = [];
  const store = {
    beat: vi.fn(async (n: number) => void beats.push(n)),
    claim: vi.fn(async () => jobs.shift() ?? null),
    putResult: vi.fn(async (r: { id: string; reply: string }) => void results.push(r)),
  } as unknown as BridgeStore;
  return { store, beats, results };
}
const runnerOf = (o: RunOutcome | (() => never)): Runner & { run: ReturnType<typeof vi.fn> } => ({
  run: vi.fn(async () => (typeof o === "function" ? o() : o)),
});
const jobA: Job = { id: "A", context: "auto", text: "čo mám v mailoch" };

describe("makeDaemon.tick", () => {
  it("tick zapíše heartbeat aj keď nie je práca", async () => {
    const { store, beats, results } = fakeStore();
    const runner = runnerOf({ kind: "ok", reply: "x" });
    await makeDaemon({ store, runner, now: () => 1234 }).tick();
    expect(beats).toEqual([1234]);
    expect(runner.run).not.toHaveBeenCalled();
    expect(results).toEqual([]);
  });

  it("vykonanú úlohu uloží ako výsledok s rovnakým id", async () => {
    const { store, results } = fakeStore([jobA]);
    await makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: "Máš 3 maily." }), now: () => 1 }).tick();
    expect(results).toEqual([{ id: "A", reply: "Máš 3 maily." }]);
  });

  it("pri auth-expired uloží zrozumiteľnú slovenskú hlášku, nie technickú", async () => {
    const { store, results } = fakeStore([jobA]);
    await makeDaemon({ store, runner: runnerOf({ kind: "auth-expired" }), now: () => 1, log: () => {} }).tick();
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe("A");
    expect(results[0].reply).toContain("prihlás");
    expect(results[0].reply).not.toContain("OAuth");
  });

  it("chybu nástroja vo vnútri ok odpovede prenesie doslova (invalid_grant sa nezakryje)", async () => {
    const text = "Chyba nástroja mail_unread: invalid_grant";
    const { store, results } = fakeStore([jobA]);
    await makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: text }), now: () => 1 }).tick();
    expect(results[0].reply).toBe(text);
  });

  it("chyba runnera sa uloží ako výsledok (relé nečaká nadarmo) a obsahuje detail", async () => {
    const { store, results } = fakeStore([jobA]);
    const log = vi.fn();
    await makeDaemon({ store, runner: runnerOf({ kind: "error", detail: "Časový limit" }), now: () => 1, log }).tick();
    expect(results[0].id).toBe("A");
    expect(results[0].reply).toContain("Časový limit");
    expect(log).toHaveBeenCalled();
  });

  it("výnimka z runnera sa zmení na výsledok s chybou, tick nevyhodí", async () => {
    const { store, results } = fakeStore([jobA]);
    const runner = runnerOf((() => {
      throw new Error("boom");
    }) as () => never);
    await makeDaemon({ store, runner, now: () => 1, log: () => {} }).tick();
    expect(results[0].reply).toContain("boom");
  });

  it("runner dostane cwd = koreň repa (nie process.cwd) a prompt s textom úlohy", async () => {
    const { store } = fakeStore([jobA]);
    const runner = runnerOf({ kind: "ok", reply: "x" });
    await makeDaemon({ store, runner, now: () => 1 }).tick();
    const [prompt, cwd] = runner.run.mock.calls[0];
    expect(cwd).toBe(REPO_ROOT);
    expect(isAbsolute(cwd)).toBe(true);
    expect(prompt).toContain("čo mám v mailoch");
  });

  it("jedna úloha naraz: tick spracuje práve jednu úlohu", async () => {
    const { store, results } = fakeStore([jobA, { id: "B", context: "auto", text: "b" }]);
    await makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: "x" }), now: () => 1 }).tick();
    expect(results.map((r) => r.id)).toEqual(["A"]);
  });
});

describe("heartbeat", () => {
  it("zapíše až po uplynutí intervalu od posledného zápisu", async () => {
    const { store, beats } = fakeStore();
    let t = 0;
    const d = makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: "" }), now: () => t, heartbeatIntervalMs: 30_000 });
    await d.heartbeat(); // t=0: prvý zápis
    t = 10_000;
    await d.heartbeat(); // príliš skoro
    t = 30_000;
    await d.heartbeat();
    expect(beats).toEqual([0, 30_000]);
  });

  // F6: tick býval nepodmienený zápis -> popri časovači 3–4 zápisy za 60 s namiesto 2
  it("tick po nedávnom zápise časovača heartbeat nezapíše (hradený, nie nepodmienený)", async () => {
    const { store, beats } = fakeStore();
    let t = 0;
    const d = makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: "" }), now: () => t });
    await d.heartbeat(); // časovač v T=0
    t = 10_000;
    await d.tick(); // 10 s po zápise: nesmie zapísať
    expect(beats).toEqual([0]);
    t = 31_000;
    await d.tick(); // interval uplynul: zapíše
    expect(beats).toEqual([0, 31_000]);
  });

  it("nečinný cyklus: zápisy iba každých 30 s, tick po návrate z claim nezapíše navyše", async () => {
    const { store, beats } = fakeStore();
    let t = 0;
    const d = makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: "" }), now: () => t });
    await d.tick(); // T=0, potom claim blokuje 60 s
    t = 30_000;
    await d.heartbeat();
    t = 60_000;
    await d.heartbeat(); // 30 s od posledného zápisu -> zapíše
    t = 60_001;
    await d.tick(); // návrat z claim: čerstvý zápis už je -> nezapíše
    expect(beats).toEqual([0, 30_000, 60_000]);
  });

  it("tick tiež počíta ako zápis, takže časovač hneď po ňom nezapíše znova", async () => {
    const { store, beats } = fakeStore();
    let t = 5000;
    const d = makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: "" }), now: () => t });
    await d.tick();
    t = 6000;
    await d.heartbeat();
    expect(beats).toEqual([5000]);
  });
});

describe("runLoop", () => {
  it("prežije výnimku z tick, zaloguje ju a pokračuje s odstupom", async () => {
    let n = 0;
    const log = vi.fn();
    const sleeps: number[] = [];
    await runLoop({
      tick: async () => {
        n++;
        if (n === 1) throw new Error("sieť padla");
      },
      sleep: async (ms) => void sleeps.push(ms),
      shouldStop: () => n >= 2,
      log,
    });
    expect(n).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("sieť padla");
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(0);
  });

  it("pri opakovanom zlyhaní odstup rastie a je zastropovaný; po úspechu sa vynuluje", async () => {
    let n = 0;
    const sleeps: number[] = [];
    await runLoop({
      tick: async () => {
        n++;
        if (n <= 12 || n === 14) throw new Error("x");
      },
      sleep: async (ms) => void sleeps.push(ms),
      shouldStop: () => n >= 14,
      log: () => {},
    });
    expect(sleeps[0]).toBe(backoffMs(1));
    expect(sleeps[1]).toBeGreaterThan(sleeps[0]);
    expect(Math.max(...sleeps)).toBe(60_000);
    expect(sleeps).toHaveLength(13);
  });

  it("po úspešnom ticku sa počítadlo zlyhaní vynuluje", async () => {
    let n = 0;
    const sleeps: number[] = [];
    await runLoop({
      tick: async () => {
        n++;
        if (n === 1 || n === 3) throw new Error("x");
      },
      sleep: async (ms) => void sleeps.push(ms),
      shouldStop: () => n >= 3,
      log: () => {},
    });
    expect(sleeps).toEqual([backoffMs(1), backoffMs(1)]);
  });
});

describe("štart bez nástrojov", () => {
  const cfg = loadCloudConfig({ WEBHOOK_SECRET: "0123456789abcdef0123", ANTHROPIC_API_KEY: "sk-test" });

  it("pri 0 nástrojoch vráti slovenskú hlášku s názvami chýbajúcich prístupov", () => {
    const msg = emptyToolsetMessage(cfg, () => []);
    expect(msg).toContain("nenabehne");
    for (const k of ["MAIL_ACCOUNTS", "CHAT_ACCOUNTS", "TODOIST_API_TOKEN", "GITHUB_TOKEN"]) expect(msg).toContain(k);
  });

  it("skutočný buildToolset s prázdnou konfiguráciou dá 0 nástrojov, takže démon odmietne nabehnúť", () => {
    expect(emptyToolsetMessage(cfg)).not.toBeNull();
  });

  it("aspoň jeden nástroj = bez hlášky", () => {
    expect(emptyToolsetMessage(cfg, () => [{}])).toBeNull();
  });
});

describe("REPO_ROOT", () => {
  it("je absolútna cesta ku koreňu repa (obsahuje mac/mcp.json), nezávisle od process.cwd", () => {
    const prev = process.cwd();
    process.chdir("/");
    try {
      expect(isAbsolute(REPO_ROOT)).toBe(true);
      expect(existsSync(resolve(REPO_ROOT, "mac", "mcp.json"))).toBe(true);
      expect(existsSync(resolve(REPO_ROOT, "package.json"))).toBe(true);
    } finally {
      process.chdir(prev);
    }
  });
});

describe("pomocné preklady", () => {
  it("outcomeToReply: limit-reached má vlastnú ľudskú vetu", () => {
    const r = outcomeToReply({ kind: "limit-reached" });
    expect(r).toContain("limit");
    expect(r).not.toContain("kódom");
  });

  it("outcomeToReply: vyhodí markdown (*, #, backtick), ktorý by syntéza reči vyslovila", () => {
    expect(outcomeToReply({ kind: "ok", reply: "## Mail\n**Peter** poslal `faktúru`" })).toBe(" Mail\nPeter poslal faktúru");
  });

  it("outcomeToReply: ok doslova, error s detailom", () => {
    expect(outcomeToReply({ kind: "ok", reply: "ahoj" })).toBe("ahoj");
    expect(outcomeToReply({ kind: "error", detail: "d" })).toContain("d");
  });
});

describe("zahodenie úlohy v claim je pozorovateľné", () => {
  it("stará úloha vyvolá onDrop s vekom, nevráti sa ako 'prázdny front'", async () => {
    // Minimálny in-memory Ops: jedna zastaraná úloha a potom prázdny front.
    const list: string[] = [JSON.stringify({ id: "S", context: "auto", text: "t", at: 1000 })];
    const ops: Ops = {
      lpush: async () => {},
      brpop: async () => list.pop() ?? null,
      lrange: async () => [],
      lrem: async () => 0,
      set: async () => {},
      setnx: async () => true,
      get: async () => null,
      getdel: async () => null,
      exists: async () => false,
      del: async () => {},
    };
    const drops: DropInfo[] = [];
    const bridge = makeBridge(ops, "daemon", { now: () => 1000 + 200_000, sleep: async () => {} }, (d) => drops.push(d));
    expect(await bridge.claim(60_000)).toBeNull();
    expect(drops).toEqual([{ reason: "stale", id: "S", ageMs: 200_000 }]);
  });
});

describe("trackedSpawn", () => {
  it("killAll zabije bežiace dieťa a po jeho skončení ho už nedrží", () => {
    const kills: string[] = [];
    const ee = new EventEmitter();
    // pid nedáme, aby sa nesiahalo na skutočné procesy; použije sa child.kill
    const child = {
      stdout: null,
      stderr: null,
      on: (ev: string, cb: (...a: never[]) => void) => ee.on(ev, cb as never),
      kill: (sig?: NodeJS.Signals) => (kills.push(String(sig)), true),
    };
    const t = trackedSpawn((() => child) as never);
    t.spawn("claude", [], {} as never);
    expect(t.count).toBe(1);
    t.killAll();
    expect(kills).toEqual(["SIGKILL"]);
    ee.emit("close", null, "SIGKILL");
    expect(t.count).toBe(0);
    t.killAll();
    expect(kills).toHaveLength(1);
  });
});

describe("describeDrop", () => {
  it("stale: obsahuje vek, limit aj zmienku o možnom rozchode hodín", () => {
    const t = describeDrop({ reason: "stale", id: "S", ageMs: 200_000 });
    expect(t).toContain("200 s");
    expect(t).toContain("120 s");
    expect(t).toContain("hodiny");
    expect(t).toContain("ZAHODENÁ");
  });
  it("ostatné dôvody majú vlastný text", () => {
    expect(describeDrop({ reason: "duplicate", id: "D" })).toContain("duplikát");
    expect(describeDrop({ reason: "no-timestamp", id: "N" })).toContain("časová značka");
    expect(describeDrop({ reason: "malformed" })).toContain("poškodená");
  });
});

describe("startupProblem", () => {
  const base = { UPSTASH_REDIS_TCP_URL: "rediss://x", WEBHOOK_SECRET: "0123456789abcdef0123" };
  it("chýbajúci TCP URL: slovenská hláška s názvom premennej", () => {
    expect(startupProblem({ WEBHOOK_SECRET: base.WEBHOOK_SECRET })).toContain("UPSTASH_REDIS_TCP_URL");
  });
  it("chýbajúci WEBHOOK_SECRET: hláška, nie výnimka", () => {
    const m = startupProblem({ UPSTASH_REDIS_TCP_URL: "rediss://x" });
    expect(m).toContain("nenabehne");
    expect(m).toContain("WEBHOOK_SECRET");
  });
  it("pokazený JSON v MAIL_ACCOUNTS: hláška s názvom premennej, nie výnimka", () => {
    const m = startupProblem({ ...base, MAIL_ACCOUNTS: "{nie json", TODOIST_API_TOKEN: "" });
    expect(m).toContain("nenabehne");
    expect(m).toContain("MAIL_ACCOUNTS");
  });
  it("prázdna sada: hláška; platná: null", () => {
    expect(startupProblem(base)).toContain("sada nástrojov je prázdna");
    expect(startupProblem(base, () => [{}])).toBeNull();
  });
});

describe("watchdog a vypínanie", () => {
  it("visiaci claim: tick sa vráti po strope, zaloguje 'VISÍ', obnoví spojenie; potom beží ďalej a ohlási obnovu", async () => {
    vi.useFakeTimers();
    try {
      const results: { id: string; reply: string }[] = [];
      let hang = true;
      const store = {
        beat: vi.fn(async () => {}),
        claim: vi.fn(() => (hang ? new Promise<Job | null>(() => {}) : Promise.resolve(jobA as Job | null))),
        putResult: vi.fn(async (r: { id: string; reply: string }) => void results.push(r)),
      } as unknown as BridgeStore;
      const log = vi.fn();
      const reset = vi.fn();
      const d = makeDaemon({
        store,
        runner: runnerOf({ kind: "ok", reply: "ok" }),
        now: () => Date.now(),
        log,
        resetConnection: reset,
      });
      const p = d.tick();
      await vi.advanceTimersByTimeAsync(90_000);
      await p; // vrátil sa, hoci claim nikdy neskončil
      expect(reset).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.some((c) => String(c[0]).includes("VISÍ"))).toBe(true);
      hang = false;
      await d.tick();
      expect(results).toEqual([{ id: "A", reply: "ok" }]);
      expect(log.mock.calls.some((c) => String(c[0]).includes("obnovené"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("zlyhanie heartbeatu v ticku nezastaví preberanie úloh", async () => {
    const { store, results } = fakeStore([jobA]);
    (store.beat as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("beat padol"));
    const log = vi.fn();
    await makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: "x" }), now: () => 1, log }).tick();
    expect(results).toHaveLength(1);
    expect(log.mock.calls[0][0]).toContain("beat padol");
  });

  it("pri vypínaní sa zabitý povel uloží ako zrozumiteľná správa o reštarte, nie 'kód null'", async () => {
    const { store, results } = fakeStore([jobA]);
    await makeDaemon({
      store,
      runner: runnerOf({ kind: "error", detail: "claude skončil s kódom null: bez výstupu" }),
      now: () => 1,
      log: () => {},
      isStopping: () => true,
    }).tick();
    expect(results[0].reply).toBe(SHUTDOWN_REPLY);
    expect(results[0].reply).not.toContain("null");
  });
});

describe("beat pod stropom", () => {
  it("visiaci beat: tick to zaloguje, ide ďalej na claim, a časovačový heartbeat sa neodstaví natrvalo", async () => {
    vi.useFakeTimers();
    try {
      let hang = true;
      const beats: number[] = [];
      const store = {
        beat: vi.fn((n: number) => (hang ? new Promise<void>(() => {}) : Promise.resolve(void beats.push(n)))),
        claim: vi.fn(async () => null),
        putResult: vi.fn(async () => {}),
      } as unknown as BridgeStore;
      const log = vi.fn();
      let t = 0;
      const d = makeDaemon({ store, runner: runnerOf({ kind: "ok", reply: "" }), now: () => t, log });
      const p = d.tick();
      await vi.advanceTimersByTimeAsync(15_000);
      await p;
      expect(store.claim).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.some((c) => String(c[0]).includes("heartbeat"))).toBe(true);
      // časovač: prvý pokus visí a zlyhá po strope, ďalší sa smie pokúsiť (beating sa zhodilo)
      const h = d.heartbeat().catch(() => {});
      await vi.advanceTimersByTimeAsync(15_000);
      await h;
      hang = false;
      t = 60_000;
      await d.heartbeat();
      expect(beats).toEqual([60_000]);
    } finally {
      vi.useRealTimers();
    }
  });
});
