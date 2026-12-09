import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function ideaFileName(date: Date): string {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}.md`;
}

export function formatIdeaEntry(text: string, at: Date): string {
  return `- ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} — ${text.trim()}\n`;
}

export async function appendIdea(dir: string, text: string, at: Date): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, ideaFileName(at));
  await appendFile(path, formatIdeaEntry(text, at), "utf8");
  return path;
}
