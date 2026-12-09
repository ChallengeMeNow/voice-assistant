// Vlastný modul, nie v kb-mcp-server.ts: ten má na konci „spusti sa, ak som vstupný súbor“
// (import.meta.url === argv[1]). V esbuild bundle appky je vstupný súbor main.mjs, takže
// importom kb-mcp-server.ts by sa pri štarte appky rozbehol MCP server (zmerané: „Chýba KB_BATCH_FILE“).
import { homedir } from "node:os";
import { join } from "node:path";

export function defaultLocalDir(): string {
  return join(homedir(), "Library", "Application Support", "hlasovy-asistent", "kb");
}
