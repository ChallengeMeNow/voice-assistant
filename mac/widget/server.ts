// Sonda widgetu: jeden lokálny endpoint so stavom a jedna statická stránka.
// Iba číta — nič nespúšťa, nič nemení, počúva výhradne na 127.0.0.1.
import { createServer, type Server } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { homedir } from "node:os";
import type { KbStore } from "../../lib/kb/store/drive.js";
import { driveStore } from "../../lib/kb/store/drive.js";
import { loadCloudConfig } from "../../lib/config.js";
import { defaultLocalDir } from "../kb-mcp-server.js";
import { makeSnapshots, type WidgetDeps, type Snapshot } from "./snapshot.js";

export type { WidgetDeps, Snapshot };

const HOST = "127.0.0.1";

const UI = fileURLToPath(new URL("./ui.html", import.meta.url));

export function makeWidgetServer(deps: WidgetDeps): {
  listen(port: number): Promise<number>;
  close(): Promise<void>;
} {
  const snaps = makeSnapshots(deps);

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${HOST}`);
    if (url.pathname === "/stav") {
      // Sonda je vždy „podrobná": stránka v prehliadači je rozbalená celá.
      const snap = snaps.take({ hovori: url.searchParams.get("hovori") === "1", podrobne: true });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(snap));
      return;
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(UI, "utf8"));
      return;
    }
    res.writeHead(404).end();
  });

  return {
    listen: (port) =>
      new Promise((resolve) => {
        server.listen(port, HOST, () => {
          const a = server.address();
          resolve(typeof a === "object" && a ? a.port : port);
        });
      }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function main(): Promise<void> {
  const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
  const envPath = join(repoRoot, ".env");
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  const env = process.env;

  const subject = (env.KB_SUBJECT || "").trim();
  let store: KbStore | null = null;
  if (subject) {
    // ANTHROPIC_API_KEY na Macu BYŤ NESMIE — inak by Mac platil za tokeny namiesto predplatného.
    const cfg = loadCloudConfig({ ...env, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY || "nepouziva-sa-na-macu" });
    store = driveStore(subject, {
      saKey: cfg.googleSaKey,
      oauthClientId: cfg.oauthClientId,
      oauthClientSecret: cfg.oauthClientSecret,
      oauthRefreshToken: cfg.oauthRefreshToken,
    });
  }

  const srv = makeWidgetServer({
    localDir: env.KB_LOCAL_DIR || defaultLocalDir(),
    store,
    reposRoot: env.WIDGET_REPOS_ROOT || join(homedir(), "Developer"),
    now: () => Date.now(),
    ...(Number(env.WIDGET_REPOS_CACHE_MS) > 0 ? { reposCacheMs: Number(env.WIDGET_REPOS_CACHE_MS) } : {}),
  });
  const port = await srv.listen(Number(env.WIDGET_PORT) || 4321);
  console.log(`Sonda widgetu beží: http://${HOST}:${port}`);
  if (!subject) console.log("Bez KB_SUBJECT — témy sa nezobrazia, zvyšok áno.");
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
}
