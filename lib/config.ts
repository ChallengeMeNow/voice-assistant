export interface CloudConfig {
  webhookSecret: string;
  anthropicApiKey: string;
  // Model mozgu. Default Haiku 4.5 (lacný, na hlasové úlohy kompetentný).
  // Zdvihni na claude-sonnet-5 cez ANTHROPIC_MODEL, keď kvalita zaškrípe. Kód (Fáza 4) beží na frontier.
  model: string;
  redisUrl: string;
  redisToken: string;
  ideasDocId: string;
  googleSaKey: string;
  // Mail (Fáza 2) — všetko voliteľné; ak MAIL_ACCOUNTS prázdne, mail nástroje sa nezapoja.
  mailAccounts: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthRefreshToken: string;
  // Kalendár (Fáza 3)
  calendarTz: string;
  calendarDefaultAccount: string;
  // Google Chat (Fáza 5) — JSON [{key,email,refreshToken}]; prázdne = chat vypnutý
  chatAccounts: string;
  // Meno používateľa na filtrovanie „kde som označený" (napr. "Jana Nováková"); prázdne = vráti všetky mentiony
  myName: string;
  // ElevenLabs TTS (prirodzený hlas do auta) — prázdny kľúč = TTS vypnuté (fallback na text)
  elevenlabsApiKey: string;
  elevenlabsVoiceId: string;
  elevenlabsModel: string;
  elevenlabsFormat: string;
  elevenlabsSttModel: string;
  elevenlabsSttLanguage: string;
  // Todoist (voliteľné) — prázdny token = todoist nástroje sa nezapoja
  todoistToken: string;
  // GitHub (Fáza 4) — prázdny token = github nástroje sa nezapoja
  githubToken: string;
  githubOwner: string;
  /**
   * Mostík na Mac (R34). DEFAULT VYPNUTÉ a je to zámer: Upstash premenné má produkcia dávno
   * (stoja na nich ConvStore aj chat:pending), takže bez tohto prepínača by sa mostík zapol
   * sám už prvým deployom. S ním je merge iba spiaci kód a zapnutie je samostatné vedomé
   * rozhodnutie (MAC_BRIDGE_ENABLED=1 vo Vercel env + redeploy).
   */
  bridgeEnabled: boolean;
}

/** Prepínač je zapnutý len pri výslovnom 1/true; čokoľvek iné (aj prázdno) = vypnuté. */
function envFlag(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function loadCloudConfig(env: NodeJS.ProcessEnv = process.env): CloudConfig {
  const webhookSecret = env.WEBHOOK_SECRET;
  if (!webhookSecret || webhookSecret.length < 16) {
    throw new Error("WEBHOOK_SECRET musí byť nastavený a mať aspoň 16 znakov");
  }
  const anthropicApiKey = env.ANTHROPIC_API_KEY;
  if (!anthropicApiKey) {
    throw new Error("ANTHROPIC_API_KEY musí byť nastavený");
  }
  return {
    webhookSecret,
    anthropicApiKey,
    model: env.ANTHROPIC_MODEL || "claude-haiku-4-5",
    // Upstash Vercel integrácia používa iné názvy (prefix + KV_REST_API_*), preto fallbacky.
    redisUrl:
      env.UPSTASH_REDIS_REST_URL ||
      env.UPSTASH_REDIS_REST_KV_REST_API_URL ||
      env.KV_REST_API_URL ||
      "",
    redisToken:
      env.UPSTASH_REDIS_REST_TOKEN ||
      env.UPSTASH_REDIS_REST_KV_REST_API_TOKEN ||
      env.KV_REST_API_TOKEN ||
      "",
    ideasDocId: env.IDEAS_DOC_ID ?? "",
    googleSaKey: env.GOOGLE_SA_KEY ?? "",
    mailAccounts: env.MAIL_ACCOUNTS ?? "",
    oauthClientId: env.GMAIL_OAUTH_CLIENT_ID ?? "",
    oauthClientSecret: env.GMAIL_OAUTH_CLIENT_SECRET ?? "",
    oauthRefreshToken: env.GMAIL_OAUTH_REFRESH_TOKEN ?? "",
    calendarTz: env.CALENDAR_TZ || "Europe/Bratislava",
    calendarDefaultAccount: env.CALENDAR_DEFAULT_ACCOUNT ?? "",
    chatAccounts: env.CHAT_ACCOUNTS ?? "",
    myName: env.MY_NAME ?? "",
    elevenlabsApiKey: env.ELEVENLABS_API_KEY ?? "",
    // Sarah = premade „default" hlas (funguje aj na free tier cez API). Library hlas (napr. rodený
    // slovenský) si nasaď cez env ELEVENLABS_VOICE_ID — vyžaduje platený plán.
    elevenlabsVoiceId: env.ELEVENLABS_VOICE_ID || "EXAVITQu4vr4xnSDxMaL",
    // turbo = vyvážený (rýchlosť/kvalita) do auta; prepni na eleven_flash_v2_5 (rýchlejší) alebo
    // eleven_multilingual_v2 (najkrajší, pomalší) cez env ELEVENLABS_MODEL.
    elevenlabsModel: env.ELEVENLABS_MODEL || "eleven_turbo_v2_5",
    // Menšie mp3 = rýchlejší prenos + dekódovanie v skratke; na reč v aute kvalita stačí.
    elevenlabsFormat: env.ELEVENLABS_FORMAT || "mp3_22050_32",
    // Scribe STT (presný prepis reči) — rovnaký API kľúč ako TTS. Jazyk "sk" = bias na slovenčinu
    // (zvláda aj vložené anglické termíny); prázdny = autodetekcia.
    elevenlabsSttModel: env.ELEVENLABS_STT_MODEL || "scribe_v1",
    elevenlabsSttLanguage: env.ELEVENLABS_STT_LANGUAGE ?? "sk",
    todoistToken: env.TODOIST_API_TOKEN ?? "",
    githubToken: env.GITHUB_TOKEN ?? "",
    githubOwner: env.GITHUB_OWNER ?? "",
    bridgeEnabled: envFlag(env.MAC_BRIDGE_ENABLED),
  };
}
