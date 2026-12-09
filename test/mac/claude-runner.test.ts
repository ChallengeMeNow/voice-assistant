import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { makeClaudeRunner, BUILTIN_TOOLS_DENY, type ChildLike, type SpawnFn } from "../../mac/claude-runner.js";
import { MAC_SYSTEM_PROMPT } from "../../mac/system-prompt.js";

interface FakeOpts {
  stdout?: string;
  stderr?: string;
  code?: number;
  never?: boolean;
  error?: Error;
}

function fakeSpawn(o: FakeOpts = {}) {
  const calls: { command: string; args: string[]; options: Parameters<SpawnFn>[2] }[] = [];
  const kills: string[] = [];
  const fn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    const ee = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = {
      stdout,
      stderr,
      on: (ev: string, cb: (...a: never[]) => void) => ee.on(ev, cb as never),
      kill: (sig?: NodeJS.Signals) => {
        kills.push(String(sig));
        ee.emit("close", null, sig ?? "SIGTERM");
        return true;
      },
    } as unknown as ChildLike;
    queueMicrotask(() => {
      if (o.never) return;
      if (o.error) return void ee.emit("error", o.error);
      if (o.stdout) stdout.write(o.stdout);
      if (o.stderr) stderr.write(o.stderr);
      setImmediate(() => ee.emit("close", o.code ?? 0, null));
    });
    return child;
  };
  return { fn, calls, kills };
}

afterEach(() => vi.useRealTimers());

describe("makeClaudeRunner", () => {
  it("úspešný beh vráti odpoveď", async () => {
    const f = fakeSpawn({ stdout: "Funguje" });
    const r = await makeClaudeRunner(f.fn).run("ahoj", "/repo");
    expect(r).toEqual({ kind: "ok", reply: "Funguje" });
  });

  it("odpoveď sa trimne, ale inak nemení", async () => {
    const f = fakeSpawn({ stdout: "\n  Máš 3 maily.\nDruhý riadok.  \n\n" });
    const r = await makeClaudeRunner(f.fn).run("x", "/repo");
    expect(r).toEqual({ kind: "ok", reply: "Máš 3 maily.\nDruhý riadok." });
  });

  it("hláška o vypršanom prihlásení na stdout s nenulovým exit kódom sa rozpozná osobitne", async () => {
    const f = fakeSpawn({ stdout: "Failed to authenticate: OAuth session expired and could not be refreshed", code: 1 });
    expect((await makeClaudeRunner(f.fn).run("x", "/repo")).kind).toBe("auth-expired");
  });

  it("exit 0 a 'OAuth session expired' iba na stdout je bežná odpoveď, nie auth-expired", async () => {
    const txt = "Hláška OAuth session expired znamená, že platnosť prihlásenia skončila.";
    const f = fakeSpawn({ stdout: txt, code: 0 });
    expect(await makeClaudeRunner(f.fn).run("čo znamená OAuth session expired", "/repo")).toEqual({
      kind: "ok",
      reply: txt,
    });
  });

  it("hláška na stderr pri exit 0 je auth-expired", async () => {
    const f = fakeSpawn({ stdout: "x", stderr: "OAuth session expired", code: 0 });
    expect((await makeClaudeRunner(f.fn).run("x", "/repo")).kind).toBe("auth-expired");
  });

  it("hláška o vypršanom prihlásení na stderr s nenulovým exit kódom je auth-expired, nie error", async () => {
    const f = fakeSpawn({ stderr: "Failed to authenticate: OAuth session expired and could not be refreshed", code: 1 });
    expect(await makeClaudeRunner(f.fn).run("x", "/repo")).toEqual({ kind: "auth-expired" });
  });

  it("iná chyba sa vráti ako error aj s detailom", async () => {
    const f = fakeSpawn({ stderr: "Connection reset by peer", code: 2 });
    const r = await makeClaudeRunner(f.fn).run("x", "/repo");
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.detail).toContain("Connection reset by peer");
      expect(r.detail).toContain("2");
    }
  });

  // F9: vyčerpaný limit predplatného má vlastnú značku, nie generické „skončil s kódom 1"
  it("vyčerpaný limit (nenulový exit) je limit-reached, nie generická chyba", async () => {
    const f = fakeSpawn({ stderr: "Rate limit reached", code: 1 });
    expect(await makeClaudeRunner(f.fn).run("x", "/repo")).toEqual({ kind: "limit-reached" });
    const g = fakeSpawn({ stdout: "5-hour limit reached ∙ resets 3pm", code: 1 });
    expect(await makeClaudeRunner(g.fn).run("x", "/repo")).toEqual({ kind: "limit-reached" });
  });

  it("exit 0 a veta o limite v odpovedi je bežná odpoveď, nie limit-reached", async () => {
    const f = fakeSpawn({ stdout: "Rate limit reached znamená, že si minul kvótu.", code: 0 });
    expect((await makeClaudeRunner(f.fn).run("x", "/repo")).kind).toBe("ok");
  });

  // F7: stderr nesmie zmiznúť, keď je stdout neprázdny
  it("nenulový exit: detail nesie stderr AJ stdout", async () => {
    const f = fakeSpawn({ stdout: "čiastočný výstup", stderr: "skutočná príčina: chýba token", code: 3 });
    const r = await makeClaudeRunner(f.fn).run("x", "/repo");
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.detail).toContain("skutočná príčina: chýba token");
      expect(r.detail).toContain("čiastočný výstup");
    }
  });

  // F8: zachytený výstup má strop
  it("obrovský výstup sa zachytí iba po strop (64 KiB), odpoveď ostane použiteľná", async () => {
    const f = fakeSpawn({ stdout: "a".repeat(1_000_000), code: 0 });
    const r = await makeClaudeRunner(f.fn).run("x", "/repo");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.reply.length).toBe(64 * 1024);
  });

  it("nenulový exit bez výstupu je error, nie ok", async () => {
    const f = fakeSpawn({ code: 1 });
    expect((await makeClaudeRunner(f.fn).run("x", "/repo")).kind).toBe("error");
  });

  it("prázdna odpoveď pri exit 0 je error (do reči by išlo ticho)", async () => {
    const f = fakeSpawn({ stdout: "  \n", code: 0 });
    expect((await makeClaudeRunner(f.fn).run("x", "/repo")).kind).toBe("error");
  });

  it("zlyhanie spawnu (napr. claude nie je na PATH) je error", async () => {
    const f = fakeSpawn({ error: new Error("spawn claude ENOENT") });
    const r = await makeClaudeRunner(f.fn).run("x", "/repo");
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.detail).toContain("ENOENT");
  });

  it("cwd sa preposiela do spawnu a config je absolútna cesta v ňom", async () => {
    const f = fakeSpawn({ stdout: "ok" });
    await makeClaudeRunner(f.fn).run("x", "/repo/koren");
    expect(f.calls[0].options.cwd).toBe("/repo/koren");
    const i = f.calls[0].args.indexOf("--mcp-config");
    expect(f.calls[0].args[i + 1]).toBe("/repo/koren/mac/mcp.json");
  });

  it("zloží presný príkaz: claude -p, config, strict, tools, disallowedTools, allowedTools, system prompt, `--`, prompt posledný", async () => {
    const f = fakeSpawn({ stdout: "ok" });
    await makeClaudeRunner(f.fn).run("-pozri maily", "/r");
    expect(f.calls[0].command).toBe("claude");
    expect(f.calls[0].args).toEqual([
      "-p",
      "--mcp-config",
      "/r/mac/mcp.json",
      "--strict-mcp-config",
      "--tools",
      "",
      "--disallowedTools",
      BUILTIN_TOOLS_DENY.join(","),
      "--allowedTools",
      "mcp__asistent",
      "--append-system-prompt",
      MAC_SYSTEM_PROMPT,
      "--",
      "-pozri maily",
    ]);
    expect(f.calls[0].options.detached).toBe(true);
    expect(f.calls[0].options.stdio).toEqual(["ignore", "pipe", "pipe"]);
  });

  it("do potomka nepustí ANTHROPIC_API_KEY (musí ísť pod predplatné)", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "tok");
    try {
      const f = fakeSpawn({ stdout: "ok" });
      await makeClaudeRunner(f.fn).run("x", "/r");
      expect(f.calls[0].options.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(f.calls[0].options.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(f.calls[0].options.env.PATH).toBe(process.env.PATH);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("zamrznutý beh sa po limite zabije a vráti slovenský error o časovom limite", async () => {
    vi.useFakeTimers();
    const f = fakeSpawn({ never: true });
    const p = makeClaudeRunner(f.fn, { timeoutMs: 5_000 }).run("x", "/r");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(f.kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    const r = await p;
    expect(f.kills).toEqual(["SIGKILL"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.detail).toMatch(/Časový limit/);
  });

  it("po úspešnom behu sa časovač zruší (nezabíja nič neskôr)", async () => {
    vi.useFakeTimers();
    const f = fakeSpawn({ stdout: "hotovo" });
    const p = makeClaudeRunner(f.fn, { timeoutMs: 5_000 }).run("x", "/r");
    await vi.advanceTimersByTimeAsync(10);
    expect(await p).toEqual({ kind: "ok", reply: "hotovo" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.kills).toEqual([]);
  });
});
