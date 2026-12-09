import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { isSafe } from "../redact.js";
import type { Item, Source } from "./types.js";

// Uzavreté bloky strojového textu, ktoré Claude Code a nástroje vkladajú do user záznamov
// (pripomienky, vložený obsah, plánované úlohy...). Odstraňujú sa rovnako na začiatku aj za textom.
const WRAPPER_TAGS = "system-reminder|pasted_content|scheduled-task|artifact-view-context|command-message|ci-monitor-event";
// Atribúty sú aj na uzatváracej značke: Claude Code píše </pasted_content id="3f95">. Bez `\\b[^>]*`
// sa blok nespároval, paste sa nevystrihol a celá položka padla na neuzavretú značku.
const WRAPPER_BLOCK = new RegExp(`<(${WRAPPER_TAGS})\\b[^>]*>[\\s\\S]*?</\\1\\b[^>]*>`, "g");
const WRAPPER_OPEN = new RegExp(`<(?:${WRAPPER_TAGS})\\b`);

/** Vyčistí jeden textový blok; vráti "" ak to nie je používateľova veta. */
function cleanText(raw: string): string {
  let text = raw.replace(WRAPPER_BLOCK, "").trim();
  // Zvyšok značky (useknutý blok) sa nedá bezpečne uzavrieť, ale text PRED ňou je používateľov:
  // orežeme na mieste značky. Jeho vety ostanú, vložený cudzí obsah pod značkou sa zahodí
  // rovnako ako doteraz. Keď značka stojí na začiatku, neostane nič a blok vypadne nižšie.
  const open = text.search(WRAPPER_OPEN);
  if (open >= 0) text = text.slice(0, open).trim();
  if (!text) return "";
  // Spodná hranica: text začínajúci "<" je strojový obal (command-name, caveat, stdout...).
  if (text.startsWith("<")) return "";
  // Prerušenia požiadavky a podobné hlášky Claude Code.
  if (text.startsWith("[Request interrupted")) return "";
  // Záložná poistka: súhrn po /compact (primárne sa vyraďuje cez isCompactSummary).
  if (text.startsWith("This session is being continued")) return "";
  return text;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return cleanText(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && (b as { type?: unknown }).type === "text") {
      const t = (b as { text?: unknown }).text;
      if (typeof t === "string") {
        const c = cleanText(t);
        if (c) parts.push(c);
      }
    }
  }
  return parts.join("\n\n");
}

/** Z jedného riadku JSONL vytiahne používateľov text, alebo null. */
function parseLine(line: string): { text: string; when: string } | null {
  // Lacný predfilter, aby sa JSON.parse nevolal na obrovských riadkoch s výstupmi nástrojov.
  if (!line.includes('"user"')) return null;
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (!o || o.type !== "user" || o.isMeta === true || o.isSidechain === true || o.isCompactSummary === true) return null;
  // Správy od iných sessions, úloh a plánovačov nie sú človek.
  if (o.origin && typeof o.origin === "object" && o.origin.kind !== "human") return null;
  const text = extractText(o.message?.content);
  if (!text) return null;
  return { text, when: typeof o.timestamp === "string" ? o.timestamp : "" };
}

async function listJsonl(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: string[] = [];
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listJsonl(p)));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

export function transcriptSource(root: string): Source {
  const name = "transcripts";
  return {
    name,
    async *list(): AsyncIterable<Item> {
      for (const file of await listJsonl(root)) {
        const stream = createReadStream(file, { encoding: "utf8" });
        stream.on("error", () => {}); // chybu hlási aj readline; obsah ani cestu nelogujeme
        const rl = createInterface({ input: stream, crlfDelay: Infinity });
        const fname = relative(root, file).split(sep).join("/");
        let idx = -1;
        try {
          for await (const line of rl) {
            idx++;
            const r = parseLine(line);
            if (!r || !isSafe(r.text)) continue;
            yield { id: `${fname}:${idx}`, source: name, when: r.when, text: r.text };
          }
        } catch {
          // nečitateľný súbor nezastaví zdroj
        } finally {
          rl.close();
          stream.destroy();
        }
      }
    },
  };
}
