// Adaptér: nástroje z betaZodTool(...) -> tvar, ktorý vie zaregistrovať MCP server.
// Logika nástrojov sa nemení, iba sa prečíta name / description / inputSchema / run.

export type McpTool = {
  name: string;
  description: string;
  inputSchema: unknown;
  run: (args: never) => Promise<unknown>;
};

export function toMcpTools(tools: unknown[]): McpTool[] {
  return tools.map((t, i) => {
    const x = t as Partial<Record<keyof McpTool, unknown>> | null;
    if (
      !x ||
      typeof x.name !== "string" ||
      typeof x.description !== "string" ||
      x.inputSchema === undefined ||
      typeof x.run !== "function"
    ) {
      throw new Error(`Neplatný nástroj na pozícii ${i}: chýba name, description, inputSchema alebo run.`);
    }
    const run = x.run as (args: never) => Promise<unknown>;
    return {
      name: x.name,
      description: x.description,
      inputSchema: x.inputSchema,
      run: async (args: never) => run(args),
    };
  });
}
