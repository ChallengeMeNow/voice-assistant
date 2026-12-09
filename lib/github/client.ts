// GitHub REST API klient — správa repozitárov, PR a spúšťanie Claude Code úloh (issue s @claude).
// Token: classic PAT so scope `repo` (env GITHUB_TOKEN).

export interface Repo {
  full_name: string;
  private: boolean;
  html_url: string;
  pushed_at?: string;
  default_branch?: string;
}
export interface PullRequest {
  number: number;
  title: string;
  state: string;
  html_url: string;
  draft?: boolean;
  mergeable_state?: string;
  head?: { ref?: string }; // zdrojová vetva
}
export interface WorkflowRun {
  name?: string;
  status?: string; // queued | in_progress | completed
  conclusion?: string | null; // success | failure | ...
  head_branch?: string;
}
export interface Issue {
  number: number;
  html_url: string;
}

export interface GithubClient {
  createRepo(name: string, isPrivate: boolean, description?: string): Promise<Repo>;
  listRepos(max: number): Promise<Repo[]>;
  listPRs(repo: string): Promise<PullRequest[]>;
  listBranches(repo: string, max: number): Promise<string[]>;
  createPR(repo: string, head: string, title: string, body: string, base?: string): Promise<PullRequest>;
  mergePR(repo: string, number: number): Promise<{ merged: boolean; message?: string }>;
  latestRuns(repo: string, max: number): Promise<WorkflowRun[]>;
  createIssue(repo: string, title: string, body: string): Promise<Issue>;
}

const BASE = "https://api.github.com";

export function makeGithubClient(token: string, fetchImpl: typeof fetch = fetch): GithubClient {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "hlasovy-asistent",
  };
  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetchImpl(`${BASE}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`GitHub ${res.status}: ${detail.slice(0, 300)}`);
    }
    return res.json();
  }
  return {
    async createRepo(name, isPrivate, description) {
      return (await call("POST", "/user/repos", {
        name,
        private: isPrivate,
        ...(description ? { description } : {}),
        auto_init: true, // hneď s README — dá sa doň klonovať/commitovať
      })) as Repo;
    },
    async listRepos(max) {
      return (await call("GET", `/user/repos?sort=pushed&per_page=${max}`)) as Repo[];
    },
    async listPRs(repo) {
      return (await call("GET", `/repos/${repo}/pulls?state=open&per_page=20`)) as PullRequest[];
    },
    async listBranches(repo, max) {
      const r = (await call("GET", `/repos/${repo}/branches?per_page=${max}`)) as { name: string }[];
      return r.map((b) => b.name);
    },
    async createPR(repo, head, title, body, base) {
      // base default = hlavná vetva repa (nie natvrdo "main").
      let target = base;
      if (!target) {
        const r = (await call("GET", `/repos/${repo}`)) as { default_branch?: string };
        target = r.default_branch || "main";
      }
      return (await call("POST", `/repos/${repo}/pulls`, { head, base: target, title, body })) as PullRequest;
    },
    async mergePR(repo, number) {
      return (await call("PUT", `/repos/${repo}/pulls/${number}/merge`, {})) as {
        merged: boolean;
        message?: string;
      };
    },
    async latestRuns(repo, max) {
      const r = (await call("GET", `/repos/${repo}/actions/runs?per_page=${max}`)) as {
        workflow_runs?: WorkflowRun[];
      };
      return r.workflow_runs ?? [];
    },
    async createIssue(repo, title, body) {
      return (await call("POST", `/repos/${repo}/issues`, { title, body })) as Issue;
    },
  };
}
