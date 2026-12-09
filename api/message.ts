import type { VercelRequest, VercelResponse } from "@vercel/node";
import { loadCloudConfig } from "../lib/config.js";
import { ConvStore, redisKV } from "../lib/conv-store.js";
import { makeBrain } from "../lib/brain.js";
import { handleMessage } from "../lib/handle-message.js";
import { parseAccounts } from "../lib/mail/accounts.js";
import { makeGmailClient } from "../lib/mail/gmail-client.js";
import { makeMailTools } from "../lib/mail/tools.js";
import { makeCalendarClient } from "../lib/cal/calendar-client.js";
import { makeCalendarTools } from "../lib/cal/tools.js";
import { parseChatAccounts } from "../lib/chat/accounts.js";
import { makeChatClient } from "../lib/chat/chat-client.js";
import { makeChatTools } from "../lib/chat/tools.js";
import { redisPending } from "../lib/chat/pending.js";
import { makeElevenLabs } from "../lib/tts/elevenlabs.js";
import { makeTodoistClient } from "../lib/todoist/client.js";
import { makeTodoistTools } from "../lib/todoist/tools.js";
import { makeGithubClient } from "../lib/github/client.js";
import { makeGithubTools } from "../lib/github/tools.js";
import { makeScribe } from "../lib/stt/scribe.js";
import { appendSection, profileProviderFromEnv } from "../lib/kb/profile-delivery.js";
// Relé používa REST klienta, nie TCP: funkcie na Verceli sú krátke a TCP spojenia sa tam zle
// recyklujú. tcpBridge je výhradne pre démona na Macu.
import { restBridge } from "../lib/bridge/queue-rest.js";

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.status(404).json({ error: "not_found" });
    return;
  }
  const cfg = loadCloudConfig();
  const conv = new ConvStore(redisKV(cfg.redisUrl, cfg.redisToken));
  const accounts = parseAccounts(cfg.mailAccounts);
  const mailTools = accounts.length
    ? makeMailTools({
        accounts,
        clientFor: (a) =>
          makeGmailClient(a, {
            saKey: cfg.googleSaKey,
            oauthClientId: cfg.oauthClientId,
            oauthClientSecret: cfg.oauthClientSecret,
            oauthRefreshToken: cfg.oauthRefreshToken,
          }),
        log: (l) => console.log(l),
      })
    : [];
  const secrets = {
    saKey: cfg.googleSaKey,
    oauthClientId: cfg.oauthClientId,
    oauthClientSecret: cfg.oauthClientSecret,
    oauthRefreshToken: cfg.oauthRefreshToken,
  };
  const calTools = accounts.length
    ? makeCalendarTools({
        accounts,
        defaultAccount: cfg.calendarDefaultAccount || accounts[0].key,
        tz: cfg.calendarTz,
        clientFor: (a) => makeCalendarClient(a, secrets),
        log: (l) => console.log(l),
      })
    : [];
  const chatAccounts = parseChatAccounts(cfg.chatAccounts);
  const chatTools = chatAccounts.length
    ? makeChatTools({
        accounts: chatAccounts,
        clientFor: (a) => makeChatClient(a, cfg.oauthClientId, cfg.oauthClientSecret),
        pending: redisPending(cfg.redisUrl, cfg.redisToken),
        myName: cfg.myName,
        log: (l) => console.log(l),
      })
    : [];
  const todoistTools = cfg.todoistToken
    ? makeTodoistTools({ client: makeTodoistClient(cfg.todoistToken), log: (l) => console.log(l) })
    : [];
  const githubTools = cfg.githubToken
    ? makeGithubTools({
        client: makeGithubClient(cfg.githubToken),
        owner: cfg.githubOwner,
        log: (l) => console.log(l),
      })
    : [];
  const accountsHint = accounts.length
    ? `Dostupné e-mailové/kalendárové schránky (account): ${accounts.map((a) => a.key).join(", ")}. Keď používateľ povie názov schránky, rovno zavolaj príslušný nástroj s account=<tým názvom> — nikdy sa nepýtaj 'ktorá schránka'.`
    : "";
  // Profil používateľa ide ako samostatná časť za hint (brain.ts ho skladá za SYSTEM). Mozog sa stavia
  // LENIVO, až keď cloudový mozog naozaj beží: handleMessage ho volá po kontrole tajomstva a nikdy pri
  // povele preposlanom na Mac, takže neautorizovaná požiadavka ani relé profil nečítajú. Bez profilu je
  // hint presne accountsHint (prompt ako doteraz). Načítanie nikdy nevyhodí (limit + cache).
  const allTools = [...mailTools, ...calTools, ...chatTools, ...todoistTools, ...githubTools];
  const loadProfileSection = profileProviderFromEnv(process.env, () => secrets, (l) => console.log(l));
  const brain = async (context: string, text: string): Promise<string> => {
    const profileSection = await loadProfileSection().catch(() => "");
    return makeBrain(cfg, conv, allTools, appendSection(accountsHint, profileSection))(context, text);
  };
  const tts =
    cfg.elevenlabsApiKey && cfg.elevenlabsVoiceId
      ? (text: string) =>
          makeElevenLabs({
            apiKey: cfg.elevenlabsApiKey,
            voiceId: cfg.elevenlabsVoiceId,
            model: cfg.elevenlabsModel,
            format: cfg.elevenlabsFormat,
          }).synthesize(text)
      : undefined;
  const stt = cfg.elevenlabsApiKey
    ? (audioB64: string) =>
        makeScribe({
          apiKey: cfg.elevenlabsApiKey,
          model: cfg.elevenlabsSttModel,
          language: cfg.elevenlabsSttLanguage || undefined,
        }).transcribe(audioB64)
    : undefined;
  // Mostík sa zapája IBA na výslovný prepínač MAC_BRIDGE_ENABLED (R34, default vypnuté).
  // Upstash premenné samé nestačia — tie produkcia už má, takže bez prepínača by sa mostík
  // zapol prvým deployom. Bez `bridge` sa handleMessage správa presne ako pred úlohou 7.
  const bridge =
    cfg.bridgeEnabled && cfg.redisUrl && cfg.redisToken
      ? restBridge(cfg.redisUrl, cfg.redisToken)
      : undefined;
  if (cfg.bridgeEnabled && !bridge) {
    console.log("[bridge] MAC_BRIDGE_ENABLED je zapnuté, ale chýba Upstash URL/token — idem cloudom.");
  }
  const rawBody = typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {});
  const result = await handleMessage(
    { authorization: req.headers.authorization, rawBody },
    { secret: cfg.webhookSecret, brain, tts, stt, bridge, log: (l) => console.log(l) },
  );
  res.status(result.status).json(result.body);
}
