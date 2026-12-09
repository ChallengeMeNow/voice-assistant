import { describe, it, expect } from "vitest";
import { makeElevenLabs } from "../../../lib/tts/elevenlabs.js";

function fakeFetch(status: number, bytes: Uint8Array, capture?: (u: string, init: RequestInit) => void) {
  return (async (url: unknown, init: unknown) => {
    capture?.(String(url), init as RequestInit);
    return {
      ok: status >= 200 && status < 300,
      status,
      async arrayBuffer() { return bytes.buffer; },
      async text() { return "err"; },
    };
  }) as unknown as typeof fetch;
}

describe("ElevenLabs TTS", () => {
  it("pošle text na správny voice endpoint a vráti audio bajty", async () => {
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};
    const audio = new Uint8Array([1, 2, 3, 4]);
    const tts = makeElevenLabs(
      { apiKey: "k", voiceId: "VOICE123", model: "eleven_multilingual_v2" },
      fakeFetch(200, audio, (u, init) => {
        seenUrl = u;
        seenBody = JSON.parse(init.body as string);
      }),
    );
    const out = await tts.synthesize("ahoj svet");
    expect(seenUrl).toContain("/text-to-speech/VOICE123");
    expect(seenBody.text).toBe("ahoj svet");
    expect(seenBody.model_id).toBe("eleven_multilingual_v2");
    expect(Array.from(out)).toEqual([1, 2, 3, 4]);
  });

  it("hodí zrozumiteľnú chybu pri neúspechu", async () => {
    const tts = makeElevenLabs(
      { apiKey: "k", voiceId: "V", model: "m" },
      fakeFetch(401, new Uint8Array()),
    );
    await expect(tts.synthesize("x")).rejects.toThrow(/ElevenLabs 401/);
  });
});
