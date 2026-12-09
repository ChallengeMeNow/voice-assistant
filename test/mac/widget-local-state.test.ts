import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readLocalState } from "../../mac/widget/local-state.js";

const T0 = Date.parse("2026-12-08T12:00:00.000Z");
const now = () => T0;

function dir(): string {
  return mkdtempSync(join(tmpdir(), "widget-stav-"));
}

function lock(d: string, pid: number, startedAt: string): void {
  writeFileSync(join(d, "kb-batch.lock"), JSON.stringify({ pid, token: "t", startedAt }));
}

function progress(d: string, source: string, done: string[], parserVersion = 4): void {
  writeFileSync(
    join(d, `progress-${source}.json`),
    JSON.stringify({ source, done, updatedAt: new Date(T0 - 60_000).toISOString(), parserVersion }),
  );
}

describe("readLocalState", () => {
  it("zámok so živým pid a čerstvým časom znamená, že dávka beží", () => {
    const d = dir();
    lock(d, 1234, new Date(T0 - 60_000).toISOString());
    const r = readLocalState(d, now, () => true);
    expect(r.busy).toBe(true);
    rmSync(d, { recursive: true, force: true });
  });

  it("zámok s mŕtvym pid znamená pokoj, nie beh", () => {
    const d = dir();
    lock(d, 1234, new Date(T0 - 60_000).toISOString());
    const r = readLocalState(d, now, () => false);
    expect(r.busy).toBe(false);
    rmSync(d, { recursive: true, force: true });
  });

  it("zámok starší než 6 hodín znamená pokoj aj pri živom pid", () => {
    const d = dir();
    lock(d, 1234, new Date(T0 - 7 * 60 * 60_000).toISOString());
    const r = readLocalState(d, now, () => true);
    expect(r.busy).toBe(false);
    rmSync(d, { recursive: true, force: true });
  });

  it("poškodený progress súbor vynechá iba svoj zdroj, zvyšok odpovede ostane", () => {
    const d = dir();
    progress(d, "transcripts", ["a", "b", "c"]);
    writeFileSync(join(d, "progress-mail.json"), "{toto nie je json");
    const r = readLocalState(d, now, () => false);
    expect(r.processed).toEqual([{ source: "transcripts", done: 3 }]);
    expect(r.processedError).toMatch(/progress-mail\.json/);
    rmSync(d, { recursive: true, force: true });
  });

  it("bez localDir vráti pokoj a žiadne počty", () => {
    const r = readLocalState(join(tmpdir(), "tento-priecinok-neexistuje-widget"), now, () => true);
    expect(r.busy).toBe(false);
    expect(r.processed).toBeUndefined();
    expect(r.processedError).toBeTruthy();
  });

  it("lastBatchAt je čas poslednej zmeny najnovšieho progress súboru", () => {
    const d = dir();
    progress(d, "transcripts", ["a"]);
    const r = readLocalState(d, now, () => false);
    expect(r.lastBatchAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    rmSync(d, { recursive: true, force: true });
  });

  // I2 z finálnej recenzie: runner pri nesúhlasnej parserVersion beh ZASTAVÍ a žiada
  // rozhodnutie človeka. Widget to predtým ignoroval a ukazoval počet, ktorý už nič neznamená,
  // v jedinej situácii, kedy je dávka zablokovaná.
  it("progress s inou parserVersion sa nepočíta a odpoveď nesie dôvod", () => {
    const d = dir();
    progress(d, "transcripts", ["a", "b"], 3);
    const r = readLocalState(d, now, () => false);
    expect(r.processed).toEqual([]);
    expect(r.processedError).toMatch(/parserVersion/);
    rmSync(d, { recursive: true, force: true });
  });

  // I3: "zatiaľ nič spracované" smie znamenať iba zmeranú nulu, nie "nepozrel som sa".
  it("žiadny progress súbor je zmeraná nula, nie neznámo", () => {
    const d = dir();
    const r = readLocalState(d, now, () => false);
    expect(r.processed).toEqual([]);
    expect(r.processedError).toBeUndefined();
    rmSync(d, { recursive: true, force: true });
  });
});
