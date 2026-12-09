import { describe, it, expect } from "vitest";
import { makeTodoistTools } from "../../../lib/todoist/tools.js";
import type { TodoistClient } from "../../../lib/todoist/client.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tool = (t: any[], n: string) => t.find((x) => x.name === n);

function fakeClient(): TodoistClient & { added: { content: string; dueDate?: string }[]; closed: string[] } {
  const added: { content: string; dueDate?: string }[] = [];
  const closed: string[] = [];
  return {
    added,
    closed,
    async addTask(input) {
      added.push(input);
      return { id: "1", content: input.content, due: input.dueDate ? { date: input.dueDate } : null };
    },
    async listTasks() {
      return [{ id: "42", content: "Zavolať účtovníčke", due: { date: "2026-07-25" } }];
    },
    async closeTask(id) {
      closed.push(id);
    },
  };
}

describe("todoist nástroje", () => {
  it("todoist_add pridá úlohu s termínom", async () => {
    const c = fakeClient();
    const tools = makeTodoistTools({ client: c });
    const res = String(await tool(tools, "todoist_add").run({ content: "Zavolať účtovníčke", due_date: "2026-07-25" }));
    expect(c.added).toEqual([{ content: "Zavolať účtovníčke", dueDate: "2026-07-25" }]);
    expect(res).toContain("Zavolať účtovníčke");
    expect(res).toContain("2026-07-25");
  });

  it("todoist_add funguje aj bez termínu", async () => {
    const c = fakeClient();
    const tools = makeTodoistTools({ client: c });
    await tool(tools, "todoist_add").run({ content: "Kúpiť mlieko" });
    expect(c.added).toEqual([{ content: "Kúpiť mlieko", dueDate: undefined }]);
  });

  it("todoist_list vypíše úlohy aj s id (na odškrtnutie)", async () => {
    const tools = makeTodoistTools({ client: fakeClient() });
    const res = String(await tool(tools, "todoist_list").run({}));
    expect(res).toContain("Zavolať účtovníčke");
    expect(res).toContain("[42]");
  });

  it("todoist_complete odškrtne úlohu podľa id", async () => {
    const c = fakeClient();
    const tools = makeTodoistTools({ client: c });
    const res = String(await tool(tools, "todoist_complete").run({ id: "42" }));
    expect(c.closed).toEqual(["42"]);
    expect(res.toLowerCase()).toContain("odškrtnutá");
  });

  it("chyba klienta -> hláška 'Chyba Todoist'", async () => {
    const client: TodoistClient = {
      async addTask() { throw new Error("401 neplatný token"); },
      async listTasks() { return []; },
      async closeTask() { throw new Error("404"); },
    };
    const tools = makeTodoistTools({ client });
    const res = String(await tool(tools, "todoist_add").run({ content: "x" }));
    expect(res).toContain("Chyba Todoist");
  });
});
