import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcriptSource } from "../../../lib/kb/sources/transcripts.js";
vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

import type { Item } from "../../../lib/kb/sources/types.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "kb-transcripts-"));
  await mkdir(join(root, "proj-a"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const rec = (o: object) => JSON.stringify(o);
const user = (content: unknown, extra: object = {}) =>
  rec({ type: "user", timestamp: "2026-01-02T03:04:05.000Z", message: { role: "user", content }, ...extra });
const write = (name: string, lines: string[], dir = "proj-a") => writeFile(join(root, dir, name), lines.join("\n") + "\n");
async function collect(): Promise<Item[]> {
  const out: Item[] = [];
  for await (const it of transcriptSource(root).list()) out.push(it);
  return out;
}

describe("transcriptSource", () => {
  it("vytiahne iba používateľove správy, nie výstupy nástrojov", async () => {
    await write("s1.jsonl", [
      user("ahoj, poďme na to"),
      rec({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "odpoveď asistenta" }] } }),
      user([{ type: "tool_result", tool_use_id: "t1", content: "výstup nástroja" }]),
      user([{ type: "text", text: "druhá správa" }, { type: "image", source: {} }]),
      user("meta správa", { isMeta: true }),
      user("sidechain", { isSidechain: true }),
      user("<task-notification>x</task-notification>", { origin: { kind: "task-notification" } }),
    ]);
    const items = await collect();
    expect(items.map((i) => i.text)).toEqual(["ahoj, poďme na to", "druhá správa"]);
    expect(items[0]).toMatchObject({ id: "proj-a/s1.jsonl:0", source: "transcripts", when: "2026-01-02T03:04:05.000Z" });
    expect(items[1].id).toBe("proj-a/s1.jsonl:3");
  });

  it("preskočí správy obalené v <system-reminder> a podobných značkách", async () => {
    await write("s2.jsonl", [
      user("<system-reminder>\nCodebase instructions\n</system-reminder>"),
      user("<command-name>/model</command-name>"),
      user("<local-command-stdout>ok</local-command-stdout>"),
      user("<local-command-caveat>Caveat</local-command-caveat>"),
      // zmiešaný záznam: blok pripomienky sa odstráni, vlastný text ostane
      user([
        { type: "text", text: "<system-reminder>\nmachine text\n</system-reminder>" },
        { type: "text", text: "moja skutočná veta" },
      ]),
      user("tu je veta\n<system-reminder>\nmachine text\n</system-reminder>\ndruhá veta"),
      // nedokončený blok: text pred značkou je používateľov, zvyšok sa odreže
      user("veta <system-reminder>\nusekne sa"),
    ]);
    const texts = (await collect()).map((i) => i.text);
    expect(texts).toEqual(["moja skutočná veta", "tu je veta\n\ndruhá veta", "veta"]);
    expect(texts.join("")).not.toContain("system-reminder");
  });

  it("položku s tajomstvom zahodí celú", async () => {
    await write("s3.jsonl", [user("kľúč je sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"), user("bežná správa")]);
    const items = await collect();
    expect(items.map((i) => i.text)).toEqual(["bežná správa"]);
  });

  it("id je stabilné medzi behmi", async () => {
    await mkdir(join(root, "proj-b"));
    await write("b.jsonl", [user("b0"), user("b1")], "proj-b");
    await write("a.jsonl", [user("a0")]);
    const first = (await collect()).map((i) => i.id);
    const second = (await collect()).map((i) => i.id);
    expect(first).toEqual(second);
    expect(first).toEqual(["proj-a/a.jsonl:0", "proj-b/b.jsonl:0", "proj-b/b.jsonl:1"]);
  });

  it("poškodený riadok ani chýbajúci koreň neprerušia beh", async () => {
    await write("bad.jsonl", ["{nie json", user("dobrá"), '{"type":"user","message":{"content":"usek']);
    expect((await collect()).map((i) => i.text)).toEqual(["dobrá"]);
    const none: Item[] = [];
    for await (const it of transcriptSource(join(root, "neexistuje")).list()) none.push(it);
    expect(none).toEqual([]);
  });

  it("je lenivý: po predčasnom ukončení druhý súbor ani neotvorí a prúd zavrie", async () => {
    await write("a.jsonl", [user("a0"), user("a1")]);
    await write("b.jsonl", [user("b0")]);
    const spy = vi.mocked(fs.createReadStream);
    spy.mockClear();
    const seen: string[] = [];
    for await (const it of transcriptSource(root).list()) { seen.push(it.id); break; }
    expect(seen).toEqual(["proj-a/a.jsonl:0"]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toContain("a.jsonl");
    const stream = spy.mock.results[0].value as fs.ReadStream;
    expect(stream.destroyed).toBe(true);
  });

  it("zhrnutie po /compact nie je používateľov text", async () => {
    await write("c.jsonl", [
      user("This session is being continued from a previous conversation that ran out of context. Summary...", { isCompactSummary: true }),
      user("This session is being continued from a previous conversation (bez príznaku)"),
      user("skutočná správa"),
    ]);
    expect((await collect()).map((i) => i.text)).toEqual(["skutočná správa"]);
  });

  it("rovnaký názov súboru v dvoch adresároch dá rôzne id (relatívna cesta, POSIX)", async () => {
    await mkdir(join(root, "proj-b"));
    await write("same.jsonl", [user("z A")]);
    await write("same.jsonl", [user("z B")], "proj-b");
    const items = await collect();
    expect(items.map((i) => i.id)).toEqual(["proj-a/same.jsonl:0", "proj-b/same.jsonl:0"]);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
  });

  it("<pasted_content> a ďalšie obaly sa odstránia na začiatku aj za textom", async () => {
    await write("p.jsonl", [
      user("pozri toto\n<pasted_content id=\"1\">\nssh-keygen -t ed25519\nvýpis terminálu\n</pasted_content>\npotom oprav"),
      user("<pasted_content id=\"2\">len paste</pasted_content>"),
      user("<pasted_content id=\"3\">paste</pasted_content>\nmoja veta za pastom"),
      user("ahoj <scheduled-task name=\"x\">stroj</scheduled-task> koniec"),
      user("ahoj <pasted_content id=\"4\">usekne sa"),
    ]);
    const texts = (await collect()).map((i) => i.text);
    expect(texts).toEqual(["pozri toto\n\npotom oprav", "moja veta za pastom", "ahoj  koniec", "ahoj"]);
    expect(texts.join("")).not.toMatch(/pasted_content|ssh-keygen/);
  });

  // Claude Code píše uzatváraciu značku s atribútmi. Bez tolerancie atribútov sa blok nespároval,
  // paste sa nevystrihol, otváracia značka ostala na pozícii 0 a celá položka padla — aj s používateľovou
  // vetou POD vložencom (v korpuse sa to vyskytovalo opakovane).
  it("uzatváracia značka s atribútmi sa spáruje a text pod vložencom ostáva", async () => {
    await write("a.jsonl", [
      user('<pasted_content id="3f95">\nvýpis terminálu, 400 riadkov\n</pasted_content id="3f95">\nprever prosím, či ozaj chýbajú záznamy alebo o čo ide'),
      user('pozri toto\n<system-reminder priority="1">\nmachine text\n</system-reminder priority="1">\ntoto je na nás alebo na dodávateľovi?'),
    ]);
    const texts = (await collect()).map((i) => i.text);
    expect(texts).toEqual(["prever prosím, či ozaj chýbajú záznamy alebo o čo ide", "pozri toto\n\ntoto je na nás alebo na dodávateľovi?"]);
    expect(texts.join("")).not.toMatch(/pasted_content|system-reminder|terminálu|machine text/);
  });

  // Neuzavretá značka zahadzovala celú položku aj vtedy, keď nad ňou stála používateľova požiadavka
  // (v korpuse sa to vyskytovalo opakovane). Text pred značkou sa zachová, vložený obsah pod ňou nie.
  it("próza nad neuzavretou značkou ostáva, vložený obsah pod ňou sa zahodí", async () => {
    await write("u.jsonl", [
      user(
        "ahoj prejdi prosím zápis z porady, sú v ňom pripomienky k projektu\n" +
          '<pasted_content id="9">\n' +
          "TRANSCRIPT: dobrý deň, tu je zápis z porady, náklady 1 000 eur\n" +
          "pokračovanie vloženého textu bez uzatváracej značky",
      ),
      // strojový text od pozície 0 sa zahadzuje ďalej: neostane z neho nič
      user('<pasted_content id="10">\nvýpis terminálu bez konca'),
      user("<system-reminder>\nCodebase instructions bez konca"),
    ]);
    const texts = (await collect()).map((i) => i.text);
    expect(texts).toEqual(["ahoj prejdi prosím zápis z porady, sú v ňom pripomienky k projektu"]);
    expect(texts.join("")).not.toMatch(/pasted_content|TRANSCRIPT|1 000/);
  });
});
