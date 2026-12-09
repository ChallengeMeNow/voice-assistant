// ElevenLabs Text-to-Speech — prevedie text asistenta na prirodzený hlas (mp3).
// Multilingual model zvláda SK + EN mix v jednom hlase.

export interface TtsConfig {
  apiKey: string;
  voiceId: string;
  model: string; // napr. eleven_multilingual_v2 (kvalita) / eleven_turbo_v2_5 (rýchlosť)
  format?: string; // output_format — menší = rýchlejší prenos (default mp3_22050_32, reč v aute)
}

export interface Tts {
  synthesize(text: string): Promise<Uint8Array>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function makeElevenLabs(cfg: TtsConfig, fetchImpl: typeof fetch = fetch): Tts {
  return {
    async synthesize(text: string): Promise<Uint8Array> {
      const url = `https://api.elevenlabs.io/v1/text-to-speech/${cfg.voiceId}?output_format=${cfg.format || "mp3_22050_32"}`;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "xi-api-key": cfg.apiKey,
          "content-type": "application/json",
          accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text,
          model_id: cfg.model,
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`ElevenLabs ${res.status}: ${detail.slice(0, 300)}`);
      }
      return new Uint8Array(await res.arrayBuffer());
    },
  };
}
