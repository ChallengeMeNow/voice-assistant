import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAuthorized } from "./auth.js";
import type { Config } from "./config.js";

type Brain = (contextKey: string, text: string) => Promise<string>;

function send(res: ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) body += chunk;
  return body;
}

export function createApp(cfg: Config, brain: Brain) {
  return createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/message") {
        return send(res, 404, { error: "not_found" });
      }
      if (!isAuthorized(req.headers.authorization, cfg.webhookSecret)) {
        return send(res, 401, { error: "unauthorized" });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: "invalid_json" });
      }
      const p = parsed as { text?: unknown; context?: unknown };
      if (typeof p.text !== "string" || p.text.trim() === "") {
        return send(res, 400, { error: "missing_text" });
      }
      const contextKey = typeof p.context === "string" && p.context ? p.context : "auto";
      const reply = await brain(contextKey, p.text);
      return send(res, 200, { reply });
    } catch (err) {
      return send(res, 500, { error: "brain_failed", detail: String(err) });
    }
  });
}
