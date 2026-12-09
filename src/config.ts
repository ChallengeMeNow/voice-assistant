export interface Config {
  port: number;
  webhookSecret: string;
  // Pre Agent SDK POTREBNÉ: subscription/Claude Max auth (OAuth) SDK nepodporuje
  // (vráti 401 "OAuth access token has been revoked"). Použi API kľúč z platform.claude.com.
  // Typ ostáva voliteľný, aby config nepadol pri štarte; chýbajúci kľúč sa prejaví až pri volaní mozgu.
  anthropicApiKey: string | undefined;
  ideasDir: string;
  reposRoot: string;
  sessionStorePath: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = env.HOME ?? "";
  const webhookSecret = env.WEBHOOK_SECRET;
  if (!webhookSecret || webhookSecret.length < 16) {
    throw new Error("WEBHOOK_SECRET musí byť nastavený a mať aspoň 16 znakov");
  }
  const anthropicApiKey = env.ANTHROPIC_API_KEY;
  const port = Number(env.PORT ?? "8787");
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("PORT musí byť kladné celé číslo");
  }
  return {
    port,
    webhookSecret,
    anthropicApiKey,
    ideasDir: env.IDEAS_DIR || `${home}/Documents/napady`,
    reposRoot: env.REPOS_ROOT || `${home}/Documents/GitHub`,
    sessionStorePath: env.SESSION_STORE_PATH || `${home}/.hlasovy-asistent/sessions.json`,
  };
}
