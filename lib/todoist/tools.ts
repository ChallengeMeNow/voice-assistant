import { zodTool } from "../mcp/zod-tool.js";
import { z } from "zod";
import type { TodoistClient, TodoistTask } from "./client.js";

interface Deps {
  client: TodoistClient;
  log?: (line: string) => void;
}

function dueLabel(t: TodoistTask): string {
  const d = t.due?.date || t.due?.string;
  return d ? ` (termín ${d})` : "";
}

export function makeTodoistTools(deps: Deps) {
  const todoistAdd = zodTool({
    name: "todoist_add",
    description:
      "Pridaj úlohu do Todoist. content = znenie úlohy. due_date (voliteľné) = dátum termínu vo formáte RRRR-MM-DD — na relatívne termíny (zajtra, piatok) si najprv zisti dnešný dátum nástrojom now a vypočítaj presný dátum.",
    inputSchema: z.object({
      content: z.string(),
      due_date: z.string().optional().describe("RRRR-MM-DD, napr. 2026-07-25"),
    }),
    run: async ({ content, due_date }) => {
      try {
        const t = await deps.client.addTask({ content, dueDate: due_date });
        deps.log?.(`TODOIST_ADD "${content}" due=${due_date ?? "-"}`);
        return `Pridané do Todoist: „${content}"${dueLabel(t)}.`;
      } catch (e) {
        return `Chyba Todoist: ${e instanceof Error ? e.message : String(e)}`;
      }
    },
  });

  const todoistList = zodTool({
    name: "todoist_list",
    description:
      "Vypíš úlohy z Todoist. filter (voliteľné) = Todoist filter, napr. 'today' (default), 'tomorrow', 'overdue', '7 days'.",
    inputSchema: z.object({ filter: z.string().optional() }),
    run: async ({ filter }) => {
      try {
        const tasks = await deps.client.listTasks(filter ?? "today");
        if (!tasks.length) return "Žiadne úlohy.";
        // id je v [zátvorke] — treba ho na odškrtnutie (todoist_complete), používateľovi ho nehovor.
        return `Úlohy (${filter ?? "today"}):\n` + tasks.map((t) => `• [${t.id}] ${t.content}${dueLabel(t)}`).join("\n");
      } catch (e) {
        return `Chyba Todoist: ${e instanceof Error ? e.message : String(e)}`;
      }
    },
  });

  const todoistComplete = zodTool({
    name: "todoist_complete",
    description:
      "Odškrtni (dokonči) úlohu v Todoist. id = z todoist_list (v hranatých zátvorkách). Volaj IBA po tom, čo si používateľovi potvrdil KTORÚ úlohu ideš odškrtnúť a on súhlasil.",
    inputSchema: z.object({ id: z.string() }),
    run: async ({ id }) => {
      try {
        await deps.client.closeTask(id);
        deps.log?.(`TODOIST_COMPLETE id=${id}`);
        return "Úloha odškrtnutá.";
      } catch (e) {
        return `Chyba Todoist: ${e instanceof Error ? e.message : String(e)}`;
      }
    },
  });

  return [todoistAdd, todoistList, todoistComplete];
}
