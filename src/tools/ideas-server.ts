import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { appendIdea } from "./ideas.js";

export function buildIdeasServer(ideasDir: string) {
  return createSdkMcpServer({
    name: "ideas",
    version: "1.0.0",
    tools: [
      tool(
        "save_idea",
        "Ulož nápad používateľa do denníka nápadov. Použi vždy, keď používateľ chce niečo zachytiť, zapamätať alebo poznamenať.",
        { text: z.string().describe("Znenie nápadu presne ako ho používateľ povedal") },
        async (args) => {
          const path = await appendIdea(ideasDir, args.text, new Date());
          return { content: [{ type: "text", text: `Nápad uložený do ${path}` }] };
        },
      ),
    ],
  });
}
