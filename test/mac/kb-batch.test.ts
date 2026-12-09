import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_TOOLS_DENY, type ChildLike, type SpawnFn } from "../../mac/claude-runner.js";
import { buildKbToolset, loadBatchFile, resolveLocalDir, PAGE_CHARS } from "../../mac/kb-mcp-server.js";
import {
  makeKbBatch,
  progressPathFor,
  createEmptyBreaker,
  runBatchLoop,
  KB_ALLOWED_MCP,
  DEFAULT_MAX_CHARS,
  type KbBatchDeps,
  type BatchRunResult,
} from "../../mac/kb-batch.js";
import { PARSER_VERSION } from "../../lib/kb/batch.js";
import type { KbStore } from "../../lib/kb/store/drive.js";
import type { Item, Source } from "../../lib/kb/sources/types.js";

// ---------- pomôcky ----------

const tmp = (p = "kb-batch-") => mkdtempSync(join(tmpdir(), p));

function fakeStore(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const store: KbStore = {
    put: vi.fn(async (p: string, md: string) => void files.set(p, md)),
    get: vi.fn(async (p: string) => files.get(p) ?? null),
    list: vi.fn(async () => [...files.keys()]),
  };
  return { store, files };
}

function item(id: string, text = "text položky", source = "mail"): Item {
  return { id, source, when: "2026-01-01T00:00:00.000Z", text };
}

/**
 * Zdroj, ktorý si pamätá, na ktoré id sa pýtal `skip`. `droppedIds` simulujú položky,
 * ktoré zdroj stiahol (skip ich nepreskočil) a potom zahodil — prázdne telo alebo tajomstvo.
 */
function fakeSource(name: string, items: Item[], droppedIds: string[] = []) {
  const asked: string[] = [];
  const src: Source = {
    name,
    async *list(skip?: (id: string) => boolean) {
      for (const id of droppedIds) {
        asked.push(id);
        if (skip?.(id)) continue;
        // stiahnuté a zahodené: nič sa nevydá
      }
      for (const it of items) {
        asked.push(it.id);
        if (skip?.(it.id)) continue;
        yield it;
      }
    },
  };
  return { src, asked };
}

const INIT_OK = JSON.stringify({
  type: "system",
  subtype: "init",
  tools: ["mcp__kb__kb_read_batch", "mcp__kb__kb_read", "mcp__kb__kb_write"],
  mcp_servers: [{ name: "kb", status: "connected" }],
});
/** Volanie kb_read_batch tak, ako ho claude vypíše v stream-json; `input` sa dá vynechať. */
const readBatchEvent = (page: unknown = 1, id?: string, omitInput = false) =>
  JSON.stringify({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          ...(id ? { id } : {}),
          name: "mcp__kb__kb_read_batch",
          ...(omitInput ? {} : { input: page === undefined ? {} : { page } }),
        },
      ],
    },
  });
const writeEvent = (path = "dane.md", id?: string) =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", ...(id ? { id } : {}), name: "mcp__kb__kb_write", input: { path } }] },
  });
/** Výsledok nástroja tak, ako ho vracia claude v stream-json (udalosť typu user). */
const toolResult = (id: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "x", ...extra }] } });
const RESULT_OK = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "hotovo" });

interface FakeOpts {
  stdout?: string;
  stderr?: string;
  code?: number;
  /** Zavolá sa po spawne; dostane zapisovače prúdov a ukončovač. */
  script?: (w: { out: (s: string) => void; err: (s: string) => void; close: (code?: number) => void }) => void;
}

function fakeSpawn(o: FakeOpts = {}) {
  const calls: { command: string; args: string[]; options: Parameters<SpawnFn>[2] }[] = [];
  const kills: string[] = [];
  const fn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    const ee = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let closed = false;
    const close = (code = 0) => {
      if (closed) return;
      closed = true;
      ee.emit("close", code, null);
    };
    const child = {
      pid: undefined,
      stdout,
      stderr,
      on: (ev: string, cb: (...a: never[]) => void) => ee.on(ev, cb as never),
      kill: (sig?: NodeJS.Signals) => {
        kills.push(String(sig));
        close(null as unknown as number);
        return true;
      },
    } as unknown as ChildLike;
    queueMicrotask(() => {
      const w = { out: (s: string) => stdout.write(s), err: (s: string) => stderr.write(s), close };
      if (o.script) return void o.script(w);
      if (o.stdout) w.out(o.stdout);
      if (o.stderr) w.err(o.stderr);
      setImmediate(() => close(o.code ?? 0));
    });
    return child;
  };
  return { fn, calls, kills };
}

/** Bežný úspešný beh: init, jeden kb_write, výsledok. */
const okRun = (writes = 1, path = "dane.md") =>
  [INIT_OK, readBatchEvent(1), ...Array.from({ length: writes }, () => writeEvent(path)), RESULT_OK].join("\n") + "\n";

function deps(over: Partial<KbBatchDeps> = {}): KbBatchDeps {
  return {
    sources: [fakeSource("mail", [item("m1"), item("m2")]).src],
    store: fakeStore().store,
    spawn: fakeSpawn({ stdout: okRun() }).fn,
    now: () => Date.parse("2026-02-03T10:00:00.000Z"),
    subject: "ja@example.com",
    repoRoot: "/repo",
    localDir: tmp(),
    ...over,
  };
}

const readProgress = (localDir: string, source: string) =>
  JSON.parse(readFileSync(progressPathFor(localDir, source), "utf8")) as { source: string; done: string[]; updatedAt: string };

// ---------- testy z briefu ----------

describe("makeKbBatch.runOnce", () => {
  it("spracuje jednu dávku a uloží postup", async () => {
    const localDir = tmp();
    const d = deps({ localDir });
    const r = await makeKbBatch(d).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(r.processed).toBe(2);
    expect(readProgress(localDir, "mail").done.sort()).toEqual(["m1", "m2"]);
    expect(r.note).toMatch(/mail/);
  });

  it("pri vyčerpanom limite predplatného skončí zrozumiteľne a postup nestratí", async () => {
    const localDir = tmp();
    // Model stihol zapísať jednu tému, až potom prišiel limit: zápis v KB ostáva, postup sa neposunie.
    const { store, files } = fakeStore();
    const spawn = fakeSpawn({
      script: (w) => {
        w.out(INIT_OK + "\n" + writeEvent() + "\n");
        files.set("dane.md", "# Dane\nnieco");
        w.err("Claude usage limit reached");
        setImmediate(() => w.close(1));
      },
    });
    const r = await makeKbBatch(deps({ localDir, store, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.processed).toBe(0);
    expect(r.note.toLowerCase()).toContain("limit");
    // Veta pokračuje malým písmenom po bodke iba pri zlom lepení; nahlas to znie zle.
    expect(r.note).not.toMatch(/\. dávka/);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    // Stav KB (nie len postup): to, čo model stihol zapísať, tam ostalo.
    expect(files.get("dane.md")).toBe("# Dane\nnieco");
  });

  it("hláška o limite až v poslednej udalosti sa rozpozná (stdout je zastropovaný)", async () => {
    const localDir = tmp();
    const filler = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x".repeat(70_000) }] } });
    const result = JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "Claude usage limit reached" });
    const spawn = fakeSpawn({ stdout: [INIT_OK, filler, result].join("\n") + "\n", code: 1 });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    // Nestačí, že slovo limit niekde je: musí to byť rozpoznaný limit, nie všeobecné zlyhanie.
    expect(r.note).toMatch(/Vyčerpaný limit predplatného/i);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("keď nie je čo spracovať, povie to a nič nezapíše", async () => {
    const localDir = tmp();
    const spawn = fakeSpawn({ stdout: okRun() });
    const r = await makeKbBatch(deps({ localDir, sources: [fakeSource("mail", []).src], spawn: spawn.fn })).runOnce(10_000);
    expect(r.processed).toBe(0);
    expect(r.ok).toBe(true);
    expect(spawn.calls).toHaveLength(0);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    expect(r.note).toMatch(/niet čo spracovať|nie je čo spracovať/i);
  });

  it("beží len keď sa zavolá — nič sa neplánuje samo", () => {
    const src = readFileSync(fileURLToPath(new URL("../../mac/kb-batch.ts", import.meta.url)), "utf8");
    expect(src).not.toMatch(/setInterval|setImmediate\s*\(\s*function\s+tick|cron|launchd|node-schedule/i);
  });
});

// ---------- zámok proti súbežným behom ----------

describe("súbežné behy", () => {
  it("druhý beh pri držanom zámku nespustí claude a postup nechá tak", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, "kb-batch.lock"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const spawn = fakeSpawn({ stdout: okRun() });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(spawn.calls).toHaveLength(0);
    expect(r.note).toMatch(/už beží/i);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("zámok sa po behu uvoľní, takže ďalší beh prejde", async () => {
    const localDir = tmp();
    const d = deps({ localDir });
    await makeKbBatch(d).runOnce(10_000);
    expect(existsSync(join(localDir, "kb-batch.lock"))).toBe(false);
  });

  it("pozostatok po spadnutom behu (mŕtvy pid) sa zahodí a beh prejde", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    const lock = join(localDir, "kb-batch.lock");
    // Pid, ktorý na macOS ani Linuxe nemôže existovať (nad maximom).
    writeFileSync(lock, JSON.stringify({ pid: 2_000_000, token: "cudzi", startedAt: "2026-02-03T09:59:00.000Z" }));
    const spawn = fakeSpawn({ stdout: okRun() });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(r.processed).toBe(2);
    expect(spawn.calls).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
  });

  it("zámok starší než 6 hodín sa zahodí, aj keď jeho pid ešte žije", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    const lock = join(localDir, "kb-batch.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "cudzi", startedAt: "2026-02-01T10:00:00.000Z" }));
    const spawn = fakeSpawn({ stdout: okRun() });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(spawn.calls).toHaveLength(1);
  });

  it("cudzí zámok sa pri uvoľňovaní nezmaže (kontrola tokenu)", async () => {
    const localDir = tmp();
    const lock = join(localDir, "kb-batch.lock");
    const cudzi = JSON.stringify({ pid: process.pid, token: "cudzi-token", startedAt: "2026-02-03T10:00:00.000Z" });
    const spawn = fakeSpawn({
      script: (w) => {
        // Náš zámok nám medzitým niekto prepísal svojím (napr. po vypršaní).
        expect(JSON.parse(readFileSync(lock, "utf8")).token).not.toBe("cudzi-token");
        writeFileSync(lock, cudzi);
        w.out(okRun());
        setImmediate(() => w.close(0));
      },
    });
    await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(cudzi);
  });

  it("dva behy nad tým istým pozostatkom: zámok získa práve jeden", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    writeFileSync(
      join(localDir, "kb-batch.lock"),
      JSON.stringify({ pid: 2_000_000, token: "pozostatok", startedAt: "2026-02-03T09:00:00.000Z" }),
    );
    const spawnA = fakeSpawn({ stdout: okRun() });
    const spawnB = fakeSpawn({ stdout: okRun() });
    // Bez await medzi volaniami: obe runOnce prejdú získavaním zámku v tom istom ticku.
    const [a, b] = await Promise.all([
      makeKbBatch(deps({ localDir, spawn: spawnA.fn })).runOnce(10_000),
      makeKbBatch(deps({ localDir, spawn: spawnB.fn })).runOnce(10_000),
    ]);
    const notes = [a.note, b.note];
    expect(notes.filter((n) => /už beží/i.test(n))).toHaveLength(1);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    expect(spawnA.calls.length + spawnB.calls.length).toBe(1);
    expect(readProgress(localDir, "mail").done.sort()).toEqual(["m1", "m2"]);
  });
});

// ---------- argumenty a prostredie potomka ----------

describe("spustenie claude", () => {
  it("argumenty majú --tools \"\", zákazový zoznam, strict-mcp-config a kb config", async () => {
    const spawn = fakeSpawn({ stdout: okRun() });
    await makeKbBatch(deps({ spawn: spawn.fn })).runOnce(10_000);
    const args = spawn.calls[0].args;
    const i = args.indexOf("--tools");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe(BUILTIN_TOOLS_DENY.join(","));
    expect(args[args.indexOf("--allowedTools") + 1]).toBe(KB_ALLOWED_MCP);
    expect(args[args.indexOf("--mcp-config") + 1]).toBe(join("/repo", "mac", "kb-mcp.json"));
    expect(spawn.calls[0].options.cwd).toBe("/repo");
    expect(spawn.calls[0].command).toBe("claude");
  });

  it("z prostredia potomka sa vyhodí API kľúč aj token predplatného", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "tok");
    const spawn = fakeSpawn({ stdout: okRun() });
    await makeKbBatch(deps({ spawn: spawn.fn })).runOnce(10_000);
    const env = spawn.calls[0].options.env;
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
    vi.unstubAllEnvs();
  });

  it("dávka ide do súboru z KB_BATCH_FILE a nesie subject aj absolútny localDir", async () => {
    const localDir = tmp();
    let batchFile = "";
    let content = "";
    const spawn = fakeSpawn({
      script: (w) => {
        content = readFileSync(batchFile, "utf8");
        w.out(okRun());
        setImmediate(() => w.close(0));
      },
    });
    const wrapped: SpawnFn = (c, a, o) => {
      batchFile = String(o.env.KB_BATCH_FILE);
      return spawn.fn(c, a, o);
    };
    await makeKbBatch(deps({ localDir, spawn: wrapped })).runOnce(10_000);
    const parsed = JSON.parse(content) as { subject: string; localDir: string; items: Item[] };
    expect(parsed.subject).toBe("ja@example.com");
    expect(isAbsolute(parsed.localDir)).toBe(true);
    expect(parsed.localDir).toBe(localDir);
    expect(parsed.items.map((i) => i.id)).toEqual(["m1", "m2"]);
    // Súbor s materiálom po behu neostáva ležať na disku.
    expect(existsSync(batchFile)).toBe(false);
  });

  it("relatívny localDir sa zabsolútni, nie iba otestuje", async () => {
    // Fixtúry inde používajú mkdtemp, takže isAbsolute prejde aj bez vynútenia; tu je vstup naozaj relatívny.
    const abs = tmp("kb-rel-");
    const rel = relative(process.cwd(), abs);
    expect(isAbsolute(rel)).toBe(false);
    let content = "";
    const spawn = fakeSpawn({
      script: (w) => {
        content = readFileSync(join(abs, "batch.json"), "utf8");
        w.out(okRun());
        setImmediate(() => w.close(0));
      },
    });
    const r = await makeKbBatch(deps({ localDir: rel, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    const parsed = JSON.parse(content) as { localDir: string };
    expect(parsed.localDir).toBe(resolve(rel));
    expect(isAbsolute(parsed.localDir)).toBe(true);
  });

  it("prompt nesie index existujúcich tém vrátane súboru bez H1", async () => {
    const { store } = fakeStore({ "dane.md": "# Dane a odvody\nriadok", "stare.md": "bez nadpisu" });
    const spawn = fakeSpawn({ stdout: okRun() });
    await makeKbBatch(deps({ store, spawn: spawn.fn })).runOnce(10_000);
    const prompt = spawn.calls[0].args.at(-1)!;
    expect(prompt).toContain("dane.md | Dane a odvody");
    expect(prompt).toContain("stare.md | (bez H1");
    expect(prompt).toContain("Počet položiek v dávke: 2");
  });
});

// ---------- overenie init udalosti ----------

describe("kontrola nástrojov v init udalosti", () => {
  it("nepripojený kb server beh zastaví, hoci claude skončí nulou", async () => {
    const localDir = tmp();
    const init = JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [{ name: "kb", status: "failed" }] });
    const spawn = fakeSpawn({ stdout: init + "\n" + RESULT_OK + "\n" });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.processed).toBe(0);
    expect(r.note).toMatch(/kb/);
    expect(r.note).toMatch(/pripojen/i);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("akýkoľvek nástroj mimo mcp__kb__* beh zastaví a proces ukončí", async () => {
    const localDir = tmp();
    const init = JSON.stringify({
      type: "system",
      subtype: "init",
      tools: ["mcp__kb__kb_write", "Bash"],
      mcp_servers: [{ name: "kb", status: "connected" }],
    });
    const spawn = fakeSpawn({ script: (w) => w.out(init + "\n") });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.note).toContain("Bash");
    expect(spawn.kills.length).toBeGreaterThan(0);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("zhrnutie pri zastavení na nástrojoch dá používateľovi ďalší krok", async () => {
    const init = JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [{ name: "kb", status: "failed" }] });
    const spawn = fakeSpawn({ stdout: init + "\n" + RESULT_OK + "\n" });
    const r = await makeKbBatch(deps({ spawn: spawn.fn })).runOnce(10_000);
    expect(r.note).toContain("mac/kb-mcp.json");
    expect(r.note).toMatch(/claude --version/);
  });

  it("chýbajúca init udalosť je zlyhanie, nie úspech", async () => {
    const localDir = tmp();
    const spawn = fakeSpawn({ stdout: RESULT_OK + "\n" });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/init/i);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("zlyhané volanie kb_write sa nepočíta ako zápis a postup sa neposunie", async () => {
    const localDir = tmp();
    const stdout =
      [INIT_OK, writeEvent("Dane.md", "toolu_1"), toolResult("toolu_1", { is_error: true }), RESULT_OK].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir, spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.writes).toBe(0);
    expect(r.writeCalls).toBe(1);
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/chyb/i);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("čiastočný úspech: tri volania, dve chyby, jeden zápis", async () => {
    const localDir = tmp();
    const stdout =
      [
        INIT_OK,
        readBatchEvent(1),
        writeEvent("a.md", "toolu_1"),
        toolResult("toolu_1", { is_error: true }),
        writeEvent("b.md", "toolu_2"),
        toolResult("toolu_2"),
        writeEvent("c.md", "toolu_3"),
        toolResult("toolu_3", { is_error: true }),
        RESULT_OK,
      ].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir, spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.writes).toBe(1);
    expect(r.writeCalls).toBe(3);
    expect(r.ok).toBe(true);
    expect(r.note).toContain("volaní kb_write: 3");
    // Zhrnutie sa číta aj nahlas: skloňovanie musí sedieť (1 zápis, nie 1 zápisov).
    // Počítajú sa zápisy, nie témy: dva zápisy do tej istej témy nie sú dve témy.
    expect(r.note).toContain("dokončil 1 zápis témy");
    expect(r.note).toMatch(/2 volania skončili chybou/);
    expect(readProgress(localDir, "mail").done.sort()).toEqual(["m1", "m2"]);
  });

  it("výsledok bez známeho poľa o chybe (aj úplne chýbajúci) sa berie ako úspech, nie ako chyba", async () => {
    // Tvar tool_result od claude nie je overený: neznámy tvar sa nesmie zmeniť na planý poplach.
    const neznamy =
      [INIT_OK, readBatchEvent(1), writeEvent("a.md", "toolu_1"), toolResult("toolu_1", { stav: "zle" }), RESULT_OK].join("\n") + "\n";
    const r1 = await makeKbBatch(deps({ localDir: tmp(), spawn: fakeSpawn({ stdout: neznamy }).fn })).runOnce(10_000);
    expect(r1.writes).toBe(1);
    expect(r1.ok).toBe(true);
    // Vôbec žiadny tool_result (dnešné správanie) tiež ostáva úspechom.
    const bez = [INIT_OK, readBatchEvent(1), writeEvent("a.md", "toolu_1"), RESULT_OK].join("\n") + "\n";
    const r2 = await makeKbBatch(deps({ localDir: tmp(), spawn: fakeSpawn({ stdout: bez }).fn })).runOnce(10_000);
    expect(r2.writes).toBe(1);
    expect(r2.ok).toBe(true);
  });

  it("beh bez jediného kb_write je hlásené zlyhanie a postup sa neposunie", async () => {
    const localDir = tmp();
    const spawn = fakeSpawn({ stdout: INIT_OK + "\n" + RESULT_OK + "\n" });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.writes).toBe(0);
    expect(r.note).toMatch(/kb_write/);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });
});

// ---------- postup ----------

describe("postup", () => {
  it("skip sa stavia z hotových položiek a dávka ich neobsahuje", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    writeFileSync(
      progressPathFor(localDir, "mail"),
      JSON.stringify({ source: "mail", parserVersion: PARSER_VERSION, done: ["m1"], updatedAt: "2026-01-01T00:00:00.000Z" }),
    );
    const s = fakeSource("mail", [item("m1"), item("m2")]);
    const spawn = fakeSpawn({ stdout: okRun() });
    const r = await makeKbBatch(deps({ localDir, sources: [s.src], spawn: spawn.fn })).runOnce(10_000);
    expect(r.processed).toBe(1);
    expect(s.asked).toEqual(["m1", "m2"]); // zdroj sa pýtal na obe, skip mu m1 odfiltroval
    expect(spawn.calls).toHaveLength(1);
    expect(readProgress(localDir, "mail").done.sort()).toEqual(["m1", "m2"]);
  });

  it("každý zdroj má vlastný postup — id sa nemiešajú", async () => {
    const localDir = tmp();
    const a = fakeSource("mail", [item("1")]);
    const b = fakeSource("transcripts", [item("1", "prepis", "transcripts")]);
    const run = () => makeKbBatch(deps({ localDir, sources: [a.src, b.src], spawn: fakeSpawn({ stdout: okRun() }).fn })).runOnce(10_000);
    const first = await run();
    expect(first.source).toBe("mail");
    const second = await run();
    expect(second.source).toBe("transcripts");
    expect(readProgress(localDir, "mail").done).toEqual(["1"]);
    expect(readProgress(localDir, "transcripts").done).toEqual(["1"]);
    expect(progressPathFor(localDir, "mail")).not.toBe(progressPathFor(localDir, "transcripts"));
  });

  it("pokazený súbor s postupom beh zastaví nahlas, nezačne odznova", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    writeFileSync(progressPathFor(localDir, "mail"), "{toto nie je json");
    const spawn = fakeSpawn({ stdout: okRun() });
    await expect(makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000)).rejects.toThrow(/postup/i);
    expect(spawn.calls).toHaveLength(0);
  });

  it("pred zápisom sa postup znova načíta a zlúči (súbežný beh neprepíše)", async () => {
    const localDir = tmp();
    const spawn = fakeSpawn({
      script: (w) => {
        // Iný beh medzitým dopísal do postupu vlastné id.
        writeFileSync(
          progressPathFor(localDir, "mail"),
          JSON.stringify({ source: "mail", parserVersion: PARSER_VERSION, done: ["x9"], updatedAt: "2026-01-01T00:00:00.000Z" }),
        );
        w.out(okRun());
        setImmediate(() => w.close(0));
      },
    });
    await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(readProgress(localDir, "mail").done.sort()).toEqual(["m1", "m2", "x9"]);
  });
});

// ---------- čísla do zhrnutia ----------

describe("čísla v zhrnutí", () => {
  it("počíta pokusy o prepis so zmenšením z overwrites.log v localDir z dávky", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    writeFileSync(
      join(localDir, "overwrites.log"),
      [
        JSON.stringify({ ts: "t", path: "a.md", oldBytes: 100, newBytes: 10, belowRatio: true }),
        JSON.stringify({ ts: "t", path: "b.md", oldBytes: 100, newBytes: 90, belowRatio: false }),
        // Dôvod od modelu, ktorý sa tvári ako pole: počítať sa smie len rozparsovaná hodnota.
        JSON.stringify({ ts: "t", path: "c.md", oldBytes: 100, newBytes: 90, belowRatio: false, reason: '"belowRatio":true' }),
      ].join("\n") + "\n",
    );
    const spawn = fakeSpawn({
      script: (w) => {
        writeFileSync(
          join(localDir, "overwrites.log"),
          readFileSync(join(localDir, "overwrites.log"), "utf8") +
            JSON.stringify({ ts: "t", path: "d.md", oldBytes: 100, newBytes: 5, belowRatio: true }) + "\n",
        );
        w.out(okRun());
        setImmediate(() => w.close(0));
      },
    });
    const r = await makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000);
    expect(r.shrinkAttemptsTotal).toBe(2);
    expect(r.shrinkAttempts).toBe(1);
    expect(r.note).toMatch(/pokusy o prepis/i);
    expect(r.note).not.toMatch(/\bprepisy\b/);
  });

  it("počíta položky zahodené po stiahnutí a napíše ich do zhrnutia", async () => {
    const s = fakeSource("mail", [item("m1"), item("m2")], ["d1", "d2", "d3"]);
    const r = await makeKbBatch(deps({ sources: [s.src], spawn: fakeSpawn({ stdout: okRun() }).fn })).runOnce(10_000);
    expect(r.droppedAfterGet).toBe(3);
    expect(r.note).toMatch(/zahoden/i);
  });

  it("zhrnutie nesie počet pokusov o prepis aj keď niet čo spracovať", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, "overwrites.log"), JSON.stringify({ ts: "t", path: "a.md", belowRatio: true }) + "\n");
    const r = await makeKbBatch(deps({ localDir, sources: [fakeSource("mail", []).src] })).runOnce(10_000);
    expect(r.note).toMatch(/pokusy o prepis/i);
    expect(r.shrinkAttemptsTotal).toBe(1);
  });
});

// ---------- priveľká položka ----------

describe("položka väčšia než maxChars", () => {
  it("po zlyhaní modelu sa označí za hotovú a zapíše sa značka do logu", async () => {
    const localDir = tmp();
    const big = item("velka", "x".repeat(50));
    const spawn = fakeSpawn({ stdout: INIT_OK + "\n" + RESULT_OK + "\n" }); // bez kb_write = zlyhanie
    const r = await makeKbBatch(deps({ localDir, sources: [fakeSource("mail", [big, item("m2")]).src], spawn: spawn.fn })).runOnce(10);
    expect(r.ok).toBe(false);
    expect(readProgress(localDir, "mail").done).toEqual(["velka"]);
    const log = readFileSync(join(localDir, "oversized.log"), "utf8");
    expect(log).toContain("velka");
    expect(r.note).toMatch(/väčšia|velka/i);
  });

  it("keď všetky volania kb_write skončili chybou, priveľká položka sa za hotovú NEoznačí", async () => {
    // Zlyhaný zápis je výpadok Drive, nie vlastnosť položky: označiť ju za hotovú by ju stratilo navždy.
    const localDir = tmp();
    const big = item("velka", "x".repeat(50));
    const stdout =
      [INIT_OK, writeEvent("dane.md", "toolu_1"), toolResult("toolu_1", { is_error: true }), RESULT_OK].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir, sources: [fakeSource("mail", [big]).src], spawn: fakeSpawn({ stdout }).fn })).runOnce(10);
    expect(r.ok).toBe(false);
    expect(r.writeCalls).toBe(1);
    expect(r.writes).toBe(0);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    expect(existsSync(join(localDir, "oversized.log"))).toBe(false);
    // Zhrnutie sa nesmie dať zameniť s bežným výpadkom, ktorý sa sám prejde.
    expect(r.note).toContain("velka");
    expect(r.note).toContain("50 znakov");
    expect(r.note).toMatch(/zablokovan/i);
  });

  it("keď sa claude nepodarí ani spustiť, priveľká položka sa za hotovú neoznačí", async () => {
    // Zlyhanie, ktoré s obsahom položky nemá nič spoločné: model ju ani nevidel.
    const localDir = tmp();
    const big = item("velka", "x".repeat(50));
    const throwing: SpawnFn = () => {
      throw Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
    };
    const r = await makeKbBatch(deps({ localDir, sources: [fakeSource("mail", [big]).src], spawn: throwing })).runOnce(10);
    expect(r.ok).toBe(false);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    expect(existsSync(join(localDir, "oversized.log"))).toBe(false);
  });

  it("pri vyčerpanom limite sa priveľká položka za hotovú neoznačí", async () => {
    const localDir = tmp();
    const big = item("velka", "x".repeat(50));
    const spawn = fakeSpawn({ stdout: INIT_OK + "\n", stderr: "Claude usage limit reached", code: 1 });
    const r = await makeKbBatch(deps({ localDir, sources: [fakeSource("mail", [big]).src], spawn: spawn.fn })).runOnce(10);
    expect(r.ok).toBe(false);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    expect(existsSync(join(localDir, "oversized.log"))).toBe(false);
  });
});

// ---------- striedanie zdrojov ----------

describe("striedanie zdrojov (round-robin)", () => {
  const rotationPath = (localDir: string) => join(localDir, "rotacia.json");
  // Strop 4 znaky a položky po 3 znakoch = presne jedna položka na dávku (a žiadna nie je priveľká),
  // takže na striedaní je vidno poradie dávka po dávke.
  const SMALL = 4;
  const tiny = (id: string, source = "mail") => item(id, "aaa", source);
  /** Každé volanie je samostatný „proces": nová instancia, nová dávka zdrojov, stav iba z disku. */
  const freshRun = (localDir: string, sources: () => Source[], maxChars = 10_000) =>
    makeKbBatch(deps({ localDir, sources: sources(), spawn: fakeSpawn({ stdout: okRun() }).fn })).runOnce(maxChars);

  it("zdroje sa striedajú aj medzi procesmi (stav je na disku, nie v pamäti)", async () => {
    const localDir = tmp();
    const sources = () => [
      fakeSource("transcripts", [tiny("t1", "transcripts"), tiny("t2", "transcripts"), tiny("t3", "transcripts")]).src,
      fakeSource("mail", [tiny("m1"), tiny("m2"), tiny("m3")]).src,
    ];
    const seen: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) seen.push((await freshRun(localDir, sources, SMALL)).source);
    expect(seen).toEqual(["transcripts", "mail", "transcripts", "mail"]);
    expect(JSON.parse(readFileSync(rotationPath(localDir), "utf8")).lastSource).toBe("mail");
    // Striedanie nezamiešalo postupy: každý zdroj má svoje id.
    expect(readProgress(localDir, "transcripts").done).toEqual(["t1", "t2"]);
    expect(readProgress(localDir, "mail").done).toEqual(["m1", "m2"]);
  });

  it("vyčerpaný zdroj sa preskočí a ostatné sa striedajú ďalej (nie „prvý, ktorý má čo dať“)", async () => {
    // Tri zdroje, prostredný prázdny: pri pôvodnom „prvý zdroj s prácou" by vyšlo a, a, a, a.
    const localDir = tmp();
    const sources = () => [
      fakeSource("a", [tiny("a1", "a"), tiny("a2", "a")]).src,
      fakeSource("prazdny", []).src,
      fakeSource("c", [tiny("c1", "c"), tiny("c2", "c")]).src,
    ];
    const seen: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) seen.push((await freshRun(localDir, sources, SMALL)).source);
    expect(seen).toEqual(["a", "c", "a", "c"]);
    expect(existsSync(progressPathFor(localDir, "prazdny"))).toBe(false);
    expect(readProgress(localDir, "a").done).toEqual(["a1", "a2"]);
    expect(readProgress(localDir, "c").done).toEqual(["c1", "c2"]);
  });

  it("zdroj, ktorý sa nedá prečítať, neberie poradie ani beh — druhý zdroj ide ďalej", async () => {
    // Najpravdepodobnejšie zlyhanie prvého ostrého behu: 403/429 z Gmailu. Nesmie zmraziť poradie.
    const localDir = tmp();
    const bad: Source = {
      name: "mail",
      async *list() {
        throw Object.assign(new Error("Rate Limit Exceeded"), { code: 429 });
      },
    };
    const sources = () => [
      fakeSource("transcripts", [tiny("t1", "transcripts"), tiny("t2", "transcripts"), tiny("t3", "transcripts")]).src,
      bad,
    ];
    const seen: (string | undefined)[] = [];
    const notes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await freshRun(localDir, sources, SMALL);
      seen.push(r.source);
      notes.push(r.note);
      expect(r.ok).toBe(true); // rozbitá pošta nezhodí beh, ktorý má z čoho brať
    }
    expect(seen).toEqual(["transcripts", "transcripts", "transcripts"]);
    expect(readProgress(localDir, "transcripts").done).toEqual(["t1", "t2", "t3"]);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    // Prvý beh na poštu ani nedošiel (transcripts bol na rade a mal prácu), ďalšie áno — a vtedy
    // to musí byť v zhrnutí nahlas, nie ticho.
    expect(notes[0]).not.toMatch(/zlyhal zdroj/i);
    for (const n of notes.slice(1)) expect(n).toMatch(/zlyhal zdroj mail/i);
  });

  it("keď zlyhá čítanie a nikto nedá dávku, beh to povie a postup nechá tak", async () => {
    const localDir = tmp();
    const bad: Source = {
      name: "mail",
      async *list() {
        throw new Error("Rate Limit Exceeded");
      },
    };
    const spawn = fakeSpawn({ stdout: okRun() });
    const r = await makeKbBatch(deps({ localDir, sources: [fakeSource("transcripts", []).src, bad], spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.processed).toBe(0);
    expect(r.note).toMatch(/zlyhal zdroj mail/i);
    expect(spawn.calls).toHaveLength(0);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("neznámy lastSource a chýbajúci súbor začnú prvým zdrojom v konfigurácii", async () => {
    const sources = () => [fakeSource("transcripts", [tiny("t1", "transcripts")]).src, fakeSource("mail", [tiny("m1")]).src];
    // Chýbajúci súbor = prvý beh.
    const fresh = tmp();
    expect(existsSync(rotationPath(fresh))).toBe(false);
    expect((await freshRun(fresh, sources, SMALL)).source).toBe("transcripts");
    // Zdroj, ktorý už v konfigurácii nie je (napr. sa odpojila pošta a vrátila pod iným názvom).
    const unknown = tmp();
    mkdirSync(unknown, { recursive: true });
    writeFileSync(rotationPath(unknown), JSON.stringify({ lastSource: "zdroj-ktory-zmizol", updatedAt: "2026-01-01T00:00:00.000Z" }));
    expect((await freshRun(unknown, sources, SMALL)).source).toBe("transcripts");
    expect(JSON.parse(readFileSync(rotationPath(unknown), "utf8")).lastSource).toBe("transcripts");
  });

  it("striedanie sa posúva aj medzi dávkami v jednom behu (--vsetky)", async () => {
    // --vsetky opakuje runOnce na tej istej instancii; stav sa číta zo disku pri každej dávke.
    const localDir = tmp();
    const b = makeKbBatch(
      deps({
        localDir,
        sources: [
          // Tri položky v prepisoch: pri „prvom zdroji s prácou" by všetky tri dávky boli z nich.
          fakeSource("transcripts", [tiny("t1", "transcripts"), tiny("t2", "transcripts"), tiny("t3", "transcripts")]).src,
          fakeSource("mail", [tiny("m1"), tiny("m2")]).src,
        ],
        spawn: fakeSpawn({ stdout: okRun() }).fn,
      }),
    );
    const seen: (string | undefined)[] = [];
    seen.push((await b.runOnce(SMALL)).source);
    // Podvrhnutý stav medzi dávkami: instancia v pamäti by teraz išla na poštu, lenže poradie
    // sa číta zo disku pri KAŽDEJ dávke, takže po „mail" nasleduje znova transcripts.
    writeFileSync(join(localDir, "rotacia.json"), JSON.stringify({ lastSource: "mail", updatedAt: "2026-01-01T00:00:00.000Z" }));
    seen.push((await b.runOnce(SMALL)).source);
    seen.push((await b.runOnce(SMALL)).source);
    expect(seen).toEqual(["transcripts", "transcripts", "mail"]);
  });

  it("zdroj, ktorý zlyhal, si poradie nedrží — druhý príde na rad", async () => {
    const localDir = tmp();
    const sources = () => [fakeSource("transcripts", [tiny("t1", "transcripts")]).src, fakeSource("mail", [tiny("m1")]).src];
    // Prvý beh: transcripts, model nezapíše nič → zlyhanie, postup sa neposunie.
    const failing = makeKbBatch(
      deps({ localDir, sources: sources(), spawn: fakeSpawn({ stdout: INIT_OK + "\n" + RESULT_OK + "\n" }).fn }),
    );
    const first = await failing.runOnce(10_000);
    expect(first.ok).toBe(false);
    expect(first.source).toBe("transcripts");
    expect(existsSync(progressPathFor(localDir, "transcripts"))).toBe(false);
    // Druhý beh ide na poštu, nie znova na transcripts.
    expect((await freshRun(localDir, sources)).source).toBe("mail");
  });

  it("pokazený súbor so striedaním beh zastaví nahlas (ako postup) a nič nespustí", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    writeFileSync(rotationPath(localDir), "{toto nie je json");
    const spawn = fakeSpawn({ stdout: okRun() });
    await expect(makeKbBatch(deps({ localDir, spawn: spawn.fn })).runOnce(10_000)).rejects.toThrow(/striedan/i);
    expect(spawn.calls).toHaveLength(0);
    // Zámok sa uvoľnil, postup ostal nedotknutý.
    expect(existsSync(join(localDir, "kb-batch.lock"))).toBe(false);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    // Súbor so zlým tvarom (platný JSON, chýba lastSource) zastaví tiež.
    writeFileSync(rotationPath(localDir), JSON.stringify({ updatedAt: "2026-01-01T00:00:00.000Z" }));
    await expect(makeKbBatch(deps({ localDir })).runOnce(10_000)).rejects.toThrow(/striedan/i);
  });

  it("keď nemá čo dať ani jeden zdroj, striedanie sa nepohne", async () => {
    const localDir = tmp();
    const r = await freshRun(localDir, () => [fakeSource("transcripts", []).src, fakeSource("mail", []).src]);
    expect(r.processed).toBe(0);
    expect(r.ok).toBe(true);
    expect(existsSync(rotationPath(localDir))).toBe(false);
  });
});

// ---------- verzia parsera v postupe ----------

describe("verzia parsera v postupe", () => {
  it("uložený postup nesie parserVersion", async () => {
    const localDir = tmp();
    await makeKbBatch(deps({ localDir })).runOnce(10_000);
    const stored = JSON.parse(readFileSync(progressPathFor(localDir, "mail"), "utf8")) as { parserVersion?: number };
    expect(typeof stored.parserVersion).toBe("number");
    expect(stored.parserVersion).toBe(PARSER_VERSION);
  });

  it("postup z inej (alebo chýbajúcej) verzie parsera beh zastaví a povie obe možnosti", async () => {
    for (const stored of [
      { source: "mail", parserVersion: PARSER_VERSION - 1, done: ["m1"], updatedAt: "2026-01-01T00:00:00.000Z" },
      { source: "mail", done: ["m1"], updatedAt: "2026-01-01T00:00:00.000Z" },
    ]) {
      const localDir = tmp();
      mkdirSync(localDir, { recursive: true });
      writeFileSync(progressPathFor(localDir, "mail"), JSON.stringify(stored));
      const run = makeKbBatch(deps({ localDir })).runOnce(10_000);
      await expect(run).rejects.toThrow(/parser/i);
      await expect(run).rejects.toThrow(/zmaž|prepíš/);
      // Položky sa nespracovali a postup ostal nedotknutý.
      expect(JSON.parse(readFileSync(progressPathFor(localDir, "mail"), "utf8"))).toEqual(stored);
      // Zámok sa uvoľnil, ďalší beh nie je zablokovaný.
      expect(existsSync(join(localDir, "kb-batch.lock"))).toBe(false);
    }
  });
});

// ---------- chyba zdroja ----------

describe("chyba zdroja", () => {
  it("pád Gmailu beh ukončí bez posunu postupu a povie, že sa zopakuje", async () => {
    const localDir = tmp();
    const bad: Source = {
      name: "mail",
      async *list() {
        throw Object.assign(new Error("Rate Limit Exceeded"), { code: 429 });
      },
    };
    const spawn = fakeSpawn({ stdout: okRun() });
    const r = await makeKbBatch(deps({ localDir, sources: [bad], spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/mail/);
    expect(spawn.calls).toHaveLength(0);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });
});

// ---------- drôt localDir: dávka -> záloha a log ----------

describe("localDir z dávky dorazí k zálohe aj logu", () => {
  it("záloha a overwrites.log vzniknú pod localDir z dávky, nie pod KB_LOCAL_DIR", async () => {
    const tmpA = tmp("kb-a-");
    const tmpB = tmp("kb-b-");
    const batchPath = join(tmp("kb-file-"), "batch.json");
    writeFileSync(
      batchPath,
      JSON.stringify({ subject: "ja@example.com", localDir: tmpA, items: [item("m1")] }),
    );
    const loaded = loadBatchFile({ KB_BATCH_FILE: batchPath });
    const localDir = resolveLocalDir(loaded.localDir, { KB_LOCAL_DIR: tmpB });
    expect(localDir).toBe(tmpA);
    const { store } = fakeStore({ "dane.md": "# Dane\npôvodný obsah, ktorý sa prepíše" });
    const tools = buildKbToolset(store, loaded.items, { localDir });
    const write = tools.find((t) => t.name === "kb_write")!;
    await (write.run as (a: unknown) => Promise<unknown>)({ path: "dane.md", markdown: "# Dane\nnové" });
    expect(readdirSync(join(tmpA, "backups"))).toHaveLength(1);
    expect(existsSync(join(tmpA, "overwrites.log"))).toBe(true);
    expect(readdirSync(tmpB)).toEqual([]);
  });
});

// ---------- package.json ----------

describe("npm run kb", () => {
  it("package.json má skript kb", () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.kb).toMatch(/kb-batch\.ts/);
  });
});

describe("profil po dávke", () => {
  it("po dávke so zápisom sa profil obnoví a nedostane sa do zoznamu tém pre model", async () => {
    const { PROFILE_PATH } = await import("../../lib/kb/profile.js");
    const { store, files } = fakeStore({ "a.md": "# A\n\nFakt. [isté] „x“ (chat, 2026-01-01)\n", [PROFILE_PATH]: "# Starý profil\n" });
    const spawn = fakeSpawn({ stdout: okRun() });
    const r = await makeKbBatch(deps({ store, spawn: spawn.fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(files.get(PROFILE_PATH)).toContain("Fakt.");
    expect(files.get(PROFILE_PATH)).not.toContain("Starý profil");
    const prompt = spawn.calls[0].args.join("\n");
    expect(prompt).not.toContain(PROFILE_PATH);
    expect(r.note).toMatch(/profil/i);
  });
  it("bez zápisu sa profil nepreráta", async () => {
    const { PROFILE_PATH } = await import("../../lib/kb/profile.js");
    const { store, files } = fakeStore({ "a.md": "# A\n\nFakt. [isté] „x“ (chat, 2026-01-01)\n" });
    await makeKbBatch(deps({ store, spawn: fakeSpawn({ stdout: [INIT_OK, RESULT_OK].join("\n") + "\n" }).fn })).runOnce(10_000);
    expect(files.has(PROFILE_PATH)).toBe(false);
  });
  it("zlyhanie obnovy profilu neprevráti úspešnú dávku na neúspech", async () => {
    const { store } = fakeStore({ "a.md": "# A\n\nFakt. [isté] „x“ (chat, 2026-01-01)\n" });
    const origPut = store.put;
    store.put = vi.fn(async (p: string, md: string) => { if (p.startsWith("kompaktny")) throw new Error("Drive padol"); return origPut(p, md); });
    const r = await makeKbBatch(deps({ store })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(r.note).toMatch(/profil.*nepodarilo/i);
  });
  it("pri skrátení poznámka pomenuje témy, na ktoré sa nedostalo", async () => {
    const files: Record<string, string> = {};
    for (let k = 0; k < 120; k++) files[`t${String(k).padStart(3, "0")}.md`] = `# Téma ${k}\n\nFakt ${k} s dlhším popisom a podrobnosťami pre výplň. [isté] „c“ (chat, 2026-02-01)\n`;
    const { store } = fakeStore(files);
    const r = await makeKbBatch(deps({ store })).runOnce(10_000);
    expect(r.note).toMatch(/SKRÁTENÝ/);
    expect(r.note).toMatch(/Téma 119/);
  });
});

// ---------- stránkovanie dávky: runner musí overiť, že model prečítal všetky strany ----------
//
// Stránkovanie prináša presne ten druh tichej straty, ktorý tento projekt celú recenziu vyhadzoval:
// model prečíta stranu 1, zapíše tému a strany 2–4 si nevyžiada. Beh by vyzeral úspešne, postup by
// sa posunul za CELÚ dávku a neprečítané položky by boli označené za hotové navždy. Preto runner
// čísla strán z udalostí stream-json zbiera a chýbajúca strana je hlásené zlyhanie ako nula zápisov.

describe("overenie prečítaných strán", () => {
  /** Tri položky, každá vyše pol strany: dávka má práve tri strany. */
  const trojstrana = () => fakeSource("mail", [1, 2, 3].map((n) => item(`p${n}`, "x".repeat(PAGE_CHARS - 200))));
  const BIG = PAGE_CHARS * 10;
  const run = (localDir: string, stdout: string, src = trojstrana().src) =>
    makeKbBatch(deps({ localDir, sources: [src], spawn: fakeSpawn({ stdout }).fn })).runOnce(BIG);
  const stream = (...events: string[]) => [INIT_OK, ...events, RESULT_OK].join("\n") + "\n";

  it("prečítaná iba prvá strana z troch: zlyhanie, postup nedotknutý, zhrnutie menuje chýbajúce strany", async () => {
    const localDir = tmp();
    const r = await run(localDir, stream(readBatchEvent(1), writeEvent("dane.md")));
    expect(r.ok).toBe(false);
    expect(r.pages).toBe(3);
    expect(r.pagesMissing).toEqual([2, 3]);
    expect(r.writes).toBe(1);
    expect(r.note).toMatch(/stran/i);
    expect(r.note).toContain("2, 3");
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("prečítané všetky tri strany: dávka prejde a postup sa uloží", async () => {
    const localDir = tmp();
    const r = await run(localDir, stream(readBatchEvent(1), readBatchEvent(2), readBatchEvent(3), writeEvent("dane.md")));
    expect(r.ok).toBe(true);
    expect(r.pages).toBe(3);
    expect(r.pagesMissing).toEqual([]);
    expect(readProgress(localDir, "mail").done.sort()).toEqual(["p1", "p2", "p3"]);
  });

  it("žiadne volanie kb_read_batch pri zápise je tiež zlyhanie (model zapisoval bez materiálu)", async () => {
    const localDir = tmp();
    const r = await run(localDir, stream(writeEvent("dane.md")));
    expect(r.ok).toBe(false);
    expect(r.pagesMissing).toEqual([1, 2, 3]);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("neznámy tvar volania (bez input) sa NEberie ako prečítaná strana: radšej zlyhanie než domnienka", async () => {
    const localDir = tmp();
    const r = await run(
      localDir,
      stream(readBatchEvent(1, undefined, true), readBatchEvent(2), readBatchEvent(3), writeEvent("dane.md")),
    );
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/nedalo zistiť|nerozpozn/i);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("volanie bez argumentu page je strana 1 (rovnako ako ho vyhodnotí server)", async () => {
    const localDir = tmp();
    const r = await run(localDir, stream(readBatchEvent(undefined), readBatchEvent(2), readBatchEvent("3"), writeEvent("d.md")));
    expect(r.ok).toBe(true);
    expect(r.pagesMissing).toEqual([]);
  });

  it("strana, ktorej výsledok hlásil chybu, sa za prečítanú nepočíta (server ju nevydal)", async () => {
    const localDir = tmp();
    const r = await run(
      localDir,
      stream(
        readBatchEvent(1, "toolu_r1"),
        toolResult("toolu_r1"),
        readBatchEvent(2, "toolu_r2"),
        toolResult("toolu_r2", { is_error: true }),
        readBatchEvent(3, "toolu_r3"),
        toolResult("toolu_r3"),
        writeEvent("d.md", "toolu_w"),
      ),
    );
    expect(r.ok).toBe(false);
    expect(r.pagesMissing).toEqual([2]);
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("jednostranová dávka: stačí jedno volanie a zhrnutie povie, že strany boli prečítané", async () => {
    const localDir = tmp();
    const r = await makeKbBatch(deps({ localDir, spawn: fakeSpawn({ stdout: okRun() }).fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(r.pages).toBe(1);
    expect(r.note).toMatch(/strán dávky 1/);
  });

  it("položka väčšia než strana sa podá po častiach, prejde a zhrnutie ju pomenuje", async () => {
    const s = fakeSource("mail", [item("velka", "x".repeat(PAGE_CHARS + 1))]);
    const stdout = stream(readBatchEvent(1), readBatchEvent(2), writeEvent("d.md"));
    const localDir = tmp();
    const r = await makeKbBatch(deps({ localDir, sources: [s.src], spawn: fakeSpawn({ stdout }).fn })).runOnce(BIG);
    expect(r.pages).toBe(2);
    expect(r.ok).toBe(true);
    expect(readProgress(localDir, "mail").done).toEqual(["velka"]);
    expect(r.note).toMatch(/väčš/i);
    expect(r.note).toContain("velka");
    expect(r.note).toContain(String(PAGE_CHARS));
    expect(r.note).toMatch(/čast/i);
  });

  it("vynechaná PROSTREDNÁ časť delenej položky je zlyhanie a postup sa nepohne", async () => {
    // Položka na tri časti = tri strany. Model prečíta prvú a tretiu, prostrednú vynechá:
    // bez kontroly by sa celá položka označila za hotovú a jej stred by sa stratil navždy.
    const localDir = tmp();
    const s = fakeSource("mail", [item("dlha", "x".repeat(PAGE_CHARS * 2 + 10))]);
    const stdout = stream(readBatchEvent(1), readBatchEvent(3), writeEvent("d.md"));
    const r = await makeKbBatch(deps({ localDir, sources: [s.src], spawn: fakeSpawn({ stdout }).fn })).runOnce(BIG);
    expect(r.pages).toBe(3);
    expect(r.pagesMissing).toEqual([2]);
    expect(r.ok).toBe(false);
    expect(r.note).toContain("neprečítaná strana 2");
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
  });

  it("delená položka prejde, keď model prečíta všetky jej časti", async () => {
    const localDir = tmp();
    const s = fakeSource("mail", [item("dlha", "x".repeat(PAGE_CHARS * 2 + 10))]);
    const stdout = stream(readBatchEvent(1), readBatchEvent(2), readBatchEvent(3), writeEvent("d.md"));
    const r = await makeKbBatch(deps({ localDir, sources: [s.src], spawn: fakeSpawn({ stdout }).fn })).runOnce(BIG);
    expect(r.ok).toBe(true);
    expect(r.pagesMissing).toEqual([]);
    expect(readProgress(localDir, "mail").done).toEqual(["dlha"]);
  });

  it("predvolený strop dávky je 60 000 znakov a je násobkom strany", () => {
    expect(DEFAULT_MAX_CHARS).toBe(60_000);
    expect(DEFAULT_MAX_CHARS % PAGE_CHARS).toBe(0);
  });
});

// ── minory odložené na po prvom behu ─────────────────────────────────────────
describe("pozostatky po spadnutom behu", () => {
  it("dočasné súbory po páde v okne pred rename sa uklidia a povie sa to", async () => {
    const localDir = tmp();
    mkdirSync(localDir, { recursive: true });
    // Presne tvar, aký zostane po páde medzi writeFileSync a renameSync.
    const leftovers = [
      `progress-mail.json.tmp-1234-a1b2c3d4`,
      `rotacia.json.tmp-999-0f0f0f0f`,
    ];
    for (const n of leftovers) writeFileSync(join(localDir, n), "{}");
    // Veci, ktoré sa smú dotknuté nesmú byť.
    writeFileSync(join(localDir, "overwrites.log"), "{}\n");
    writeFileSync(join(localDir, "poznamka.tmp"), "x");
    const lines: string[] = [];
    const r = await makeKbBatch(deps({ localDir, log: (l) => lines.push(l) })).runOnce(10_000);
    expect(r.ok).toBe(true);
    for (const n of leftovers) expect(existsSync(join(localDir, n)), n).toBe(false);
    expect(existsSync(join(localDir, "overwrites.log"))).toBe(true);
    expect(existsSync(join(localDir, "poznamka.tmp"))).toBe(true);
    expect(lines.join(" ")).toMatch(/pozostatky po spadnutom behu/);
  });

  it("bez pozostatkov sa o nich nehovorí", async () => {
    const lines: string[] = [];
    await makeKbBatch(deps({ localDir: tmp(), log: (l) => lines.push(l) })).runOnce(10_000);
    expect(lines.join(" ")).not.toMatch(/pozostat/);
  });
});

describe("zhrnutie sa dá prečítať nahlas", () => {
  it("chybová hláška, ktorá končí bodkou, sa nezlepí s ďalšou vetou", async () => {
    // claude sa nepodarilo spustiť: detail končí bodkou a za ním išlo „ — dávka …".
    const spawn: SpawnFn = () => {
      throw new Error("spawn ENOENT");
    };
    const r = await makeKbBatch(deps({ localDir: tmp(), spawn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.note).not.toMatch(/\.\s+—/);
    expect(r.note).toMatch(/Zlyhanie behu: claude sa nepodarilo spustiť: spawn ENOENT\. Dávka /);
  });

  it("hláška bez bodky dostane bodku, nie zlepenú vetu", async () => {
    // Zastavenie na nástrojoch: detail končí zoznamom nástrojov bez interpunkcie.
    const stdout =
      JSON.stringify({
        type: "system",
        subtype: "init",
        tools: ["mcp__kb__kb_write", "Read"],
        mcp_servers: [{ name: "kb", status: "connected" }],
      }) + "\n";
    const r = await makeKbBatch(deps({ localDir: tmp(), spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.note).toMatch(/Read\. Postup sa nezmenil\./);
  });

  it("keď zlyhali všetky volania, nepovie sa to dvakrát", async () => {
    const stdout =
      [
        INIT_OK,
        readBatchEvent(1),
        writeEvent("a.md", "toolu_1"),
        toolResult("toolu_1", { is_error: true }),
        writeEvent("b.md", "toolu_2"),
        toolResult("toolu_2", { is_error: true }),
        RESULT_OK,
      ].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir: tmp(), spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.writes).toBe(0);
    expect(r.writeCalls).toBe(2);
    expect(r.note).toMatch(/každé volanie skončilo chybou nástroja/);
    // Doteraz za tým ešte raz: „Z toho 2 volania skončili chybou nástroja (do KB sa nedostali)."
    expect(r.note).not.toMatch(/Z toho .* chybou nástroja/);
    expect(r.note.match(/chybou nástroja/g)).toHaveLength(1);
  });

  it("pri čiastočnom úspechu sa počet zlyhaných volaní povie práve raz", async () => {
    const stdout =
      [
        INIT_OK,
        readBatchEvent(1),
        writeEvent("a.md", "toolu_1"),
        toolResult("toolu_1"),
        writeEvent("b.md", "toolu_2"),
        toolResult("toolu_2", { is_error: true }),
        RESULT_OK,
      ].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir: tmp(), spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(r.note.match(/chybou nástroja/g)).toHaveLength(1);
    expect(r.note).toMatch(/dokončil 1 zápis témy/);
  });

  it("dva zápisy tej istej témy sú dva zápisy, nie dve témy", async () => {
    // Z udalostí stream-json sa cesta nečíta, takže „zapísal 2 témy" bolo pri prepise tej istej
    // témy nepravdivé. Teraz sa menujú zápisy.
    const r = await makeKbBatch(deps({ localDir: tmp(), spawn: fakeSpawn({ stdout: okRun(2, "dane.md") }).fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(r.writes).toBe(2);
    expect(r.note).toMatch(/dokončil 2 zápisy tém \(volaní kb_write: 2\)/);
    expect(r.note).not.toMatch(/zapísal 2 témy/);
  });
});

// Dávka, z ktorej model po prečítaní celého materiálu nenapísal nič, NIE JE porucha: je to jeho
// rozhodnutie, že v nej nie je nič, čo by v témach už nebolo. Pôvodná poistka to brala ako zlyhanie
// a 8. 12. 2026 o 00:58 na tom zastavila nočný beh — zvyšných päť hodín noci sa nedialo nič. Hranica
// medzi rozhodnutím a poruchou je čítanie: kto dávku celú prečítal, rozhodol sa; kto nie, spadol.
describe("dávka bez zápisu, ktorú model celú prečítal", () => {
  const prazdneLog = (localDir: string) => join(localDir, "prazdne.log");
  const resultText = (text: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text });

  it("je úspech a postup sa posunie, takže beh pokračuje ďalšou dávkou", async () => {
    const localDir = tmp();
    const stdout = [INIT_OK, readBatchEvent(1), RESULT_OK].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir, spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(r.empty).toBe(true);
    expect(r.writes).toBe(0);
    expect(r.writeCalls).toBe(0);
    expect(r.processed).toBe(2);
    expect(readProgress(localDir, "mail").done.sort()).toEqual(["m1", "m2"]);
  });

  it("zhrnutie povie, že sa nič nezapísalo, a nevydáva to za zápis", async () => {
    const localDir = tmp();
    const stdout = [INIT_OK, readBatchEvent(1), RESULT_OK].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir, spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.note).toMatch(/nenapísal nič|nič nezapísal/i);
    expect(r.note).not.toMatch(/zápis(y|ov)? tém/);
    expect(r.note).toContain("prazdne.log");
  });

  it("položky aj odpoveď modelu idú do prazdne.log, aby sa dali pustiť znova", async () => {
    const localDir = tmp();
    const stdout = [INIT_OK, readBatchEvent(1), resultText("V tejto dávke nie je nič nové.")].join("\n") + "\n";
    await makeKbBatch(deps({ localDir, spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    const zapis = JSON.parse(readFileSync(prazdneLog(localDir), "utf8").trim()) as {
      ts: string;
      source: string;
      ids: string[];
      chars: number;
      reply: string;
    };
    expect(zapis.source).toBe("mail");
    expect(zapis.ids.sort()).toEqual(["m1", "m2"]);
    expect(zapis.chars).toBeGreaterThan(0);
    expect(zapis.reply).toContain("nič nové");
    expect(zapis.ts).toBe("2026-02-03T10:00:00.000Z");
  });

  it("profil sa neprepočítava — niet z čoho", async () => {
    const { PROFILE_PATH } = await import("../../lib/kb/profile.js");
    const { store, files } = fakeStore({ "a.md": "# A\n\nFakt. [isté] „x“ (chat, 2026-01-01)\n" });
    const stdout = [INIT_OK, readBatchEvent(1), RESULT_OK].join("\n") + "\n";
    await makeKbBatch(deps({ store, spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(files.has(PROFILE_PATH)).toBe(false);
  });

  it("neprečítaná dávka bez zápisu ostáva zlyhaním a do prazdne.log sa nedostane", async () => {
    // Toto je tá druhá strana hranice: bez čítania nejde o rozhodnutie, ale o spadnutý beh.
    const localDir = tmp();
    const stdout = [INIT_OK, RESULT_OK].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir, spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.empty).toBeFalsy();
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    expect(existsSync(prazdneLog(localDir))).toBe(false);
  });

  it("volania kb_write, ktoré skončili chybou, sú ďalej zlyhanie (výpadok Drive, nie rozhodnutie)", async () => {
    const localDir = tmp();
    const stdout =
      [INIT_OK, readBatchEvent(1), writeEvent("dane.md", "toolu_1"), toolResult("toolu_1", { is_error: true }), RESULT_OK].join("\n") + "\n";
    const r = await makeKbBatch(deps({ localDir, spawn: fakeSpawn({ stdout }).fn })).runOnce(10_000);
    expect(r.ok).toBe(false);
    expect(r.empty).toBeFalsy();
    expect(existsSync(progressPathFor(localDir, "mail"))).toBe(false);
    expect(existsSync(prazdneLog(localDir))).toBe(false);
  });

  it("úspešná dávka so zápisom nie je prázdna", async () => {
    const r = await makeKbBatch(deps({ spawn: fakeSpawn({ stdout: okRun() }).fn })).runOnce(10_000);
    expect(r.ok).toBe(true);
    expect(r.empty).toBeFalsy();
  });
});

// Prázdna dávka je v poriadku raz. Keď je prázdna každá, korpus sa buď vyčerpal, alebo (horšie) je
// pokazený prompt či server a beh by mlčky prebehol celý korpus bez jediného zápisu. Preto stopka.
describe("stopka na prázdne dávky za sebou", () => {
  it("štyri prázdne dávky za sebou beh nezastavia, piata áno", () => {
    const b = createEmptyBreaker(5);
    expect([1, 2, 3, 4].map(() => b.seen(true))).toEqual([false, false, false, false]);
    expect(b.seen(true)).toBe(true);
  });

  it("dávka so zápisom počítadlo vynuluje", () => {
    const b = createEmptyBreaker(3);
    b.seen(true);
    b.seen(true);
    expect(b.seen(false)).toBe(false);
    expect(b.seen(true)).toBe(false);
    expect(b.seen(true)).toBe(false);
    expect(b.seen(true)).toBe(true);
  });

  it("pozná vlastný počet, aby sa dal pomenovať v zhrnutí", () => {
    const b = createEmptyBreaker(5);
    b.seen(true);
    b.seen(true);
    expect(b.count).toBe(2);
    expect(b.limit).toBe(5);
  });
});

// Táto zmena presunula hranicu aj pri priveľkej položke a je lepšie to mať ako test než v hlave.
describe("priveľká položka po zmene poistky", () => {
  it("prečítaná a bez zápisu ide ako prázdna dávka do prazdne.log, nie do oversized.log", async () => {
    const localDir = tmp();
    const big = item("velka", "x".repeat(50));
    const stdout = [INIT_OK, readBatchEvent(1), RESULT_OK].join("\n") + "\n";
    const r = await makeKbBatch(
      deps({ localDir, sources: [fakeSource("mail", [big]).src], spawn: fakeSpawn({ stdout }).fn }),
    ).runOnce(10);
    expect(r.ok).toBe(true);
    expect(r.empty).toBe(true);
    expect(readProgress(localDir, "mail").done).toEqual(["velka"]);
    expect(existsSync(join(localDir, "prazdne.log"))).toBe(true);
    expect(existsSync(join(localDir, "oversized.log"))).toBe(false);
  });

  it("neprečítaná a bez zápisu ide ďalej do oversized.log a dôvod menuje strany", async () => {
    // Strata, ktorú beriem vedome: inak by taká položka zablokovala celý korpus za sebou.
    const localDir = tmp();
    const big = item("velka", "x".repeat(50));
    const stdout = [INIT_OK, RESULT_OK].join("\n") + "\n";
    const r = await makeKbBatch(
      deps({ localDir, sources: [fakeSource("mail", [big]).src], spawn: fakeSpawn({ stdout }).fn }),
    ).runOnce(10);
    expect(r.ok).toBe(false);
    expect(readProgress(localDir, "mail").done).toEqual(["velka"]);
    const log = JSON.parse(readFileSync(join(localDir, "oversized.log"), "utf8").trim()) as { why: string };
    expect(log.why).toMatch(/stran/i);
    expect(existsSync(join(localDir, "prazdne.log"))).toBe(false);
  });
});

// Smyčka je to miesto, kde sa rozhoduje, či nočný beh pokračuje. Práve ona 8. 12. zastavila beh na
// prvej prázdnej dávke, takže jej chovanie musí byť pripnuté testami, nie prečítané z kódu.
describe("runBatchLoop", () => {
  const vysledok = (over: Partial<BatchRunResult> = {}): BatchRunResult => ({
    ok: true,
    processed: 2,
    note: "nota",
    writes: 1,
    writeCalls: 1,
    shrinkAttempts: 0,
    shrinkAttemptsTotal: 0,
    droppedAfterGet: 0,
    pages: 1,
    pagesMissing: [],
    ...over,
  });
  const smycka = (vysledky: BatchRunResult[], all = true, limit = 5) => {
    const log: string[] = [];
    let i = 0;
    const p = runBatchLoop({
      runOnce: async () => vysledky[Math.min(i++, vysledky.length - 1)],
      log: (s) => log.push(s),
      all,
      breaker: createEmptyBreaker(limit),
    });
    return { p, log, pocet: () => i };
  };

  it("prázdna dávka beh NEZASTAVÍ — ide sa ďalej", async () => {
    const prazdna = vysledok({ empty: true, writes: 0, writeCalls: 0 });
    const s = smycka([prazdna, prazdna, vysledok({ processed: 0 })]);
    expect(await s.p).toBe(false);
    expect(s.pocet()).toBe(3);
  });

  it("päť prázdnych dávok za sebou beh zastaví a povie prečo", async () => {
    const prazdna = vysledok({ empty: true, writes: 0, writeCalls: 0 });
    const s = smycka([prazdna]);
    expect(await s.p).toBe(true);
    expect(s.pocet()).toBe(5);
    expect(s.log.at(-1)).toMatch(/zastavený/i);
    expect(s.log.at(-1)).toContain("prazdne.log");
    expect(s.log.at(-1)).toContain("5 dávok");
  });

  it("zápis medzi prázdnymi dávkami stopku odloží", async () => {
    const prazdna = vysledok({ empty: true, writes: 0, writeCalls: 0 });
    const so_zapisom = vysledok();
    const s = smycka([prazdna, prazdna, prazdna, prazdna, so_zapisom, prazdna]);
    expect(await s.p).toBe(true);
    expect(s.pocet()).toBe(10); // 4 prázdne, zápis (nula), potom 5 prázdnych
  });

  it("bez --vsetky prejde práve jedna dávka", async () => {
    const s = smycka([vysledok(), vysledok()], false);
    expect(await s.p).toBe(false);
    expect(s.pocet()).toBe(1);
  });

  it("zlyhanie dávku nezopakuje a beh ohlási ako zlyhaný", async () => {
    const s = smycka([vysledok({ ok: false, processed: 0 }), vysledok()]);
    expect(await s.p).toBe(true);
    expect(s.pocet()).toBe(1);
  });

  it("vyčerpaný korpus (processed 0) smyčku ukončí bez zlyhania", async () => {
    const s = smycka([vysledok({ processed: 0 })]);
    expect(await s.p).toBe(false);
    expect(s.pocet()).toBe(1);
  });
});
