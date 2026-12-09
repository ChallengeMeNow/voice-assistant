import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export class SessionStore {
  private cache: Record<string, string> | null = null;
  constructor(private filePath: string) {}

  private async load(): Promise<Record<string, string>> {
    if (this.cache) return this.cache;
    try {
      this.cache = JSON.parse(await readFile(this.filePath, "utf8"));
    } catch {
      this.cache = {};
    }
    return this.cache!;
  }

  async get(contextKey: string): Promise<string | undefined> {
    return (await this.load())[contextKey];
  }

  async set(contextKey: string, sessionId: string): Promise<void> {
    const map = await this.load();
    map[contextKey] = sessionId;
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(map, null, 2), "utf8");
  }
}
