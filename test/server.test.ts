import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/server.js";
import type { Config } from "../src/config.js";

const cfg: Config = {
  port: 0, webhookSecret: "s".repeat(16), anthropicApiKey: "sk",
  ideasDir: "/tmp/i", reposRoot: "/tmp/r", sessionStorePath: "/tmp/s.json",
};

let server: ReturnType<typeof createApp>;
let url: string;
let lastCall: { contextKey: string; text: string } | null;

function start(brain: (c: string, t: string) => Promise<string>) {
  server = createApp(cfg, brain);
  return new Promise<void>((res) => {
    server.listen(0, () => {
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      res();
    });
  });
}
afterEach(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => { lastCall = null; });

const auth = { authorization: `Bearer ${cfg.webhookSecret}`, "content-type": "application/json" };

describe("POST /message", () => {
  it("401 bez tokenu", async () => {
    await start(async () => "x");
    const r = await fetch(`${url}/message`, { method: "POST", body: "{}" });
    expect(r.status).toBe(401);
  });

  it("404 pre inú cestu", async () => {
    await start(async () => "x");
    const r = await fetch(`${url}/iné`, { method: "POST", headers: auth, body: "{}" });
    expect(r.status).toBe(404);
  });

  it("400 pri nevalidnom JSON", async () => {
    await start(async () => "x");
    const r = await fetch(`${url}/message`, { method: "POST", headers: auth, body: "{" });
    expect(r.status).toBe(400);
  });

  it("400 pri prázdnom text", async () => {
    await start(async () => "x");
    const r = await fetch(`${url}/message`, { method: "POST", headers: auth, body: JSON.stringify({ text: "  " }) });
    expect(r.status).toBe(400);
  });

  it("200 a odpoveď mozgu; default kontext 'auto'", async () => {
    await start(async (c, t) => { lastCall = { contextKey: c, text: t }; return "ahoj"; });
    const r = await fetch(`${url}/message`, { method: "POST", headers: auth, body: JSON.stringify({ text: "test" }) });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ reply: "ahoj" });
    expect(lastCall).toEqual({ contextKey: "auto", text: "test" });
  });

  it("použije zadaný kontext", async () => {
    await start(async (c, t) => { lastCall = { contextKey: c, text: t }; return "ok"; });
    await fetch(`${url}/message`, { method: "POST", headers: auth, body: JSON.stringify({ text: "t", context: "praca" }) });
    expect(lastCall?.contextKey).toBe("praca");
  });

  it("500 keď mozog hodí", async () => {
    await start(async () => { throw new Error("boom"); });
    const r = await fetch(`${url}/message`, { method: "POST", headers: auth, body: JSON.stringify({ text: "t" }) });
    expect(r.status).toBe(500);
  });
});
