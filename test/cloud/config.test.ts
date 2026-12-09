import { describe, it, expect } from "vitest";
import { loadCloudConfig } from "../../lib/config.js";

const base = { WEBHOOK_SECRET: "0123456789abcdef0123", ANTHROPIC_API_KEY: "sk-test" };

describe("loadCloudConfig", () => {
  it("vráti hodnoty a prázdne defaulty pre voliteľné", () => {
    const c = loadCloudConfig({ ...base });
    expect(c.webhookSecret).toBe(base.WEBHOOK_SECRET);
    expect(c.anthropicApiKey).toBe("sk-test");
    expect(c.redisUrl).toBe("");
    expect(c.ideasDocId).toBe("");
    expect(c.model).toBe("claude-haiku-4-5");
  });

  // R34: mostík na Mac sa nesmie zapnúť sám. Upstash premenné produkcia už má, takže
  // bez tohto prepínača by prvý deploy zmenil chovanie produkcie.
  it("mostík je bez MAC_BRIDGE_ENABLED VYPNUTÝ, aj keď je Upstash nastavený", () => {
    const c = loadCloudConfig({
      ...base,
      UPSTASH_REDIS_REST_URL: "https://x.upstash.example",
      UPSTASH_REDIS_REST_TOKEN: "t",
    });
    expect(c.redisUrl).not.toBe("");
    expect(c.bridgeEnabled).toBe(false);
  });

  it("MAC_BRIDGE_ENABLED zapne mostík iba pri 1 alebo true", () => {
    for (const v of ["1", "true", "TRUE", " true "]) {
      expect(loadCloudConfig({ ...base, MAC_BRIDGE_ENABLED: v }).bridgeEnabled).toBe(true);
    }
    for (const v of ["", "0", "false", "ano", "yes", "on"]) {
      expect(loadCloudConfig({ ...base, MAC_BRIDGE_ENABLED: v }).bridgeEnabled).toBe(false);
    }
  });

  it("ANTHROPIC_MODEL prepíše default model", () => {
    expect(loadCloudConfig({ ...base, ANTHROPIC_MODEL: "claude-sonnet-5" }).model).toBe("claude-sonnet-5");
  });
  it("hodí chybu ak chýba WEBHOOK_SECRET", () => {
    expect(() => loadCloudConfig({ ANTHROPIC_API_KEY: "sk" })).toThrow(/WEBHOOK_SECRET/);
  });
  it("hodí chybu ak je WEBHOOK_SECRET krátky", () => {
    expect(() => loadCloudConfig({ ...base, WEBHOOK_SECRET: "short" })).toThrow(/WEBHOOK_SECRET/);
  });
  it("hodí chybu ak chýba ANTHROPIC_API_KEY", () => {
    expect(() => loadCloudConfig({ WEBHOOK_SECRET: base.WEBHOOK_SECRET })).toThrow(/ANTHROPIC_API_KEY/);
  });
  it("prečíta Upstash integračné názvy (prefix + KV_REST_API_*)", () => {
    const c = loadCloudConfig({
      ...base,
      UPSTASH_REDIS_REST_KV_REST_API_URL: "https://x.upstash.example",
      UPSTASH_REDIS_REST_KV_REST_API_TOKEN: "tok",
    });
    expect(c.redisUrl).toBe("https://x.upstash.example");
    expect(c.redisToken).toBe("tok");
  });

  it("preberie voliteľné env keď sú", () => {
    const c = loadCloudConfig({ ...base, UPSTASH_REDIS_REST_URL: "u", UPSTASH_REDIS_REST_TOKEN: "t", IDEAS_DOC_ID: "d", GOOGLE_SA_KEY: "{}" });
    expect(c.redisUrl).toBe("u");
    expect(c.redisToken).toBe("t");
    expect(c.ideasDocId).toBe("d");
    expect(c.googleSaKey).toBe("{}");
  });
});
