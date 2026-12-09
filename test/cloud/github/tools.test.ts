import { describe, it, expect } from "vitest";
import { makeGithubTools } from "../../../lib/github/tools.js";
import type { GithubClient } from "../../../lib/github/client.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tool = (t: any[], n: string) => t.find((x) => x.name === n);

function fakeClient(): GithubClient & {
  created: { name: string; isPrivate: boolean }[];
  merged: { repo: string; number: number }[];
  issues: { repo: string; title: string; body: string }[];
  prs: { repo: string; head: string; title: string }[];
} {
  const created: { name: string; isPrivate: boolean }[] = [];
  const merged: { repo: string; number: number }[] = [];
  const issues: { repo: string; title: string; body: string }[] = [];
  const prs: { repo: string; head: string; title: string }[] = [];
  return {
    created,
    merged,
    issues,
    prs,
    async listBranches() {
      return ["main", "claude/issue-2-20260726", "claude/uz-ma-pr"];
    },
    async createPR(repo, head, title) {
      prs.push({ repo, head, title });
      return { number: 9, title, state: "open", html_url: "" };
    },
    async createRepo(name, isPrivate) {
      created.push({ name, isPrivate });
      return { full_name: `example-user/${name}`, private: isPrivate, html_url: `https://github.com/example-user/${name}` };
    },
    async listRepos() {
      return [{ full_name: "example-user/voice-assistant", private: true, html_url: "" }];
    },
    async listPRs() {
      return [
        { number: 3, title: "Oprava validácie", state: "open", html_url: "", head: { ref: "claude/uz-ma-pr" } },
      ];
    },
    async mergePR(repo, number) {
      merged.push({ repo, number });
      return { merged: true };
    },
    async latestRuns() {
      return [{ name: "CI", status: "completed", conclusion: "success", head_branch: "main" }];
    },
    async createIssue(repo, title, body) {
      issues.push({ repo, title, body });
      return { number: 7, html_url: "" };
    },
  };
}

describe("github nástroje", () => {
  const deps = () => ({ client: fakeClient(), owner: "example-user" });

  it("repo_list vypíše repozitáre", async () => {
    const res = String(await tool(makeGithubTools(deps()), "repo_list").run({}));
    expect(res).toContain("voice-assistant");
  });

  it("repo_create založí privátny repo (default)", async () => {
    const d = deps();
    const res = String(await tool(makeGithubTools(d), "repo_create").run({ name: "pokus" }));
    expect(d.client.created).toEqual([{ name: "pokus", isPrivate: true }]);
    expect(res).toContain("example-user/pokus");
  });

  it("repo_status spojí CI aj PR; krátky názov doplní owner", async () => {
    const d = deps();
    const res = String(await tool(makeGithubTools(d), "repo_status").run({ repo: "voice-assistant" }));
    expect(res).toContain("success");
    expect(res).toContain("PR #3");
    expect(res).toContain("example-user/voice-assistant");
  });

  it("repo_status vypíše claude vetvy BEZ PR (kandidáti na pr_create)", async () => {
    const res = String(await tool(makeGithubTools(deps()), "repo_status").run({ repo: "voice-assistant" }));
    expect(res).toContain("claude/issue-2-20260726"); // bez PR → ponúknuté
    expect(res).not.toContain("• claude/uz-ma-pr"); // už má otvorený PR → nie
  });

  it("pr_create otvorí PR z vetvy", async () => {
    const d = deps();
    const res = String(
      await tool(makeGithubTools(d), "pr_create").run({
        repo: "voice-assistant",
        branch: "claude/issue-2-20260726",
        title: "docs: README",
      }),
    );
    expect(d.client.prs).toEqual([
      { repo: "example-user/voice-assistant", head: "claude/issue-2-20260726", title: "docs: README" },
    ]);
    expect(res).toContain("#9");
  });

  it("pr_merge zlúči PR", async () => {
    const d = deps();
    const res = String(await tool(makeGithubTools(d), "pr_merge").run({ repo: "voice-assistant", number: 3 }));
    expect(d.client.merged).toEqual([{ repo: "example-user/voice-assistant", number: 3 }]);
    expect(res).toContain("zlúčený");
  });

  it("code_task založí issue s @claude", async () => {
    const d = deps();
    const res = String(
      await tool(makeGithubTools(d), "code_task").run({ repo: "voice-assistant", title: "Fix", task: "oprav X v Y" }),
    );
    expect(d.client.issues).toHaveLength(1);
    expect(d.client.issues[0].body).toContain("@claude oprav X v Y");
    expect(res).toContain("issue #7");
  });

  it("chyba klienta -> hláška bez pádu", async () => {
    const client = fakeClient();
    client.listRepos = async () => { throw new Error("401 Bad credentials"); };
    const res = String(await tool(makeGithubTools({ client, owner: "x" }), "repo_list").run({}));
    expect(res).toContain("Chyba GitHub");
  });
});
