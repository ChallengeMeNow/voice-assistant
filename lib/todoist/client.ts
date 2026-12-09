// Todoist REST API v2 — pridávanie a čítanie úloh.
// Token: Todoist → Settings → Integrations → Developer → API token.

export interface TodoistTask {
  id: string;
  content: string;
  due?: { date?: string; string?: string; datetime?: string } | null;
}

export interface TodoistClient {
  addTask(input: { content: string; dueDate?: string }): Promise<TodoistTask>;
  listTasks(filter?: string): Promise<TodoistTask[]>;
  closeTask(id: string): Promise<void>;
}

// Todoist API v1 (unifikované; REST v2 bolo deprecated 2025).
const BASE = "https://api.todoist.com/api/v1";

export function makeTodoistClient(token: string, fetchImpl: typeof fetch = fetch): TodoistClient {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  async function ensureOk(res: { ok: boolean; status: number; text(): Promise<string> }): Promise<void> {
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Todoist ${res.status}: ${detail.slice(0, 200)}`);
    }
  }
  return {
    async addTask({ content, dueDate }) {
      const res = await fetchImpl(`${BASE}/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content, ...(dueDate ? { due_date: dueDate } : {}) }),
      });
      await ensureOk(res);
      return (await res.json()) as TodoistTask;
    },
    async listTasks(filter) {
      // v1: filtrovanie cez /tasks/filter?query=…; odpoveď je stránkovaná { results: [...] }.
      const url = filter
        ? `${BASE}/tasks/filter?query=${encodeURIComponent(filter)}`
        : `${BASE}/tasks`;
      const res = await fetchImpl(url, { headers });
      await ensureOk(res);
      const data = (await res.json()) as TodoistTask[] | { results?: TodoistTask[] };
      return Array.isArray(data) ? data : (data.results ?? []);
    },
    async closeTask(id) {
      const res = await fetchImpl(`${BASE}/tasks/${encodeURIComponent(id)}/close`, {
        method: "POST",
        headers,
      });
      await ensureOk(res);
    },
  };
}
