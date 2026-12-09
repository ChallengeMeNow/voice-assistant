import { describe, it, expect } from "vitest";
import { nextBatch, markDone, type Progress } from "../../../lib/kb/batch.js";
import type { Item, Source } from "../../../lib/kb/sources/types.js";

const mk = (id: string, len: number): Item => ({ id, source: "t", when: "2026-01-01T00:00:00.000Z", text: "x".repeat(len) });
const empty: Progress = { done: [], updatedAt: "2026-01-01T00:00:00.000Z" };
function counted(all: Item[]) {
  const state = { pulled: 0 };
  async function* gen() {
    for (const it of all) {
      state.pulled++;
      yield it;
    }
  }
  return { state, iter: gen() };
}
async function* from(all: Item[]) {
  yield* all;
}

describe("nextBatch", () => {
  it("dávka sa plní do maxChars a nepretečie", async () => {
    const all = [mk("a", 400), mk("b", 400), mk("c", 400)];
    const batch = await nextBatch(from(all), empty, 1000);
    expect(batch.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("zo zdroja odoberie len toľko položiek, koľko treba — zvyšok sa nevyčerpá", async () => {
    const all = Array.from({ length: 100 }, (_, i) => mk(`i${i}`, 500));
    const { state, iter } = counted(all);
    const batch = await nextBatch(iter, empty, 1000);
    expect(batch).toHaveLength(2);
    expect(state.pulled).toBe(2); // presne naplnená dávka: žiadny ťah navyše
  });

  it("keď ďalšia položka nevojde, natiahne sa práve jedna navyše a nestratí sa", async () => {
    const all = Array.from({ length: 100 }, (_, i) => mk(`i${i}`, 400));
    const { state, iter } = counted(all);
    const batch = await nextBatch(iter, empty, 1000);
    expect(batch.map((i) => i.id)).toEqual(["i0", "i1"]);
    expect(state.pulled).toBe(3);
    const next = await nextBatch(from(all), markDone(empty, batch), 1000);
    expect(next[0].id).toBe("i2");
  });

  it("už spracované položky preskočí", async () => {
    const all = [mk("id1", 10), mk("id2", 10), mk("id3", 10)];
    const batch = await nextBatch(from(all), { done: ["id1"], updatedAt: empty.updatedAt }, 1000);
    expect(batch.map((i) => i.id)).toEqual(["id2", "id3"]);
  });

  it("po prerušení pokračuje presne tam, kde skončila — nič dvakrát, nič preskočené", async () => {
    const all = Array.from({ length: 25 }, (_, i) => mk(`i${i}`, 100 + (i % 3) * 150));
    let p = empty;
    const seen: string[] = [];
    for (let guard = 0; guard < 100; guard++) {
      const batch = await nextBatch(from(all), p, 700);
      if (batch.length === 0) break;
      seen.push(...batch.map((i) => i.id));
      p = markDone(p, batch);
      // "prerušenie": stav sa serializuje ako na disk a načíta nový
      p = JSON.parse(JSON.stringify(p));
    }
    expect(seen).toEqual(all.map((i) => i.id));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("jedna položka väčšia než maxChars sa aj tak spracuje sama", async () => {
    const all = [mk("big", 5000), mk("small", 10)];
    const batch = await nextBatch(from(all), empty, 1000);
    expect(batch.map((i) => i.id)).toEqual(["big"]);
    const next = await nextBatch(from(all), markDone(empty, batch), 1000);
    expect(next.map((i) => i.id)).toEqual(["small"]);
  });

  it("obrovská položka za malou nezablokuje ani nezmizne", async () => {
    const all = [mk("s", 10), mk("big", 5000)];
    const first = await nextBatch(from(all), empty, 1000);
    expect(first.map((i) => i.id)).toEqual(["s"]);
    const second = await nextBatch(from(all), markDone(empty, first), 1000);
    expect(second.map((i) => i.id)).toEqual(["big"]);
  });

  it("duplicitné id v zdroji sa v dávke neobjaví dvakrát", async () => {
    const batch = await nextBatch(from([mk("a", 10), mk("a", 10), mk("b", 10)]), empty, 1000);
    expect(batch.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("preskakovanie je rýchle aj pri 100k hotových položiek", async () => {
    const done = Array.from({ length: 100_000 }, (_, i) => `i${i}`);
    const all = Array.from({ length: 100_010 }, (_, i) => mk(`i${i}`, 1));
    const t = Date.now();
    const batch = await nextBatch(from(all), { done, updatedAt: empty.updatedAt }, 1000);
    expect(batch).toHaveLength(10);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("obnova po páde pred markDone", () => {
  // Chrbtica behu je nextBatch -> model -> markDone -> postup na disk. Pád kdekoľvek pred
  // markDone nesmie položky stratiť ani preskočiť: ten istý postup musí dať tú istú dávku.
  // Pokrytie to doteraz nemalo — testovalo sa len pokračovanie PO úspešnom markDone.
  const all = [mk("a", 400), mk("b", 400), mk("c", 400), mk("d", 400)];

  it("dve volania s tým istým postupom dajú tú istú dávku", async () => {
    const first = await nextBatch(from(all), empty, 1000);
    const again = await nextBatch(from(all), empty, 1000);
    expect(first.map((i) => i.id)).toEqual(["a", "b"]);
    expect(again.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it("až markDone posunie dávku ďalej — a nič sa nepreskočí", async () => {
    const first = await nextBatch(from(all), empty, 1000);
    const p = markDone(empty, first, "2026-01-02T00:00:00.000Z");
    const second = await nextBatch(from(all), p, 1000);
    expect(second.map((i) => i.id)).toEqual(["c", "d"]);
    const done = markDone(p, second, "2026-01-03T00:00:00.000Z");
    expect(done.done.sort()).toEqual(["a", "b", "c", "d"]);
    expect(await nextBatch(from(all), done, 1000)).toEqual([]);
  });

  it("opakovaný pád nikdy neposunie postup a dávka sa nezmenší", async () => {
    for (let i = 0; i < 3; i++) {
      const batch = await nextBatch(from(all), empty, 1000);
      expect(batch.map((x) => x.id)).toEqual(["a", "b"]);
      expect(empty.done).toEqual([]); // nextBatch je čistá: postup sa nemení sám
    }
  });
});

describe("markDone", () => {
  it("je čistá — nemení vstup", () => {
    const p: Progress = { done: ["a"], updatedAt: "2026-01-01T00:00:00.000Z" };
    const out = markDone(p, [mk("b", 1)]);
    expect(p).toEqual({ done: ["a"], updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(out.done).toEqual(["a", "b"]);
    expect(out).not.toBe(p);
  });

  it("je idempotentná a done neobsahuje duplicity", () => {
    const once = markDone(empty, [mk("a", 1), mk("b", 1)]);
    const twice = markDone(once, [mk("b", 1), mk("a", 1)]);
    expect(twice.done).toEqual(["a", "b"]);
    expect(markDone({ done: ["a", "a"], updatedAt: "x" }, []).done).toEqual(["a"]);
  });

  it("updatedAt je ISO časová pečiatka", () => {
    const out = markDone(empty, []);
    expect(out.updatedAt).toBe(new Date(out.updatedAt).toISOString());
    expect(out.updatedAt).not.toBe(empty.updatedAt);
  });
});

// Názov bol „Task 5b" — slovník priebehu práce, nie opis chovania; po mesiacoch nikomu nepovie nič.
describe("ochrany vstupu a nezávislosť od skip", () => {
  it("markDone prijme vstreknutý now", () => {
    const out = markDone(empty, [mk("a", 1)], "2030-05-06T07:08:09.000Z");
    expect(out.updatedAt).toBe("2030-05-06T07:08:09.000Z");
    expect(out.done).toEqual(["a"]);
  });

  it("nekonečný alebo NaN maxChars je odmietnutý slovenskou hláškou", async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      // Hláška ide do zhrnutia, ktoré používateľ čita (aj nahlas): test kontroloval len slovo
      // „maxChars", takže anglická hláška by prešla.
      const err = await nextBatch(from([mk("a", 1)]), empty, bad).catch((e: Error) => e);
      expect(err, String(bad)).toBeInstanceOf(Error);
      expect((err as Error).message, String(bad)).toBe(`maxChars musí byť konečné číslo, dostal som ${bad}.`);
    }
  });

  it("maxChars 0 alebo záporné sa správa ako doteraz (jedna položka)", async () => {
    expect((await nextBatch(from([mk("a", 5), mk("b", 5)]), empty, 0)).map((i) => i.id)).toEqual(["a"]);
    expect((await nextBatch(from([mk("a", 5), mk("b", 5)]), empty, -3)).map((i) => i.id)).toEqual(["a"]);
  });

  it("správnosť nezávisí od toho, či zdroj skip ctí (nextBatch berie iterátor a filtruje sám)", async () => {
    const all = [mk("a", 1), mk("b", 1), mk("c", 1)];
    const p: Progress = { done: ["a", "b"], updatedAt: "x" };
    const skip = (id: string) => p.done.includes(id);
    const honouring: Source = { name: "t", list: (sk) => from(all.filter((i) => !sk?.(i.id))) };
    const ignoring: Source = { name: "t", list: () => from(all) };
    expect((await nextBatch(honouring.list(skip), p, 100)).map((i) => i.id)).toEqual(["c"]);
    expect((await nextBatch(ignoring.list(skip), p, 100)).map((i) => i.id)).toEqual(["c"]);
  });
});
