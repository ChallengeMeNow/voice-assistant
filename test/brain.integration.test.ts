import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBrain } from "../src/brain.js";
import { SessionStore } from "../src/session-store.js";
import type { Config } from "../src/config.js";

const hasKey = !!process.env.ANTHROPIC_API_KEY;

describe.runIf(hasKey)("brain (integračný)", () => {
  let dir: string;
  let cfg: Config;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "brain-"));
    cfg = {
      port: 8787,
      webhookSecret: "x".repeat(16),
      anthropicApiKey: process.env.ANTHROPIC_API_KEY!,
      ideasDir: join(dir, "napady"),
      reposRoot: dir,
      sessionStorePath: join(dir, "sessions.json"),
    };
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("odpovie a nadviaže na predošlú session (pamätá si meno)", async () => {
    const store = new SessionStore(cfg.sessionStorePath);
    const ask = makeBrain(cfg, store);
    await ask("auto", "Volám sa Marek. Zapamätaj si to.");
    const reply = await ask("auto", "Ako sa volám? Odpovedz jedným slovom.");
    expect(reply.toLowerCase()).toContain("marek");
    expect(await store.get("auto")).toBeTypeOf("string");
  }, 120_000);
});
