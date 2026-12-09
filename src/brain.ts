import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "./config.js";
import { SessionStore } from "./session-store.js";
import { buildIdeasServer } from "./tools/ideas-server.js";

const SYSTEM_PROMPT = [
  "Si hlasový asistent do auta. Komunikuješ po slovensky, stručne a jasne — odpoveď sa bude čítať nahlas.",
  "Používateľ šoféruje, nemá obrazovku. Nevymýšľaj si; keď niečo nevieš, povedz to.",
  "Keď chce používateľ niečo zachytiť/zapamätať, ulož to nástrojom save_idea.",
  "Si v režime len na čítanie: smieš čítať a hľadať v súboroch a na webe, ale nič neupravuješ, nemažeš a neposielaš.",
].join(" ");

export function makeBrain(cfg: Config, store: SessionStore) {
  return async function ask(contextKey: string, text: string): Promise<string> {
    const prior = await store.get(contextKey);
    let reply = "";
    let sessionId: string | undefined;

    for await (const message of query({
      prompt: text,
      options: {
        model: "claude-opus-4-8",
        cwd: cfg.reposRoot,
        ...(prior ? { resume: prior } : {}),
        systemPrompt: SYSTEM_PROMPT,
        mcpServers: { ideas: buildIdeasServer(cfg.ideasDir) },
        allowedTools: ["Read", "Glob", "Grep", "WebSearch", "mcp__ideas__save_idea"],
        disallowedTools: ["Write", "Edit", "Bash"],
      },
    })) {
      if (message.type === "result") {
        sessionId = message.session_id;
        if (message.subtype === "success") reply = message.result;
      }
    }

    if (sessionId) await store.set(contextKey, sessionId);
    return reply || "Prepáč, nemám odpoveď.";
  };
}
