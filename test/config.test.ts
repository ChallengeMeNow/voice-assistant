import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config.js";

const base = { WEBHOOK_SECRET: "0123456789abcdef0123", ANTHROPIC_API_KEY: "sk-test", HOME: "/home/x" };

describe("loadConfig", () => {
  it("vráti default hodnoty pri minimálnom env", () => {
    const cfg = loadConfig({ ...base });
    expect(cfg.port).toBe(8787);
    expect(cfg.webhookSecret).toBe(base.WEBHOOK_SECRET);
    expect(cfg.ideasDir).toBe("/home/x/Documents/napady");
    expect(cfg.reposRoot).toBe("/home/x/Documents/GitHub");
    expect(cfg.sessionStorePath).toBe("/home/x/.hlasovy-asistent/sessions.json");
  });

  it("hodí chybu ak chýba WEBHOOK_SECRET", () => {
    expect(() => loadConfig({ ANTHROPIC_API_KEY: "sk", HOME: "/h" })).toThrow(/WEBHOOK_SECRET/);
  });

  it("hodí chybu ak je WEBHOOK_SECRET krátky", () => {
    expect(() => loadConfig({ ...base, WEBHOOK_SECRET: "short" })).toThrow(/WEBHOOK_SECRET/);
  });

  it("NEvyžaduje ANTHROPIC_API_KEY (beh na Claude Max auth)", () => {
    const cfg = loadConfig({ WEBHOOK_SECRET: base.WEBHOOK_SECRET, HOME: "/h" });
    expect(cfg.anthropicApiKey).toBeUndefined();
  });

  it("prevezme ANTHROPIC_API_KEY ak je nastavený", () => {
    expect(loadConfig({ ...base }).anthropicApiKey).toBe("sk-test");
  });

  it("hodí chybu ak PORT nie je kladné číslo", () => {
    expect(() => loadConfig({ ...base, PORT: "-1" })).toThrow(/PORT/);
  });
});
