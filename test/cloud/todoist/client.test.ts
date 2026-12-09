import { describe, it, expect } from "vitest";
import { makeTodoistClient } from "../../../lib/todoist/client.js";

function fakeFetch(status: number, body: unknown, capture?: (u: string, init?: RequestInit) => void) {
  return (async (url: unknown, init: unknown) => {
    capture?.(String(url), init as RequestInit);
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() { return body; },
      async text() { return JSON.stringify(body); },
    };
  }) as unknown as typeof fetch;
}

describe("Todoist klient (API v1)", () => {
  it("addTask POST na /api/v1/tasks s due_date", async () => {
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};
    const c = makeTodoistClient("tok", fakeFetch(200, { id: "1", content: "X", due: { date: "2026-07-25" } }, (u, init) => {
      seenUrl = u;
      seenBody = JSON.parse((init?.body as string) ?? "{}");
    }));
    await c.addTask({ content: "X", dueDate: "2026-07-25" });
    expect(seenUrl).toBe("https://api.todoist.com/api/v1/tasks");
    expect(seenBody).toEqual({ content: "X", due_date: "2026-07-25" });
  });

  it("listTasks s filtrom ide na /tasks/filter?query= a parsuje { results }", async () => {
    let seenUrl = "";
    const c = makeTodoistClient("tok", fakeFetch(200, { results: [{ id: "1", content: "Dnes" }] }, (u) => { seenUrl = u; }));
    const tasks = await c.listTasks("today");
    expect(seenUrl).toContain("/api/v1/tasks/filter?query=today");
    expect(tasks).toEqual([{ id: "1", content: "Dnes" }]);
  });
});
