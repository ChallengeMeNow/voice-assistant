import { spawn as nodeSpawn } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import type { Readable } from "node:stream";
import { loadMacSystemPrompt } from "./system-prompt.js";
import { hasConfirmation, CONFIRMED_ENV } from "./confirmation.js";

export type RunOutcome =
  | { kind: "ok"; reply: string }
  | { kind: "auth-expired" }
  | { kind: "limit-reached" }
  | { kind: "error"; detail: string };

/** Minimálne rozhranie potomka, ktoré spúšťač používa (skutočný ChildProcess ho spĺňa). */
export interface ChildLike {
  pid?: number;
  stdout: Readable | null;
  stderr: Readable | null;
  on(event: "close", cb: (code: number | null, signal: string | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; detached: boolean; stdio: ["ignore", "pipe", "pipe"] },
) => ChildLike;

/**
 * Limit behu: 240 s.
 * Relé čaká na mostík pod 300 s a potom odpovie z cloudu. Limit musí byť zreteľne
 * nižší, aby sme stihli zabiť potomka a vrátiť zmysluplnú chybu skôr, než relé
 * vzdá; 60 s rezerva pokryje zabitie procesu a réžiu démona. Zároveň je dosť
 * veľký na viackrokový povel (mail + kalendár + chat) cez MCP nástroje.
 */
export const DEFAULT_TIMEOUT_MS = 240_000;

/**
 * Vstavané nástroje Claude Code, ktoré mozog na Macu nesmie mať (bezpečnostná vrstva 2).
 *
 * Primárna ochrana je allowlist `--tools ""` (žiadne vstavané nástroje; overené skutočným
 * behom, zostanú len MCP nástroje servera asistent). Táto zákazová sada je záloha pre prípad,
 * že niekto `--tools ""` odstráni. `--allowedTools mcp__asistent` sám NEOBMEDZUJE: iba
 * predschvaľuje, takže bez týchto dvoch vrstiev by Bash a Read bežali bez pýtania.
 *
 * ZNÁME RIZIKO: nová verzia Claude Code môže pridať vstavaný nástroj, ktorý tu nie je.
 * `--tools ""` ho pokryje (je to allowlist), zákazový zoznam nie. Preto nesmie `--tools ""` zmiznúť.
 * Plány 2 (fotky, briefing) a 3 (dokonči to) majú sadu rozšíriť zámerne a s vlastnými ochranami.
 */
export const BUILTIN_TOOLS_DENY = [
  "Bash", "BashOutput", "KillShell", "Read", "Write", "Edit", "NotebookEdit",
  "Glob", "Grep", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite",
  "Skill", "ToolSearch", "ExitPlanMode", "EnterPlanMode", "Monitor",
  "TaskStop", "EnterWorktree", "ExitWorktree", "ListMcpResources", "ReadMcpResource",
  // Namerané v init udalosti claude 2.1.337 pri behu BEZ `--tools ""` (okrem nich ostali len MCP):
  "Artifact", "ArtifactComments", "ArtifactData", "CronCreate", "CronDelete", "CronList",
  "DesignSync", "ListAgents", "McpTaskCheck", "PushNotification", "RemoteTrigger",
  "ReportFindings", "ScheduleWakeup", "SendMessage", "Workflow",
] as const;

/**
 * Jediné miesto, kde sa skladá zamknutá časť argumentov `claude -p`: iba zadaný MCP config,
 * `--tools ""` (žiadne vstavané nástroje), zákazový zoznam ako záloha a predschválenie MCP servera.
 * Každý spúšťač (aj dávka znalostnej bázy) ju MUSÍ použiť, aby zabudnúť `--tools ""` nešlo.
 */
export function buildLockedClaudeArgs(o: { mcpConfigPath: string; allowedMcp: string }): string[] {
  return [
    "-p",
    "--mcp-config",
    o.mcpConfigPath,
    "--strict-mcp-config",
    // Allowlist vstavaných nástrojov: prázdny = žiadny (ostanú len MCP). NIKDY neodstraňovať.
    "--tools",
    "",
    // Záloha: výslovný zákaz (jeden argument, aby variadická voľba nepohltila ďalšie).
    "--disallowedTools",
    BUILTIN_TOOLS_DENY.join(","),
    // Predschválenie MCP nástrojov (v neinteraktívnom -p by sa nepovolený ticho zamietol).
    "--allowedTools",
    o.allowedMcp,
  ];
}

// Hlášky a strop na výstup `claude` sú exportované, lebo ich číta aj druhý spúšťač toho istého
// binárky (mac/kb-batch.ts). Boli to dve nezávislé kópie tých istých troch vecí: keby sa v jednej
// hláška upravila, druhý spúšťač by vyčerpaný limit prestal poznať a tváril by sa, že beh zlyhal
// z neznámeho dôvodu. Jedno miesto, jedna zmena.
export const AUTH_EXPIRED_MARKER = "OAuth session expired";
/**
 * Vyčerpaný limit predplatného (napr. „5-hour limit reached", „Claude usage limit reached",
 * „Rate limit reached"). Berie sa len pri nenulovom exit kóde; na rozdiel od vypršaného
 * prihlásenia (to sa spúšťa aj pri exite 0 s hláškou na stderr) je exit 0 odpoveď modelu,
 * ktorá môže o limite iba hovoriť.
 */
export const LIMIT_MARKER = /limit reached|usage limit|rate limit/i;
const MAX_DETAIL = 500;
/** Strop na zachytený výstup (F8): ďalšie znaky sa zahodia, aby zbehnutý claude nezjedol pamäť démona. */
export const MAX_CAPTURE = 64 * 1024;
export const append = (acc: string, chunk: string): string =>
  acc.length >= MAX_CAPTURE ? acc : acc + chunk.slice(0, MAX_CAPTURE - acc.length);

export interface RunnerOptions {
  timeoutMs?: number;
  /** Prompt pre `--append-system-prompt`; predvolene MAC_SYSTEM_PROMPT + profil (loadMacSystemPrompt). */
  systemPrompt?: () => Promise<string>;
}

function killTree(child: ChildLike): void {
  // Potomok je spustený s detached:true, čiže vedie vlastnú procesovú skupinu
  // (npx -> tsx -> MCP server). Zabitie samotného `claude` by ich nechalo osirotené.
  if (typeof child.pid === "number" && child.pid > 1) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      /* skupina už neexistuje alebo nie je naša; skúsime priamo */
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    /* už skončil */
  }
}

/**
 * `--` chráni pred voľbami, nie pred slash príkazmi: povel '/help' by claude vyhodnotil ako
 * vstavaný príkaz a modelu (ani pravidlám) by sa nedostal. Hlasový povel nikdy nemá byť príkaz.
 */
export function safePrompt(prompt: string): string {
  return prompt.trimStart().startsWith("/") ? `Povel používateľa: ${prompt}` : prompt;
}

function cut(s: string): string {
  return s.length > MAX_DETAIL ? `${s.slice(0, MAX_DETAIL)}…` : s;
}

export function makeClaudeRunner(
  spawnFn: SpawnFn = nodeSpawn as unknown as SpawnFn,
  options: RunnerOptions = {},
): { run(prompt: string, cwd: string): Promise<RunOutcome> } {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async run(prompt: string, cwd: string): Promise<RunOutcome> {
      // Profil používateľa (ak je) ide s promptom; loader nikdy nevyhodí, bez profilu je to dnešný prompt.
      const systemPrompt = await (options.systemPrompt ?? loadMacSystemPrompt)();
      return new Promise<RunOutcome>((resolve) => {
        // Cesta v mcp.json (`mac/mcp-server.ts`) je relatívna a Claude Code ju
        // vyhodnocuje voči cwd procesu, nie voči configu: cwd musí byť koreň repa.
        const args = [
          ...buildLockedClaudeArgs({ mcpConfigPath: resolvePath(cwd, "mac", "mcp.json"), allowedMcp: "mcp__asistent" }),
          // Pravidlá z lib/brain.ts SYSTEM + Mac-časť (bezstavové potvrdenie).
          "--append-system-prompt",
          systemPrompt,
          // `--` ukončí variadické voľby, aby prompt nebol pohltený ako ich hodnota
          // (a prompt začínajúci pomlčkou sa nezoberie ako voľba).
          "--",
          safePrompt(prompt),
        ];

        // Mac cesta beží pod predplatným. Ak by v prostredí ostal API kľúč,
        // claude by ho použil a platilo by sa za tokeny.
        const env: NodeJS.ProcessEnv = { ...process.env };
        delete env.ANTHROPIC_API_KEY;
        delete env.ANTHROPIC_AUTH_TOKEN;
        // Brána potvrdenia: MCP server pri nepotvrdenom povele nevratné nástroje nezaregistruje.
        env[CONFIRMED_ENV] = hasConfirmation(prompt) ? "1" : "0";

        let settled = false;
        let out = "";
        let err = "";
        let timer: NodeJS.Timeout | undefined;

        const finish = (o: RunOutcome) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(o);
        };

        let child: ChildLike;
        try {
          child = spawnFn("claude", args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        } catch (e) {
          finish({ kind: "error", detail: `Nepodarilo sa spustiť claude: ${(e as Error).message}` });
          return;
        }

        // Dekódovanie po prúde: viacbajtový znak (á, č, ľ, ž) rozdelený medzi dva chunky by
        // sa pri toString() po jednom Bufferi zmenil na �.
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (d: Buffer | string) => (out = append(out, d.toString())));
        child.stderr?.on("data", (d: Buffer | string) => (err = append(err, d.toString())));

        timer = setTimeout(() => {
          // Najprv výsledok, potom zabitie: close udalosť po SIGKILL už nič neprepíše.
          finish({
            kind: "error",
            detail: `Časový limit: claude nedokončil povel do ${Math.round(timeoutMs / 1000)} s, proces bol ukončený.`,
          });
          killTree(child);
        }, timeoutMs);

        child.on("error", (e) => {
          finish({ kind: "error", detail: `Nepodarilo sa spustiť claude: ${e.message}` });
        });

        child.on("close", (code) => {
          // Vypršanie: hláška na stderr, alebo nenulový exit kód a hláška v ktoromkoľvek prúde.
          // Exit 0 + hláška iba na stdout je bežná odpoveď (napr. otázka 'čo znamená OAuth
          // session expired'), nie vypršané prihlásenie.
          if (err.includes(AUTH_EXPIRED_MARKER) || (code !== 0 && out.includes(AUTH_EXPIRED_MARKER))) {
            finish({ kind: "auth-expired" });
            return;
          }
          if (code === 0) {
            const reply = out.trim();
            if (reply === "") finish({ kind: "error", detail: "claude skončil úspešne, ale vrátil prázdnu odpoveď." });
            else finish({ kind: "ok", reply });
            return;
          }
          if (LIMIT_MARKER.test(err) || LIMIT_MARKER.test(out)) {
            finish({ kind: "limit-reached" });
            return;
          }
          // Skutočná príčina býva na stderr, ale aj stdout môže niesť dôležitú vetu: spoj oba (F7).
          const text = [err.trim(), out.trim()].filter(Boolean).join(" | ") || "bez výstupu";
          finish({ kind: "error", detail: `claude skončil s kódom ${code}: ${cut(text)}` });
        });
      });
    },
  };
}
