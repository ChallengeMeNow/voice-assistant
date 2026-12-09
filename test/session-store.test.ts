import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/session-store.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "ss-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("SessionStore", () => {
  it("vráti undefined pre neznámy kontext", async () => {
    const s = new SessionStore(join(dir, "sessions.json"));
    expect(await s.get("auto")).toBeUndefined();
  });

  it("uloží a prečíta sessionId", async () => {
    const s = new SessionStore(join(dir, "sessions.json"));
    await s.set("auto", "sess-123");
    expect(await s.get("auto")).toBe("sess-123");
  });

  it("perzistuje medzi inštanciami", async () => {
    const path = join(dir, "nested", "sessions.json");
    const a = new SessionStore(path);
    await a.set("auto", "sess-abc");
    const b = new SessionStore(path);
    expect(await b.get("auto")).toBe("sess-abc");
  });

  it("prepíše existujúci kontext novým sessionId", async () => {
    const s = new SessionStore(join(dir, "sessions.json"));
    await s.set("auto", "old");
    await s.set("auto", "new");
    expect(await s.get("auto")).toBe("new");
  });
});
