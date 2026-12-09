// Démon na Macu: berie úlohy z frontu (Upstash, blokujúci BRPOP), spúšťa na ne Claude Code
// (`claude -p` pod predplatným) a ukladá výsledky. Jedna úloha naraz (záruka at-most-once).
// Smerovanie v relé a nasadenie cez launchd sú samostatné úlohy; tu nie sú.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HEARTBEAT_INTERVAL_MS, type BridgeStore } from "../lib/bridge/types.js";
import { CLAIM_MIN_TIMEOUT_MS, type DropInfo } from "../lib/bridge/queue.js";
import { tcpBridge } from "../lib/bridge/queue-tcp.js";
import { loadCloudConfig, type CloudConfig } from "../lib/config.js";
import { spawn as nodeSpawn } from "node:child_process";
import { makeClaudeRunner, type ChildLike, type RunOutcome, type SpawnFn } from "./claude-runner.js";
import { buildToolset } from "./mcp-server.js";

/**
 * Koreň repa odvodený z polohy TOHTO súboru, nie z process.cwd().
 * Claude Code rieši relatívnu cestu `mac/mcp-server.ts` z mac/mcp.json voči cwd procesu,
 * a launchd spúšťa démona s nepredvídateľným cwd. Zlý cwd = server sa nenájde a povely by
 * ticho bežali bez nástrojov.
 */
export const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

export const AUTH_EXPIRED_REPLY =
  "Claude Code na Macu má vypršané prihlásenie. Prihlás sa v termináli na Macu príkazom claude a povedz povel znova.";

export const LIMIT_REACHED_REPLY =
  "Na Macu je vyčerpaný limit predplatného Claude, takže povel sa nevybavil. Skús to neskôr, keď sa limit obnoví.";

export interface Runner {
  run(prompt: string, cwd: string): Promise<RunOutcome>;
}

export interface DaemonDeps {
  store: BridgeStore;
  runner: Runner;
  now: () => number;
  /** Koreň repa pre runner; v testoch sa dá prepísať. */
  cwd?: string;
  log?: (line: string) => void;
  claimTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  /** Zahodí visiace spojenie s frontom a otvorí nové (tcpBridge.reset). */
  resetConnection?: () => void;
  /** True po SIGTERM/SIGINT: zabitie potomka je úmyselné, nie chyba povelu. */
  isStopping?: () => boolean;
  /** Strop na dokončenie jedného claim/putResult; default claimTimeoutMs + 30 s. */
  ceilingMs?: number;
}

/** Strop na jeden zápis heartbeatu: commandTimeout 10 s v queue-tcp.ts + rezerva. */
const BEAT_CEILING_MS = 15_000;

export const SHUTDOWN_REPLY =
  "Mac sa práve reštartuje alebo vypína, preto sa povel nedokončil. Povedz ho prosím znova.";

/**
 * Tvrdý strop na volanie, ktoré by mohlo visieť. Pri odpojenej sieti ioredis (maxRetriesPerRequest:
 * null) príkaz nikdy neodmietne, takže bez stropu by sa tick nevrátil a slučka by bez jediného
 * riadku logu stála. Pôvodný sľub sa po strope odpíše (jeho neskoršie zlyhanie sa zahltí).
 */
export function withCeiling<T>(p: Promise<T>, ms: number): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve({ timedOut: true }), ms);
    p.then(
      (value) => {
        clearTimeout(t);
        resolve({ timedOut: false, value });
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
    p.catch(() => {}); // po strope už nikto nepočúva; bez toho by neskoré zlyhanie bolo unhandled
  });
}

/** Preklad výsledku runnera na text pre používateľa. Odpoveď nástroja (aj chybová) ide doslova. */
export function outcomeToReply(o: RunOutcome): string {
  switch (o.kind) {
    case "ok":
      // Text ide priamo do syntézy reči: `*`, `#` a backtick by sa vyslovili ako znaky. Pravidlo
      // „bez markdownu" je v prompte (poslušnosť modelu), toto je deterministická poistka.
      return o.reply.replace(/[*#`]/g, "");
    case "auth-expired":
      return AUTH_EXPIRED_REPLY;
    case "limit-reached":
      return LIMIT_REACHED_REPLY;
    case "error":
      return `Mac nedokázal povel vybaviť: ${o.detail}`;
  }
}

export function makeDaemon(deps: DaemonDeps): {
  tick(): Promise<void>;
  heartbeat(): Promise<void>;
  readonly busy: boolean;
} {
  const log = deps.log ?? ((l: string) => console.error(l));
  const cwd = deps.cwd ?? REPO_ROOT;
  const claimTimeoutMs = deps.claimTimeoutMs ?? CLAIM_MIN_TIMEOUT_MS;
  const interval = deps.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  let lastBeat = Number.NEGATIVE_INFINITY;
  let beating = false;
  let busy = false;
  let hung = false;
  // Strop = najdlhšie legitímne čakanie claim (BRPOP 60 s + réžia zahadzovania úloh) + 30 s rezerva:
  // dosť na pomalú sieť, a zároveň hang sa prejaví do ~90 s, nie nikdy.
  const ceilingMs = deps.ceilingMs ?? claimTimeoutMs + 30_000;

  async function beatNow(): Promise<void> {
    const t = deps.now();
    // Pod stropom: viazať sa len na commandTimeout v queue-tcp.ts by bolo krehké. Visiaci beat by
    // inak zastavil tick pred claim (watchdog by mlčal) a natrvalo vypol `beating` časovača.
    const r = await withCeiling(deps.store.beat(t), BEAT_CEILING_MS);
    if (r.timedOut) throw new Error(`heartbeat sa nevrátil do ${Math.round(BEAT_CEILING_MS / 1000)} s`);
    lastBeat = t;
  }

  async function heartbeat(): Promise<void> {
    if (beating || deps.now() - lastBeat < interval) return;
    beating = true;
    try {
      await beatNow();
    } finally {
      beating = false;
    }
  }

  return {
    get busy() {
      return busy;
    },

    /** Zapíše heartbeat, len ak od posledného uplynul interval a nebeží iný zápis (časovač aj tick). */
    heartbeat,

    async tick() {
      // Zlyhanie heartbeatu nesmie zastaviť preberanie úloh; zalogujeme ho a ideme ďalej.
      // Hradený `heartbeat()`, nie `beatNow()`: nepodmienený zápis by popri časovači dával
      // 3–4 zápisy za 60 s namiesto 2 (F6).
      try {
        await heartbeat();
      } catch (e) {
        log(`[daemon] heartbeat zlyhal: ${e instanceof Error ? e.message : String(e)}`);
      }
      const got = await withCeiling(deps.store.claim(claimTimeoutMs), ceilingMs);
      if (got.timedOut) {
        // Rozlíšiteľné od 'nič neprišlo': tam sa claim vráti s null po ~60 s.
        hung = true;
        log(
          `[daemon] spojenie s frontom VISÍ: claim sa nevrátil ani po ${Math.round(ceilingMs / 1000)} s ` +
            `(čakaný max ${Math.round(claimTimeoutMs / 1000)} s). Pravdepodobne výpadok siete; obnovujem spojenie.`,
        );
        deps.resetConnection?.();
        return;
      }
      if (hung) {
        hung = false;
        log("[daemon] spojenie s frontom obnovené.");
      }
      const job = got.value;
      if (!job) return;
      busy = true;
      try {
        let outcome: RunOutcome;
        try {
          outcome = await deps.runner.run(job.text, cwd);
        } catch (e) {
          outcome = { kind: "error", detail: e instanceof Error ? e.message : String(e) };
        }
        if (outcome.kind !== "ok") log(`[daemon] úloha ${job.id}: ${outcome.kind === "error" ? outcome.detail : outcome.kind}`);
        // Potomka sme zabili my pri vypínaní: povedať to zrozumiteľne, nie 'skončil s kódom null'.
        const reply =
          outcome.kind !== "ok" && deps.isStopping?.() ? SHUTDOWN_REPLY : outcomeToReply(outcome);
        // Výsledok sa nesmie stratiť na visiacom spojení: dva pokusy, medzi nimi nové spojenie.
        for (let attempt = 1; attempt <= 2; attempt++) {
          const put = await withCeiling(deps.store.putResult({ id: job.id, reply }), ceilingMs);
          if (!put.timedOut) break;
          log(`[daemon] spojenie s frontom VISÍ pri ukladaní výsledku úlohy ${job.id} (pokus ${attempt}/2).`);
          deps.resetConnection?.();
          if (attempt === 2) log(`[daemon] výsledok úlohy ${job.id} sa NEPODARILO uložiť.`);
        }
      } finally {
        busy = false;
      }
    },
  };
}

/** Odstup po sebe idúcich zlyhaní: 2 s, 4 s, ... najviac 60 s. */
export function backoffMs(failures: number): number {
  return Math.min(60_000, 1000 * 2 ** Math.max(0, failures - 1) * 2);
}

export interface LoopDeps {
  tick(): Promise<void>;
  sleep(ms: number): Promise<void>;
  shouldStop(): boolean;
  log(line: string): void;
}

/** Hlavná slučka: výnimka z tick sa zaloguje a slučka pokračuje s rastúcim odstupom. */
export async function runLoop(d: LoopDeps): Promise<void> {
  let failures = 0;
  while (!d.shouldStop()) {
    try {
      await d.tick();
      failures = 0;
    } catch (e) {
      failures++;
      const wait = backoffMs(failures);
      d.log(`[daemon] chyba (${failures}. po sebe): ${e instanceof Error ? e.message : String(e)}; ďalší pokus o ${Math.round(wait / 1000)} s`);
      await d.sleep(wait);
    }
  }
}

/** Text hlášky, keď démon nemá žiadne nástroje; null = je ich aspoň jeden. */
// Kontrola konfigurácie pri štarte: povolenie nevratných nástrojov si vyžiadame výslovne
// (buildToolset je inak fail-closed); sada sa tu iba počíta, nespúšťa sa.
const checkToolset = (c: CloudConfig) => buildToolset(c, { confirmed: true });

export function emptyToolsetMessage(cfg: CloudConfig, build: (c: CloudConfig) => unknown[] = checkToolset): string | null {
  if (build(cfg).length > 0) return null;
  return [
    "Démon nenabehne: sada nástrojov je prázdna, Claude Code by odpovedal bez prístupu k čomukoľvek.",
    "Chýbajú prístupy v .env v koreni repa (aspoň jeden musí byť nastavený):",
    "  - MAIL_ACCOUNTS (+ GMAIL_OAUTH_* alebo GOOGLE_SA_KEY): mail a kalendár",
    "  - CHAT_ACCOUNTS + UPSTASH_REDIS_REST_URL/TOKEN: Google Chat",
    "  - TODOIST_API_TOKEN: Todoist",
    "  - GITHUB_TOKEN: GitHub",
  ].join("\n");
}

/** Kontrola pred štartom; vráti slovenskú hlášku (nie stack trace), alebo null keď je všetko v poriadku. */
export function startupProblem(env: NodeJS.ProcessEnv, build: (c: CloudConfig) => unknown[] = checkToolset): string | null {
  if (!env.UPSTASH_REDIS_TCP_URL) {
    return "Démon nenabehne: chýba UPSTASH_REDIS_TCP_URL (rediss://…, patrí do .env na Macu).";
  }
  let cfg: CloudConfig;
  try {
    cfg = loadCloudConfig({ ...env, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY || "nepouziva-sa-na-macu" });
  } catch (e) {
    return `Démon nenabehne: chybná konfigurácia v .env: ${e instanceof Error ? e.message : String(e)}`;
  }
  try {
    return emptyToolsetMessage(cfg, build);
  } catch (e) {
    return `Démon nenabehne: nástroje sa nepodarilo zložiť (${e instanceof Error ? e.message : String(e)}). Skontroluj, že MAIL_ACCOUNTS a CHAT_ACCOUNTS sú platný JSON.`;
  }
}

/**
 * Obal na spawn, ktorý si pamätá bežiace deti. Runner spúšťa `claude` s detached:true (vlastná
 * procesová skupina), takže SIGTERM/Ctrl-C adresovaný démonovi sa k nemu nedostane a po
 * ukončení démona by strom claude -> npx -> tsx -> MCP server ostal bežať ako sirota.
 * Cez tento obal na neho démon dosiahne bez zmeny runnera.
 */
export function trackedSpawn(base: SpawnFn): { spawn: SpawnFn; killAll(): void; readonly count: number } {
  const live = new Set<ChildLike>();
  const spawn: SpawnFn = (command, args, options) => {
    const child = base(command, args, options);
    live.add(child);
    child.on("close", () => live.delete(child));
    child.on("error", () => live.delete(child));
    return child;
  };
  return {
    spawn,
    get count() {
      return live.size;
    },
    killAll() {
      for (const c of live) {
        if (typeof c.pid === "number" && c.pid > 1) {
          try {
            process.kill(-c.pid, "SIGKILL");
            continue;
          } catch {
            /* skupina už neexistuje; skúsime priamo */
          }
        }
        try {
          c.kill("SIGKILL");
        } catch {
          /* už skončil */
        }
      }
    },
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function describeDrop(d: DropInfo): string {
  switch (d.reason) {
    case "stale":
      return `[daemon] úloha ${d.id} ZAHODENÁ pre vek ${Math.round(d.ageMs / 1000)} s (limit 120 s). Ak sa to opakuje u čerstvých povelov, hodiny Macu a Vercelu sa rozchádzajú (záporný vek = Vercel ide popredu).`;
    case "no-timestamp":
      return `[daemon] úloha ${d.id} ZAHODENÁ: chýba časová značka.`;
    case "duplicate":
      return `[daemon] úloha ${d.id} zahodená ako duplikát (už bola prevzatá).`;
    case "malformed":
      return "[daemon] poškodená položka vo fronte zahodená.";
  }
}

async function main(): Promise<void> {
  const log = (l: string) => console.error(l);
  const envPath = fileURLToPath(new URL("../.env", import.meta.url));
  if (existsSync(envPath)) {
    try {
      process.loadEnvFile(envPath);
    } catch (e) {
      log(
        `[daemon] Démon nenabehne: súbor .env sa nepodarilo prečítať (${e instanceof Error ? e.message : String(e)}). ` +
          "Skontroluj, že každý riadok má tvar NAZOV=hodnota (bez medzier okolo =, bez nepárnych úvodzoviek).",
      );
      process.exit(1);
    }
  }

  const problem = startupProblem(process.env);
  if (problem) {
    log(problem);
    process.exit(1);
  }
  const store = tcpBridge(process.env.UPSTASH_REDIS_TCP_URL as string, (d) => log(describeDrop(d)));
  const tracked = trackedSpawn(nodeSpawn as unknown as SpawnFn);
  let stopping = false;
  const daemon = makeDaemon({
    store,
    runner: makeClaudeRunner(tracked.spawn),
    now: Date.now,
    log,
    resetConnection: () => store.reset(),
    isStopping: () => stopping,
  });
  const stop = () => {
    stopping = true;
    // Nové úlohy sa už nebudú preberať. Bežiaci claude sa zabije (inak osirie); runner potom
    // vráti chybu, tick ju uloží ako výsledok a slučka skončí. Nečinný démon skončí hneď.
    tracked.killAll();
    if (!daemon.busy) process.exit(0);
    setTimeout(() => process.exit(0), 5000).unref(); // poistka, keby sa dobehnutie zaseklo
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  // Heartbeat nesmie závisieť od tick: tick blokuje v claim 60 s a pri behu úlohy až 240 s.
  const timer = setInterval(() => {
    daemon.heartbeat().catch((e) => log(`[daemon] heartbeat zlyhal: ${e instanceof Error ? e.message : String(e)}`));
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref();

  log(`[daemon] štart, cwd pre Claude Code: ${REPO_ROOT}`);
  await runLoop({ tick: daemon.tick, sleep, shouldStop: () => stopping, log });
  clearInterval(timer);
  store.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
