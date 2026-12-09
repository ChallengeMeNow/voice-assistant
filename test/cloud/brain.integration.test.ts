import { describe, it, expect } from "vitest";
import { makeBrain } from "../../lib/brain.js";
import { ConvStore, type KV, type Msg } from "../../lib/conv-store.js";
import type { CloudConfig } from "../../lib/config.js";

const hasKey = !!process.env.ANTHROPIC_API_KEY;

function fakeKV(): KV {
  const m = new Map<string, Msg[]>();
  return { async get(k) { return m.get(k) ?? null; }, async set(k, v) { m.set(k, v); } };
}

describe.runIf(hasKey)("brain (integračný)", () => {
  it("odpovie a pamätá si predošlý ťah", async () => {
    const cfg: CloudConfig = {
      webhookSecret: "x".repeat(16),
      anthropicApiKey: process.env.ANTHROPIC_API_KEY!,
      model: "claude-haiku-4-5",
      redisUrl: "", redisToken: "", ideasDocId: "", googleSaKey: "", bridgeEnabled: false,
      mailAccounts: "", oauthClientId: "", oauthClientSecret: "", oauthRefreshToken: "",
      calendarTz: "Europe/Bratislava", calendarDefaultAccount: "", chatAccounts: "", myName: "",
      elevenlabsApiKey: "", elevenlabsVoiceId: "", elevenlabsModel: "", elevenlabsFormat: "",
      elevenlabsSttModel: "", elevenlabsSttLanguage: "",
      todoistToken: "", githubToken: "", githubOwner: "",
    };
    const conv = new ConvStore(fakeKV());
    const ask = makeBrain(cfg, conv);
    await ask("auto", "Volám sa Marek. Zapamätaj si to.");
    const reply = await ask("auto", "Ako sa volám? Odpovedz jedným slovom.");
    expect(reply.toLowerCase()).toContain("marek");
  }, 60_000);
});
