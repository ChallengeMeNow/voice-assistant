import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { ZodType } from "zod";

type Options<I extends ZodType> = Parameters<typeof betaZodTool<I>>[0];

// betaZodTool zahodí pôvodnú zod schému a nechá iba JSON schému (input_schema) a parse().
// MCP server potrebuje zod schému, preto ju tu pripíname k nástroju ako `inputSchema`.
// Vlastnosť je zámerne NEenumerovateľná: nástroj sa pre cloud (lib/brain.ts) serializuje
// a rozprestiera ako doteraz, takže do API požiadavky sa nič navyše nedostane.
export function zodTool<I extends ZodType>(options: Options<I>): ReturnType<typeof betaZodTool<I>> {
  const tool = betaZodTool(options);
  Object.defineProperty(tool, "inputSchema", {
    value: options.inputSchema,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return tool;
}
