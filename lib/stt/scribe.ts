// ElevenLabs Scribe — prepis reči na text (speech-to-text).
// Nahrádza nepresné Apple diktovanie; zvláda slovenčinu aj SK+EN mix (programátorské termíny).

export interface SttConfig {
  apiKey: string;
  model: string; // scribe_v1
  language?: string; // "sk" = bias na slovenčinu; prázdne = autodetekcia
}

export interface Stt {
  transcribe(audioB64: string): Promise<string>;
}

export function makeScribe(cfg: SttConfig, fetchImpl: typeof fetch = fetch): Stt {
  return {
    async transcribe(audioB64: string): Promise<string> {
      const bytes = Buffer.from(audioB64, "base64");
      const form = new FormData();
      form.append("model_id", cfg.model);
      if (cfg.language) form.append("language_code", cfg.language);
      // Skratka nahráva m4a (AAC); názov súboru pomáha serveru určiť formát.
      form.append("file", new Blob([new Uint8Array(bytes)], { type: "audio/mp4" }), "audio.m4a");
      const res = await fetchImpl("https://api.elevenlabs.io/v1/speech-to-text", {
        method: "POST",
        headers: { "xi-api-key": cfg.apiKey }, // content-type nastaví FormData (boundary)
        body: form,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Scribe ${res.status}: ${detail.slice(0, 300)}`);
      }
      const data = (await res.json()) as { text?: string };
      return (data.text ?? "").trim();
    },
  };
}
