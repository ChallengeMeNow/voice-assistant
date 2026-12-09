import { describe, expect, it } from "vitest";
import { STALE_CEILING_MS, FPS_ROZBALENA, FPS_ZLOZENA, REPOZITARE_TVARY, TEMY_TVARY, intervalMs, mergeSnapshot, orez, snimokJeNaRade, popisPostupu, popisRepozitarov, popisTem, predChvilou } from "../../mac/app/labels.js";
import type { Snapshot } from "../../mac/widget/snapshot.js";

const base: Snapshot = { state: "pokoj", takenAt: "2026-12-08T10:00:00.000Z", localDir: "/x" };

describe("popisPostupu — chýbajúce pole nie je prázdne pole", () => {
  it("chýbajúce processed: text je dôvod, nie počet", () => {
    const r = popisPostupu({ ...base, processedError: "Súbor postup.json sa nedá prečítať." });
    expect(r).toEqual({ text: "Súbor postup.json sa nedá prečítať.", jePocet: false });
  });
  it("chýbajúce processed bez dôvodu: stále nie nula ani „nič spracované“", () => {
    const r = popisPostupu(base);
    expect(r.jePocet).toBe(false);
    expect(r.text).not.toMatch(/Zatiaľ nič spracované/);
    expect(r.text).not.toBe("0");
    expect(r.text.length).toBeGreaterThan(0);
  });
  it("prázdne processed bez chyby: zmeraná nula", () => {
    expect(popisPostupu({ ...base, processed: [] })).toEqual({ text: "Zatiaľ nič spracované", jePocet: false });
  });
  it("neprázdne processed: súčet ako počet", () => {
    const r = popisPostupu({ ...base, processed: [{ source: "a", done: 3 }, { source: "b", done: 4 }] });
    expect(r).toEqual({ text: "7", jePocet: true });
  });
  it("processed s nulovými done je zmeraná nula, ale počet", () => {
    expect(popisPostupu({ ...base, processed: [{ source: "a", done: 0 }] })).toEqual({ text: "0", jePocet: true });
  });
});

describe("popisRepozitarov", () => {
  it("chýbajúce repos: dôvod, nie „dnes sa nikde necommitovalo“", () => {
    expect(popisRepozitarov({ ...base, reposError: "Sken priečinka ešte beží (1,2 s)." })).toBe("Sken priečinka ešte beží (1,2 s).");
  });
  it("chýbajúce repos bez dôvodu: stále nie tvrdenie o nule ani o zlyhaní — „zatiaľ nezmerané“", () => {
    expect(popisRepozitarov(base)).toBe("Zatiaľ nezmerané.");
  });
  it("prázdne repos: zmeraná nula", () => {
    expect(popisRepozitarov({ ...base, repos: [] })).toBe("Dnes sa zatiaľ nikde necommitovalo.");
  });
  it("neprázdne repos: null (kreslí sa zoznam)", () => {
    expect(popisRepozitarov({ ...base, repos: [{ name: "a", dirty: 0, lastCommitAt: "2026-12-08T09:00:00.000Z" }] })).toBeNull();
  });
});

describe("predChvilou", () => {
  const now = new Date(2026, 11, 8, 15, 0, 0).getTime();
  const ago = (ms: number) => new Date(now - ms).toISOString();
  it("30 s → pred chvíľou", () => expect(predChvilou(ago(30_000), now)).toBe("pred chvíľou"));
  it("5 min", () => expect(predChvilou(ago(5 * 60_000), now)).toBe("pred 5 min"));
  it("59 min", () => expect(predChvilou(ago(59 * 60_000), now)).toBe("pred 59 min"));
  it("2 h", () => expect(predChvilou(ago(2 * 3_600_000), now)).toBe("pred 2 h"));
  it("včera → dátum, nie hodiny", () => {
    const včera = new Date(2026, 11, 7, 16, 0, 0).toISOString(); // 23 h pred, ale iný deň
    expect(predChvilou(včera, now)).toBe("7. 12.");
  });
  it("starší dátum", () => expect(predChvilou(new Date(2026, 10, 30, 9, 0).toISOString(), now)).toBe("30. 11."));
  it("budúcnosť (nesúlad hodín) → pred chvíľou, nie záporné číslo", () =>
    expect(predChvilou(new Date(now + 5 * 60_000).toISOString(), now)).toBe("pred chvíľou"));
  it("nečitateľný čas sa nevydáva za hodnotu", () => expect(predChvilou("nie-dátum", now)).toBe("čas neznámy"));
});

describe("intervalMs", () => {
  it("rozbalené 2 s, zložené 10 s", () => {
    expect(intervalMs(true)).toBe(2000);
    expect(intervalMs(false)).toBe(10_000);
  });
});

describe("popisPostupu — prázdne pole s dôvodom nie je zmeraná nula", () => {
  it("prázdne processed + processedError → dôvod, nie „nič spracované“", () => {
    const r = popisPostupu({ ...base, processed: [], processedError: "progress-2.json je poškodený." });
    expect(r).toEqual({ text: "progress-2.json je poškodený.", jePocet: false });
  });
  it("prázdne processed bez dôvodu → „nič spracované“", () => {
    expect(popisPostupu({ ...base, processed: [] }).text).toBe("Zatiaľ nič spracované");
  });
});

describe("popisTem — trojstavová logika", () => {
  it("chýbajúce topics: dôvod, nie „prázdna báza“", () => {
    expect(popisTem({ ...base, topicsError: "Drive neodpovedá." })).toEqual({ topics: null, text: "Drive neodpovedá.", poznamka: null });
    expect(popisTem(base).text).not.toMatch(/prázdna/);
  });
  // M6: zložený snapshot (každý štart, každý zložený tik) nemá hodnotu ani dôvod — to nie je zlyhanie.
  it("chýbajúce témy bez dôvodu: „zatiaľ nezmerané“, netvrdí zlyhanie", () => {
    expect(popisTem(base).text).toBe("Zatiaľ nezmerané.");
    expect(popisTem(base).text).not.toMatch(/nepodarilo/);
  });
  it("prázdne topics bez dôvodu: zmeraná nula", () => {
    expect(popisTem({ ...base, topics: [] })).toEqual({ topics: null, text: "Znalostná báza je zatiaľ prázdna.", poznamka: null });
  });
  it("prázdne topics s dôvodom: dôvod, nie zmeraná nula", () => {
    expect(popisTem({ ...base, topics: [], topicsError: "chyba" }).text).toBe("chyba");
  });
  it("neprázdne topics: zoznam; chyba ide ako poznámka", () => {
    expect(popisTem({ ...base, topics: ["a", "b"], topicsError: "stará chyba" })).toEqual({ topics: ["a", "b"], text: null, poznamka: "stará chyba" });
    expect(popisTem({ ...base, topics: ["a"] }).poznamka).toBeNull();
  });
});

describe("mergeSnapshot — zložený snapshot nemaže posledné podrobné údaje", () => {
  const repo = { name: "r", dirty: 0, lastCommitAt: "2026-12-08T09:00:00.000Z" };
  const prev: Snapshot = {
    ...base,
    topics: ["t"], topicsAt: "2026-12-08T09:59:00.000Z",
    repos: [repo], reposAt: "2026-12-08T09:58:00.000Z",
    processed: [{ source: "x", done: 1 }],
  };
  it("snapshot bez podrobností ponechá obe skupiny aj s vekom", () => {
    const m = mergeSnapshot(prev, { ...base, takenAt: "2026-12-08T10:00:10.000Z", state: "pracuje" });
    expect(m.topics).toEqual(["t"]);
    expect(m.topicsAt).toBe("2026-12-08T09:59:00.000Z");
    expect(m.repos).toEqual([repo]);
    expect(m.reposAt).toBe("2026-12-08T09:58:00.000Z");
    expect(m.state).toBe("pracuje");
    expect(m.takenAt).toBe("2026-12-08T10:00:10.000Z");
  });
  it("skupiny sú nezávislé: nové témy nenahradia repozitáre a naopak", () => {
    const a = mergeSnapshot(prev, { ...base, topics: ["n"], topicsAt: "2026-12-08T10:00:00.000Z" });
    expect(a.topics).toEqual(["n"]);
    expect(a.repos).toEqual([repo]);
    const b = mergeSnapshot(prev, { ...base, repos: [], reposAt: "2026-12-08T10:00:00.000Z" });
    expect(b.repos).toEqual([]); // zmeraná nula nahradí starý zoznam
    expect(b.topics).toEqual(["t"]);
  });
  it("snapshot s chybou skupiny ju nahradí — stará hodnota sa nevydáva za čerstvú", () => {
    const m = mergeSnapshot(prev, { ...base, reposError: "Sken zlyhal." });
    expect(m.repos).toBeUndefined();
    expect(m.reposError).toBe("Sken zlyhal.");
    expect(m.reposAt).toBeUndefined();
    const t = mergeSnapshot(prev, { ...base, topicsError: "Drive padol." });
    expect(t.topics).toBeUndefined();
    expect(t.topicsError).toBe("Drive padol.");
  });
  it("samotné topicsAt (bez hodnoty) tiež nahrádza skupinu", () => {
    const m = mergeSnapshot(prev, { ...base, topicsAt: "2026-12-08T10:00:00.000Z" });
    expect(m.topics).toBeUndefined();
  });
  it("samotné reposAt (bez hodnoty) tiež nahrádza skupinu", () => {
    const m = mergeSnapshot(prev, { ...base, reposAt: "2026-12-08T10:00:00.000Z" });
    expect(m.repos).toBeUndefined();
  });
  it("processed sa neponecháva — berie sa vždy z nového snapshotu", () => {
    const m = mergeSnapshot(prev, { ...base });
    expect(m.processed).toBeUndefined();
  });
  it("chyba z predošlého kola sa neťahá do ďalšieho, keď nová skupina prišla čistá", () => {
    const withErr = mergeSnapshot(prev, { ...base, reposError: "e" });
    const clean = mergeSnapshot(withErr, { ...base, repos: [repo], reposAt: "2026-12-08T10:00:00.000Z" });
    expect(clean.reposError).toBeUndefined();
  });
});

describe("orez — zoznam sa neorezáva potichu", () => {
  it("do limitu: nič skryté", () => {
    expect(orez([1, 2, 3], 3, TEMY_TVARY)).toEqual({ shown: [1, 2, 3], skryte: 0, dalsich: null });
  });
  it("nad limit: prvé N, počet skrytých a text", () => {
    expect(orez([1, 2, 3, 4, 5], 3, TEMY_TVARY)).toEqual({ shown: [1, 2, 3], skryte: 2, dalsich: "+ 2 ďalšie témy" });
  });
  it("témy (ženský rod): 1 ďalšia téma, 2–4 ďalšie témy, 5+ ďalších tém", () => {
    expect(orez([1, 2], 1, TEMY_TVARY).dalsich).toBe("+ 1 ďalšia téma");
    expect(orez([1, 2, 3, 4, 5], 1, TEMY_TVARY).dalsich).toBe("+ 4 ďalšie témy");
    expect(orez(Array.from({ length: 20 }, (_, i) => i), 8, TEMY_TVARY).dalsich).toBe("+ 12 ďalších tém");
  });
  it("repozitáre (mužský rod): 1 ďalší repozitár, 2–4 ďalšie repozitáre, 5+ ďalších repozitárov", () => {
    expect(orez([1, 2], 1, REPOZITARE_TVARY).dalsich).toBe("+ 1 ďalší repozitár");
    expect(orez([1, 2, 3, 4, 5], 1, REPOZITARE_TVARY).dalsich).toBe("+ 4 ďalšie repozitáre");
    expect(orez(Array.from({ length: 20 }, (_, i) => i), 8, REPOZITARE_TVARY).dalsich).toBe("+ 12 ďalších repozitárov");
  });
  it("hranice tvarov: 4 → ďalšie, 5 → ďalších", () => {
    expect(orez([0, 1, 2, 3, 4, 5], 1, TEMY_TVARY).dalsich).toBe("+ 5 ďalších tém");
    expect(orez([0, 1, 2, 3, 4], 1, TEMY_TVARY).dalsich).toBe("+ 4 ďalšie témy");
  });
});

describe("snímková frekvencia", () => {
  it("zložená 30, rozbalená 60 (zmerané: ~16 % vs ~37 % jadra)", () => {
    expect(FPS_ZLOZENA).toBe(30);
    expect(FPS_ROZBALENA).toBe(60);
  });
  it("30 fps na 60 Hz displeji kreslí každý druhý snímok", () => {
    let last = -Infinity, n = 0;
    for (let i = 0; i < 60; i++) {
      const t = i * (1000 / 60);
      if (snimokJeNaRade(t, last, 30)) { last = t; n++; }
    }
    expect(n).toBe(30);
  });
  it("60 fps kreslí každý snímok", () => {
    let last = -Infinity, n = 0;
    for (let i = 0; i < 60; i++) {
      const t = i * (1000 / 60);
      if (snimokJeNaRade(t, last, 60)) { last = t; n++; }
    }
    expect(n).toBe(60);
  });
  it("prvý snímok sa kreslí vždy", () => expect(snimokJeNaRade(0, -Infinity, 30)).toBe(true));
});

// M7: renderer drží poslednú skupinu aj cez hodiny zloženého stavu. Bez stropu veku by pod nadpisom
// „dnes" mohlo ostať včerajšie s popisom „pred 15 min".
describe("mergeSnapshot — strop veku ponechanej skupiny", () => {
  const repo = { name: "r", dirty: 0, lastCommitAt: "2026-12-08T09:00:00.000Z" };
  const T0 = Date.parse("2026-12-08T10:00:00.000Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const prev: Snapshot = { ...base, topics: ["t"], topicsAt: iso(T0), repos: [repo], reposAt: iso(T0) };
  const composed = (at: number): Snapshot => ({ ...base, takenAt: iso(at) });

  it("strop je rovnaký ako v snapshot.ts (jedna hodnota, nie dve kópie)", () => {
    expect(STALE_CEILING_MS).toBe(5 * 60_000);
  });
  it("tesne pod stropom sa skupina ponechá", () => {
    const m = mergeSnapshot(prev, composed(T0 + STALE_CEILING_MS - 1));
    expect(m.topics).toEqual(["t"]);
    expect(m.repos).toEqual([repo]);
  });
  it("na strope a nad ním sa skupina zahodí (chýba, ako pri studenom štarte)", () => {
    const m = mergeSnapshot(prev, composed(T0 + STALE_CEILING_MS));
    expect(m.topics).toBeUndefined();
    expect(m.topicsAt).toBeUndefined();
    expect(m.repos).toBeUndefined();
    expect(m.reposAt).toBeUndefined();
    expect(mergeSnapshot(prev, composed(T0 + 3 * 3_600_000)).repos).toBeUndefined();
  });
  it("skupiny sa starnú nezávisle", () => {
    const p2: Snapshot = { ...prev, topicsAt: iso(T0 + 4 * 60_000) }; // témy o 4 min novšie
    const m = mergeSnapshot(p2, composed(T0 + STALE_CEILING_MS + 1000));
    expect(m.repos).toBeUndefined();
    expect(m.topics).toEqual(["t"]);
  });
  it("repozitáre z iného kalendárneho dňa sa zahodia aj pod stropom (cez polnoc)", () => {
    const a = new Date(2026, 11, 8, 23, 58).getTime();
    const p: Snapshot = { ...base, repos: [repo], reposAt: iso(a), takenAt: iso(a) };
    const m = mergeSnapshot(p, composed(new Date(2026, 11, 9, 0, 1).getTime()));
    expect(m.repos).toBeUndefined();
  });
});

