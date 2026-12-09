// MCP server (stdio) na Macu: sprístupní existujúce nástroje (mail, kalendár, chat, todoist, github)
// Claude Code. Logika nástrojov sa nemení, skladá sa rovnako ako v api/message.ts.
// Spúšťa sa z koreňa repa (mac/mcp.json má cestu relatívnu ku cwd), .env si načíta sám.
// DÔLEŽITÉ: stdout patrí MCP protokolu, preto sa všetko logovanie robí na stderr.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { GATED_TOOLS, confirmedFromEnv } from "./confirmation.js";
import { loadCloudConfig, type CloudConfig } from "../lib/config.js";
import { toMcpTools, type McpTool } from "../lib/mcp/adapter.js";
import { parseAccounts } from "../lib/mail/accounts.js";
import { makeGmailClient } from "../lib/mail/gmail-client.js";
import { makeMailTools } from "../lib/mail/tools.js";
import { makeCalendarClient } from "../lib/cal/calendar-client.js";
import { makeCalendarTools, makeNowTool } from "../lib/cal/tools.js";
import { parseChatAccounts, type ChatAccount } from "../lib/chat/accounts.js";
import { makeChatClient, type ChatClient } from "../lib/chat/chat-client.js";
import { makeChatTools } from "../lib/chat/tools.js";
import { redisPending, type PendingStore } from "../lib/chat/pending.js";
import { makeTodoistClient } from "../lib/todoist/client.js";
import { makeTodoistTools } from "../lib/todoist/tools.js";
import { makeGithubClient } from "../lib/github/client.js";
import { makeGithubTools } from "../lib/github/tools.js";

const log = (line: string) => console.error(line);

// Seam pre testy: náhrada Upstash úložiska a Chat klienta (bez siete).
export interface ToolsetOverrides {
  pending?: PendingStore;
  chatClientFor?: (a: ChatAccount) => ChatClient;
  /**
   * Brána potvrdenia: false = nevratné nástroje (GATED_TOOLS) sa vôbec nezaregistrujú.
   * Predvolene FALSE (fail-closed): kto parameter zabudne, nevratné nástroje nedostane.
   * Démon pri kontrole konfigurácie si povolenie vyžiada výslovne (`confirmed: true`).
   */
  confirmed?: boolean;
}

export function buildToolset(cfg: CloudConfig, overrides: ToolsetOverrides = {}): McpTool[] {
  const accounts = parseAccounts(cfg.mailAccounts);
  const secrets = {
    saKey: cfg.googleSaKey,
    oauthClientId: cfg.oauthClientId,
    oauthClientSecret: cfg.oauthClientSecret,
    oauthRefreshToken: cfg.oauthRefreshToken,
  };
  const mailTools = accounts.length
    ? makeMailTools({ accounts, clientFor: (a) => makeGmailClient(a, secrets), log })
    : [];
  const calTools = accounts.length
    ? makeCalendarTools({
        accounts,
        defaultAccount: cfg.calendarDefaultAccount || accounts[0].key,
        tz: cfg.calendarTz,
        clientFor: (a) => makeCalendarClient(a, secrets),
        log,
      })
    : [];
  // Dvojkrokový chat (chat_reply -> chat_send) potrebuje úložisko, ktoré prežije medzi procesmi:
  // každý `claude -p` spúšťa nový stdio proces. Bez Upstash by chat_send ticho nič neodoslal,
  // preto sa chat bez neho nezapojí vôbec.
  const chatAccounts = parseChatAccounts(cfg.chatAccounts);
  let chatTools: ReturnType<typeof makeChatTools> = [];
  if (chatAccounts.length) {
    const pending = overrides.pending ?? (cfg.redisUrl && cfg.redisToken ? redisPending(cfg.redisUrl, cfg.redisToken) : null);
    if (!pending) {
      log("MCP server: chat_* nástroje sa NEZAPOJIA — chýba UPSTASH_REDIS_REST_URL/TOKEN (pripravená odpoveď by sa medzi volaniami stratila).");
    } else {
      chatTools = makeChatTools({
        accounts: chatAccounts,
        clientFor: overrides.chatClientFor ?? ((a) => makeChatClient(a, cfg.oauthClientId, cfg.oauthClientSecret)),
        pending,
        myName: cfg.myName,
        log,
      });
    }
  }
  const todoistTools = cfg.todoistToken
    ? makeTodoistTools({ client: makeTodoistClient(cfg.todoistToken), log })
    : [];
  const githubTools = cfg.githubToken
    ? makeGithubTools({ client: makeGithubClient(cfg.githubToken), owner: cfg.githubOwner, log })
    : [];
  const rest = [...mailTools, ...calTools, ...chatTools, ...todoistTools, ...githubTools];
  // F11: `now` je súčasť calTools, ale Todoist model na neho odkazuje aj bez kalendára. Prázdna
  // sada ostáva prázdna (startupProblem sa na to spolieha), `now` samotný ju nenaplní.
  const nowTools = rest.length && !calTools.length ? [makeNowTool({ tz: cfg.calendarTz })] : [];
  const all = toMcpTools([...nowTools, ...rest]);
  if (overrides.confirmed ?? false) return all;
  const gated = new Set<string>(GATED_TOOLS);
  return all.filter((t) => !gated.has(t.name));
}

/** Sada pre skutočný beh MCP servera: brána sa berie z env (fail-closed). Exportované kvôli testu zapojenia. */
export function toolsetFromEnv(cfg: CloudConfig, env: NodeJS.ProcessEnv, overrides: ToolsetOverrides = {}): McpTool[] {
  return buildToolset(cfg, { ...overrides, confirmed: confirmedFromEnv(env) });
}

export function createServer(tools: McpTool[]): McpServer {
  const server = new McpServer({ name: "hlasovy-asistent", version: "1.0.0" });
  for (const t of tools) {
    server.registerTool(
      t.name,
      // inputSchema je zod schéma z zodTool; SDK ju prijíma priamo.
      { description: t.description, inputSchema: t.inputSchema as never },
      (async (args: unknown) => {
        try {
          const out = await (t.run as (a: unknown) => Promise<unknown>)(args);
          const text = String(out);
          return { content: [{ type: "text" as const, text }] };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return { isError: true, content: [{ type: "text" as const, text: `Chyba nástroja ${t.name}: ${msg}` }] };
        }
      }) as never,
    );
  }
  return server;
}

async function main() {
  // .env hľadáme relatívne ku koreňu repa (nie ku cwd); už nastavené premenné neprepisuje.
  const envPath = fileURLToPath(new URL("../.env", import.meta.url));
  if (existsSync(envPath)) {
    try {
      process.loadEnvFile(envPath);
    } catch (e) {
      console.error(
        `MCP server nenabehne: súbor .env sa nepodarilo prečítať (${e instanceof Error ? e.message : String(e)}). ` +
          "Skontroluj, že každý riadok má tvar NAZOV=hodnota.",
      );
      process.exit(1);
    }
  }
  // Na Macu beží Claude pod predplatným, ANTHROPIC_API_KEY tu nie je a tento server ho nepoužíva.
  // loadCloudConfig ho však vyžaduje (cloud), preto mu dáme zástupnú hodnotu.
  const cfg = loadCloudConfig({
    ...process.env,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "nepouziva-sa-na-macu",
  });
  // Fail-closed: bez výslovného '1' od runnera je povel nepotvrdený.
  const tools = toolsetFromEnv(cfg, process.env);
  if (!confirmedFromEnv(process.env)) log("MCP server: povel NEpotvrdený, nevratné nástroje sú vypnuté.");
  log(`MCP server: ${tools.length} nástrojov (${tools.map((t) => t.name).join(", ")})`);
  await createServer(tools).connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
