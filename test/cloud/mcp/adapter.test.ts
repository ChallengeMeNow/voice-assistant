import { describe, it, expect } from "vitest";
import { makeTodoistTools } from "../../../lib/todoist/tools.js";
import { makeMailTools } from "../../../lib/mail/tools.js";
import { makeCalendarTools } from "../../../lib/cal/tools.js";
import { makeChatTools } from "../../../lib/chat/tools.js";
import { makeGithubTools } from "../../../lib/github/tools.js";
import { toMcpTools } from "../../../lib/mcp/adapter.js";
import type { TodoistClient } from "../../../lib/todoist/client.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
function fakeClient(): TodoistClient & { added: { content: string; dueDate?: string }[] } {
  const added: { content: string; dueDate?: string }[] = [];
  return {
    added,
    async addTask(input) {
      added.push(input);
      return { id: "1", content: input.content, due: input.dueDate ? { date: input.dueDate } : null };
    },
    async listTasks() {
      return [];
    },
    async closeTask() {},
  };
}

// Továrne iba skladajú nástroje; klienti sa pri tvare nevolajú, stačia prázdne atrapy.
const none: any = new Proxy({}, { get: () => async () => undefined });
const factories: Record<string, () => unknown[]> = {
  todoist: () => makeTodoistTools({ client: fakeClient() }),
  mail: () => makeMailTools({ accounts: [], clientFor: () => none }),
  cal: () => makeCalendarTools({ accounts: [], defaultAccount: "x", tz: "Europe/Bratislava", clientFor: () => none }),
  chat: () => makeChatTools({ accounts: [], clientFor: () => none, pending: none }),
  github: () => makeGithubTools({ client: none, owner: "o" }),
};

describe("tvar nástrojov z betaZodTool", () => {
  for (const [meno, make] of Object.entries(factories)) {
    it(`nástroje z ${meno} vystavujú name, description, inputSchema aj run`, () => {
      const tools = make();
      expect(tools.length).toBeGreaterThan(0);
      for (const t of tools) {
        expect(typeof (t as any).name).toBe("string");
        expect(typeof (t as any).description).toBe("string");
        expect((t as any).inputSchema).toBeDefined();
        expect(typeof (t as any).run).toBe("function");
      }
    });
  }
});

describe("cloudová vetva ostáva nedotknutá", () => {
  it("inputSchema je neenumerovateľná, takže sa nedostane do serializácie ani spreadu", () => {
    for (const make of Object.values(factories)) {
      for (const t of make()) {
        expect(Object.keys(t as object)).not.toContain("inputSchema");
        expect(JSON.stringify(t)).not.toContain("inputSchema");
        expect(Object.keys({ ...(t as object) })).not.toContain("inputSchema");
      }
    }
  });
});

describe("toMcpTools", () => {
  it("zachová mená a spustiteľnosť", async () => {
    const c = fakeClient();
    const mcp = toMcpTools(makeTodoistTools({ client: c }));
    expect(mcp.map((t) => t.name)).toEqual(["todoist_add", "todoist_list", "todoist_complete"]);
    const add = mcp.find((t) => t.name === "todoist_add")!;
    expect(add.inputSchema).toBeDefined();
    const res = String(await (add.run as (a: unknown) => Promise<unknown>)({ content: "Kúpiť mlieko" }));
    expect(c.added).toEqual([{ content: "Kúpiť mlieko", dueDate: undefined }]);
    expect(res).toContain("Kúpiť mlieko");
  });

  it("nástroj bez mena alebo run zahodí hlasno", () => {
    expect(() => toMcpTools([{ name: "x" }])).toThrow(/nástroj/);
  });
});
