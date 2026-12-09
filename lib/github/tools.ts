import { zodTool } from "../mcp/zod-tool.js";
import { z } from "zod";
import type { GithubClient } from "./client.js";

interface Deps {
  client: GithubClient;
  owner: string; // default GitHub účet (repo bez "/" sa doplní na owner/repo)
  log?: (line: string) => void;
}

function errText(e: unknown): string {
  return `Chyba GitHub: ${e instanceof Error ? e.message : String(e)}`;
}

export function makeGithubTools(deps: Deps) {
  const fullRepo = (repo: string) => (repo.includes("/") ? repo : `${deps.owner}/${repo}`);

  const repoList = zodTool({
    name: "repo_list",
    description: "Zobraz posledné GitHub repozitáre používateľa (najnovšie pushnuté prvé).",
    inputSchema: z.object({ max: z.number().optional() }),
    run: async ({ max }) => {
      try {
        const repos = await deps.client.listRepos(max ?? 10);
        if (!repos.length) return "Žiadne repozitáre.";
        return (
          "Repozitáre:\n" +
          repos.map((r) => `• ${r.full_name}${r.private ? " (privátny)" : ""}`).join("\n")
        );
      } catch (e) {
        return errText(e);
      }
    },
  });

  const repoCreate = zodTool({
    name: "repo_create",
    description:
      "Založ nový GitHub repozitár (default privátny, s README). Pred volaním POUŽÍVATEĽOVI zopakuj názov a počkaj na potvrdenie.",
    inputSchema: z.object({
      name: z.string(),
      private: z.boolean().optional().describe("default true"),
      description: z.string().optional(),
    }),
    run: async ({ name, private: priv, description }) => {
      try {
        const r = await deps.client.createRepo(name, priv ?? true, description);
        deps.log?.(`REPO_CREATE ${r.full_name}`);
        return `Repozitár založený: ${r.full_name}${r.private ? " (privátny)" : ""} — ${r.html_url}`;
      } catch (e) {
        return errText(e);
      }
    },
  });

  const repoStatus = zodTool({
    name: "repo_status",
    description:
      "Stav repozitára: posledné CI behy (GitHub Actions) a otvorené PR. repo = názov (owner sa doplní) alebo owner/nazov.",
    inputSchema: z.object({ repo: z.string() }),
    run: async ({ repo }) => {
      try {
        const full = fullRepo(repo);
        const [runs, prs, branches] = await Promise.all([
          deps.client.latestRuns(full, 5),
          deps.client.listPRs(full),
          deps.client.listBranches(full, 50).catch(() => [] as string[]),
        ]);
        // Vetvy od Claude Code, ku ktorým ešte nie je otvorený PR — kandidáti na pr_create.
        const prHeads = new Set(prs.map((p) => p.head?.ref).filter(Boolean));
        const pending = branches.filter((b) => b.startsWith("claude/") && !prHeads.has(b));
        const runLines = runs.length
          ? runs
              .map((r) => `• ${r.name ?? "beh"} [${r.head_branch ?? "?"}]: ${r.conclusion ?? r.status ?? "?"}`)
              .join("\n")
          : "• žiadne CI behy";
        const prLines = prs.length
          ? prs.map((p) => `• PR #${p.number}: ${p.title}${p.draft ? " (draft)" : ""}`).join("\n")
          : "• žiadne otvorené PR";
        const pendLines = pending.length
          ? `\nHotové vetvy od Claude Code bez PR (daj pr_create):\n${pending.map((b) => `• ${b}`).join("\n")}`
          : "";
        return `Stav ${full}\nCI:\n${runLines}\nOtvorené PR:\n${prLines}${pendLines}`;
      } catch (e) {
        return errText(e);
      }
    },
  });

  const prCreate = zodTool({
    name: "pr_create",
    description:
      "Otvor pull request z vetvy (typicky claude/… po dokončenej code_task úlohe). branch = názov vetvy z repo_status, title = krátky názov. base sa doplní automaticky (hlavná vetva). Pred volaním POUŽÍVATEĽOVI zopakuj repo a vetvu a počkaj na potvrdenie.",
    inputSchema: z.object({
      repo: z.string(),
      branch: z.string(),
      title: z.string(),
      body: z.string().optional(),
    }),
    run: async ({ repo, branch, title, body }) => {
      try {
        const full = fullRepo(repo);
        const pr = await deps.client.createPR(full, branch, title, body ?? "Otvorené hlasom cez asistenta.");
        deps.log?.(`PR_CREATE ${full} ${branch} -> #${pr.number}`);
        return `Pull request #${pr.number} otvorený v ${full} z vetvy ${branch}. Zlúčiť ho vieš cez pr_merge.`;
      } catch (e) {
        return errText(e);
      }
    },
  });

  const prMerge = zodTool({
    name: "pr_merge",
    description:
      "Zlúč (merge) pull request. Volaj IBA po výslovnom potvrdení používateľa — predtým mu zopakuj repo aj číslo/názov PR.",
    inputSchema: z.object({ repo: z.string(), number: z.number() }),
    run: async ({ repo, number }) => {
      try {
        const full = fullRepo(repo);
        const r = await deps.client.mergePR(full, number);
        deps.log?.(`PR_MERGE ${full}#${number} merged=${r.merged}`);
        return r.merged ? `PR #${number} zlúčený.` : `PR #${number} sa nepodarilo zlúčiť: ${r.message ?? "?"}`;
      } catch (e) {
        return errText(e);
      }
    },
  });

  const codeTask = zodTool({
    name: "code_task",
    description:
      "Zadaj programátorskú úlohu Claude Code v danom repozitári — založí GitHub issue s @claude, Claude Code v CI spraví zmeny a otvorí PR. title = krátky názov, task = detailné zadanie (čo, kde, ako overiť). Pred volaním POUŽÍVATEĽOVI zopakuj repo + zadanie a počkaj na potvrdenie.",
    inputSchema: z.object({ repo: z.string(), title: z.string(), task: z.string() }),
    run: async ({ repo, title, task }) => {
      try {
        const full = fullRepo(repo);
        const body = `@claude ${task}\n\n(Zadané hlasom cez asistenta.)`;
        const issue = await deps.client.createIssue(full, title, body);
        deps.log?.(`CODE_TASK ${full}#${issue.number}`);
        return `Úloha zadaná — issue #${issue.number} v ${full}. Claude Code na nej začne pracovať a otvorí PR; o stav sa vieš spýtať cez repo_status.`;
      } catch (e) {
        return errText(e);
      }
    },
  });

  return [repoList, repoCreate, repoStatus, prCreate, prMerge, codeTask];
}
