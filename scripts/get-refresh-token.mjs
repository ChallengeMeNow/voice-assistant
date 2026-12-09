// Získa OAuth refresh token pre súkromný Gmail alebo pre účet Google Chatu.
//
// Klient a tajomstvo sa berú z .env, netreba ich písať do príkazu.
// Spustenie (súkromný Gmail — Gmail + Kalendár):
//   node scripts/get-refresh-token.mjs --write
//
// Spustenie (Google Chat, pre konkrétny účet z CHAT_ACCOUNTS):
//   node scripts/get-refresh-token.mjs --write --chat firma-a
//
// Bez --write sa token iba vypíše. S --write sa zapíše rovno do .env
// (pri --chat sa vymení refreshToken toho účtu vnútri CHAT_ACCOUNTS).
// Pôvodný .env sa vždy najprv zazálohuje vedľa ako .env.bak-<cas>.
import { google } from "googleapis";
import http from "node:http";

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = path.join(ROOT, ".env");

function readEnvFile() {
  if (!fs.existsSync(ENV_PATH)) return {};
  const out = {};
  for (const line of fs.readFileSync(ENV_PATH, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const fileEnv = readEnvFile();
const argv = process.argv.slice(2);
const WRITE = argv.includes("--write");
const chatIdx = argv.indexOf("--chat");
const CHAT_KEY = chatIdx !== -1 ? argv[chatIdx + 1] : null;

const clientId = process.env.GMAIL_OAUTH_CLIENT_ID || fileEnv.GMAIL_OAUTH_CLIENT_ID;
const clientSecret = process.env.GMAIL_OAUTH_CLIENT_SECRET || fileEnv.GMAIL_OAUTH_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error("Chýba GMAIL_OAUTH_CLIENT_ID alebo GMAIL_OAUTH_CLIENT_SECRET — ani v .env, ani v prostredí.");
  process.exit(1);
}

const PORT = 53682;
const redirect = `http://localhost:${PORT}`;
// Default = Gmail + Kalendár (súkromný účet). Pre Google Chat spusti s:
//   SCOPES='https://www.googleapis.com/auth/chat.spaces.readonly,https://www.googleapis.com/auth/chat.messages' ...
const CHAT_SCOPES = [
  "https://www.googleapis.com/auth/chat.spaces.readonly",
  "https://www.googleapis.com/auth/chat.messages",
];
const scopes = process.env.SCOPES
  ? process.env.SCOPES.split(",").map((s) => s.trim()).filter(Boolean)
  : CHAT_KEY
  ? CHAT_SCOPES
  : [
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/gmail.send",
      "https://www.googleapis.com/auth/calendar.events",
    ];

// Overenie PRED spustením prihlásenia: nemá zmysel prejsť celým súhlasom
// v prehliadači a až potom zistiť, že taký účet v CHAT_ACCOUNTS nie je.
if (CHAT_KEY) {
  if (!fileEnv.CHAT_ACCOUNTS) {
    console.error("CHAT_ACCOUNTS v .env nie je — token by som nemal kam zapísať.");
    process.exit(1);
  }
  let parsed;
  try {
    parsed = JSON.parse(fileEnv.CHAT_ACCOUNTS);
  } catch (e) {
    console.error("CHAT_ACCOUNTS nie je platný JSON:", String(e));
    process.exit(1);
  }
  if (!parsed.some((a) => a.key === CHAT_KEY)) {
    console.error(`Účet „${CHAT_KEY}" v CHAT_ACCOUNTS nie je. Dostupné: ${parsed.map((a) => a.key).join(", ")}`);
    process.exit(1);
  }
}

function writeToEnv(refreshToken) {
  const raw = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "";
  const backup = `${ENV_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  if (raw) fs.writeFileSync(backup, raw, { mode: 0o600 });

  const lines = raw.split("\n");
  const setLine = (key, value) => {
    const i = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (i === -1) lines.push(`${key}=${value}`);
    else lines[i] = `${key}=${value}`;
  };

  if (!CHAT_KEY) {
    setLine("GMAIL_OAUTH_REFRESH_TOKEN", refreshToken);
    fs.writeFileSync(ENV_PATH, lines.join("\n"), { mode: 0o600 });
    console.log(`\nHotovo: GMAIL_OAUTH_REFRESH_TOKEN zapísaný do .env`);
  } else {
    const current = fileEnv.CHAT_ACCOUNTS;
    if (!current) {
      console.error("\nCHAT_ACCOUNTS v .env nie je — token nemám kam zapísať.");
      process.exit(1);
    }
    let accounts;
    try {
      accounts = JSON.parse(current);
    } catch (e) {
      console.error("\nCHAT_ACCOUNTS nie je platný JSON, nemením nič:", String(e));
      process.exit(1);
    }
    const acc = accounts.find((a) => a.key === CHAT_KEY);
    if (!acc) {
      console.error(`\nÚčet „${CHAT_KEY}" v CHAT_ACCOUNTS nie je. Dostupné: ${accounts.map((a) => a.key).join(", ")}`);
      process.exit(1);
    }
    acc.refreshToken = refreshToken;
    setLine("CHAT_ACCOUNTS", JSON.stringify(accounts));
    fs.writeFileSync(ENV_PATH, lines.join("\n"), { mode: 0o600 });
    console.log(`\nHotovo: refreshToken účtu „${CHAT_KEY}" vymenený v CHAT_ACCOUNTS`);
  }
  console.log(`Záloha pôvodného .env: ${backup}\n`);
}

const oauth = new google.auth.OAuth2(clientId, clientSecret, redirect);
const url = oauth.generateAuthUrl({ access_type: "offline", prompt: "consent", scope: scopes });

const who = CHAT_KEY ? `účtom pre Chat „${CHAT_KEY}"` : "súkromným účtom (gmail.com)";
console.log(`\n1) Otvor túto URL v prehliadači a prihlás sa ${who}:\n`);
console.log("   (Google ukáže varovanie o neoverenej aplikácii — Advanced → Go to …)\n");
console.log(url + "\n");

http
  .createServer(async (req, res) => {
    try {
      const code = new URL(req.url, redirect).searchParams.get("code");
      if (!code) {
        res.end("Chýba 'code'.");
        return;
      }
      const { tokens } = await oauth.getToken(code);
      res.end("Hotovo — vráť sa do terminálu, toto okno môžeš zavrieť.");
      const rt = tokens.refresh_token;
      if (!rt) {
        console.log("\nŽIADNY refresh token. Google ho vydá len pri prvom súhlase —");
        console.log("odvolaj prístup na https://myaccount.google.com/connections a spusti to znova.\n");
        process.exit(1);
      }
      if (!WRITE) {
        console.log("\n===================== REFRESH TOKEN =====================\n");
        console.log(rt);
        console.log("\n=========================================================\n");
        process.exit(0);
      }
      writeToEnv(rt);
      process.exit(0);
    } catch (e) {
      res.end("Chyba: " + String(e));
      console.error(e);
      process.exit(1);
    }
  })
  .listen(PORT, () => console.log(`2) Čakám na presmerovanie na ${redirect} … (po prihlásení sa to spraví samo)`));
