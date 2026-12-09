import { describe, it, expect } from "vitest";
import { makeScribe } from "../../../lib/stt/scribe.js";

function fakeFetch(status: number, body: unknown, capture?: (url: string, init: RequestInit) => void) {
  return (async (url: unknown, init: unknown) => {
    capture?.(String(url), init as RequestInit);
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() { return body; },
      async text() { return JSON.stringify(body); },
    };
  }) as unknown as typeof fetch;
}

describe("Scribe STT", () => {
  it("pošle multipart s model_id + jazykom a vráti prepis", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const stt = makeScribe(
      { apiKey: "k", model: "scribe_v1", language: "sk" },
      fakeFetch(200, { text: " Ahoj svet. " }, (u, i) => { seenUrl = u; seenInit = i; }),
    );
    const audio = Buffer.from("fake-audio").toString("base64");
    const out = await stt.transcribe(audio);
    expect(seenUrl).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect((seenInit?.headers as Record<string, string>)["xi-api-key"]).toBe("k");
    const form = seenInit?.body as FormData;
    expect(form.get("model_id")).toBe("scribe_v1");
    expect(form.get("language_code")).toBe("sk");
    expect(form.get("file")).toBeInstanceOf(Blob);
    expect(out).toBe("Ahoj svet."); // trimované
  });

  it("bez jazyka language_code neposiela (autodetekcia)", async () => {
    let form: FormData | undefined;
    const stt = makeScribe(
      { apiKey: "k", model: "scribe_v1" },
      fakeFetch(200, { text: "x" }, (_u, i) => { form = i.body as FormData; }),
    );
    await stt.transcribe(Buffer.from("a").toString("base64"));
    expect(form?.get("language_code")).toBeNull();
  });

  it("chybu API prevedie na zrozumiteľnú výnimku", async () => {
    const stt = makeScribe({ apiKey: "k", model: "m" }, fakeFetch(401, { detail: "bad key" }));
    await expect(stt.transcribe(Buffer.from("a").toString("base64"))).rejects.toThrow(/Scribe 401/);
  });
});
