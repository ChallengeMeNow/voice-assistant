import { describe, it, expect, vi } from "vitest";
import { buildProfile, loadProfile, refreshProfile, PROFILE_MAX_CHARS, PROFILE_PATH } from "../../../lib/kb/profile.js";
import type { KbStore } from "../../../lib/kb/store/drive.js";

function fakeStore(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const store: KbStore = {
    put: vi.fn(async (p: string, md: string) => void files.set(p, md)),
    get: vi.fn(async (p: string) => files.get(p) ?? null),
    list: vi.fn(async () => [...files.keys()]),
  };
  return { store, files };
}

const veta = (i: number) => `Tvrdenie číslo ${i} o tom, ako subjekt rozhoduje. [isté] „citát ${i}“ (mail, 2026-01-01)\n`;
const hodneSekcii = Array.from({ length: 40 }, (_, k) => ({
  topic: `Téma ${k}`,
  markdown: Array.from({ length: 10 }, (_, i) => veta(i)).join(""),
}));

describe("buildProfile", () => {
  it("profil nikdy neprekročí strop", () => {
    expect(buildProfile(hodneSekcii).text.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
  });
  it("pri skrátení to oznámi, nie potichu", () => {
    expect(buildProfile(hodneSekcii).truncated).toBe(true);
  });
  it("skracuje deterministicky — dvakrát rovnaký vstup dá rovnaký výstup", () => {
    expect(buildProfile(hodneSekcii)).toEqual(buildProfile(hodneSekcii));
  });
  it("sekcie odoberá od konca zoznamu a celé, nie uprostred vety", () => {
    const r = buildProfile(hodneSekcii);
    expect(r.text).toContain("Téma 0");
    expect(r.text).not.toContain("Téma 39");
    for (const line of r.text.split("\n").filter((l) => l.startsWith("Tvrdenie"))) expect(line).toMatch(/\(mail, 2026-01-01\)$/);
  });
  it("profil, ktorý sa zmestí, sa neskracuje a nie je nafúknutý", () => {
    const r = buildProfile([{ topic: "A", markdown: "Jedna veta. [isté] „x“ (mail, 2026-01-01)" }]);
    expect(r.truncated).toBe(false);
    expect(r.text.length).toBeLessThan(300);
  });
  it("jedna priveľká prvá sekcia sa orezá po riadkoch, nie na prázdno", () => {
    const r = buildProfile([{ topic: "Obrovská", markdown: Array.from({ length: 400 }, (_, i) => veta(i)).join("") }]);
    expect(r.truncated).toBe(true);
    expect(r.text).toContain("Tvrdenie číslo 0");
    expect(r.text.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
  });
  it("bez sekcií vráti prázdny text bez skrátenia", () => {
    expect(buildProfile([])).toEqual({ text: "", truncated: false });
  });
});

describe("loadProfile", () => {
  it("keď profil na Drive nie je, vráti null a nespadne", async () => {
    expect(await loadProfile(fakeStore().store)).toBeNull();
  });
  it("keď čítanie zlyhá, vráti null a nespadne", async () => {
    const { store } = fakeStore();
    store.get = vi.fn(async () => { throw new Error("sieť"); });
    expect(await loadProfile(store)).toBeNull();
  });
});

describe("refreshProfile", () => {
  const topic = (h1: string | null, lines: string[]) => (h1 ? `# ${h1}\n\n` : "") + lines.join("\n") + "\n";
  const prof = async (store: KbStore) => (await loadProfile(store))!;
  it("zloží profil z tém, uloží ho a loadProfile ho vráti", async () => {
    const { store } = fakeStore({
      "rozhodovanie.md": topic("Spôsob rozhodovania", ["Rozhoduje rýchlo. [isté] „idem do toho“ (chat, 2026-02-01)"]),
    });
    const r = await refreshProfile(store);
    expect(r.truncated).toBe(false);
    const p = await prof(store);
    expect(p).toContain("Spôsob rozhodovania");
    expect(p).toContain("Rozhoduje rýchlo.");
  });
  it("vlastný profil nepoužije ako vstup, ani opakovane", async () => {
    const { store, files } = fakeStore({ "a.md": topic("A", ["Fakt A. [isté] „a“ (chat, 2026-02-01)"]) });
    await refreshProfile(store);
    const first = files.get(PROFILE_PATH)!;
    await refreshProfile(store);
    expect(files.get(PROFILE_PATH)).toBe(first);
    expect(store.get).not.toHaveBeenCalledWith(PROFILE_PATH);
  });
  it("téma bez H1 dostane názov z názvu súboru", async () => {
    const { store } = fakeStore({ "stare-veci.md": "Voľný text. [isté] „x“ (chat, 2026-02-01)\n" });
    await refreshProfile(store);
    expect(await prof(store)).toContain("stare-veci");
  });
  it("slabé stopy (aj v inej veľkosti písmen) do profilu nejdú, „zatiaľ nedostatok dôkazov“ ostáva", async () => {
    const { store } = fakeStore({
      "a.md": topic("A", ["Silné. [isté] „a“ (chat, 2026-02-01)", "Slabé. [slabá stopa] „b“ (chat, 2026-02-01)", "Slabé2. [Slabá stopa] „b“ (chat, 2026-02-01)", "zatiaľ nedostatok dôkazov o ničom"]),
    });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("Silné.");
    expect(p).not.toContain("Slabé.");
    expect(p).not.toContain("Slabé2.");
    expect(p).toContain("zatiaľ nedostatok dôkazov o ničom");
    expect(p).toMatch(/slab\S* stop\S* sú vynechané/i);
  });
  it("zlúčený riadok s viacerými citátmi sa nerozbije a zachová rozsah rokov", async () => {
    const { store } = fakeStore({
      "a.md": topic("A", ['Zlúčené. [isté] „a", „b“ (5 prípadov, 2025-01 až 2026-03)'.replace('"', "“")]),
    });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("- Zlúčené. [isté, 2025–2026]");
    expect(p).not.toContain("„");
    expect(p).not.toContain("prípadov");
  });
  it("zdroj so zátvorkou v citácii sa odstráni celý, rok ostane", async () => {
    const { store } = fakeStore({ "a.md": topic("A", ["Fakt. [pravdepodobné] „x“ (chat (Claude Code), 2024-02-02)"]) });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("- Fakt. [pravdepodobné, 2024]");
    expect(p).not.toContain("Claude Code");
  });
  it("jednoročné tvrdenia nesú rok, dve rôzne roky dajú rozsah", async () => {
    const { store } = fakeStore({
      "a.md": topic("A", ["Raz. [isté] „x“ (chat, 2023-05-01)", "Dvakrát. [isté] „x“ (chat, 2023-05-01), „y“ (mail, 2025-01-01)"]),
    });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("Raz. [isté, 2023]");
    expect(p).toContain("Dvakrát. [isté, 2023–2025]");
  });
  it("téma, ktorej jediný riadok je citát, nevyrobí prázdnu sekciu, no v obsahu ostane", async () => {
    const { store } = fakeStore({
      "a.md": topic("Len citát", ["[isté] „x“ (chat, 2026-02-01)"]),
      "b.md": topic("B", ["Fakt B. [isté] „x“ (chat, 2026-02-01)"]),
    });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).not.toMatch(/^-\s*$/m);
    expect(p).not.toContain("## Len citát");
    expect(p).toContain("- Len citát (a.md)");
  });
  it("číslo, ktoré len vyzerá ako rok, rok nedá", async () => {
    const { store } = fakeStore({
      "a.md": topic("A", [
        "Prvé. [isté] „x“ (chat, 2000 riadkov)",
        "Druhé. [isté] „x“ (5 prípadov, 1999 EUR, 2026-01-01)",
        "Tretie. [isté] „x“ (chat, 2025-03)",
      ]),
    });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("- Prvé. [isté]\n");
    expect(p).toContain("- Druhé. [isté, 2026]");
    expect(p).not.toContain("1999");
    expect(p).not.toContain("2000");
    expect(p).toContain("- Tretie. [isté, 2025]");
  });
  it("pri nasýtení rozpočtu dostane tvrdenie aj malá téma so slabinami, nie len veľké", async () => {
    const files: Record<string, string> = {};
    for (let k = 0; k < 60; k++) {
      files[`t${String(k).padStart(2, "0")}.md`] = topic(`Téma ${k}`, Array.from({ length: 5 }, (_, i) => `Tvrdenie ${i} témy ${k} s dlhším popisom správania. [isté] „c“ (chat, 2026-02-01)`));
    }
    files["zz-slabiny.md"] = topic("Slabiny", ["Zabúda zalievať kvety. [pravdepodobné] „x“ (chat, 2026-02-01)", "zatiaľ nedostatok dôkazov o delegovaní"]);
    const { store } = fakeStore(files);
    const r = await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("## Slabiny");
    expect(p).toContain("Zabúda zalievať kvety.");
    expect(r.omittedTopics).not.toContain("Slabiny");
    expect(p.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
  });
  it("tvrdenie, ktoré sa nezmestí, nezablokuje kratšie tvrdenie tej istej témy", async () => {
    const filler: Record<string, string> = {};
    for (let k = 0; k < 40; k++) filler[`f${String(k).padStart(2, "0")}.md`] = topic(`Výplň ${k}`, [`Výplňové tvrdenie číslo ${k} dosť dlhé na zaplnenie. [isté] „c“ (chat, 2026-02-01)`]);
    filler["x.md"] = topic("X", ["D".repeat(5000) + ". [isté] „c“ (chat, 2026-02-01)", "Krátke. [pravdepodobné] „c“ (chat, 2026-02-01)"]);
    const { store } = fakeStore(filler);
    await refreshProfile(store);
    expect(await prof(store)).toContain("- Krátke. [pravdepodobné");
  });
  it("obsah vymenúva každú tému s názvom súboru", async () => {
    const { store } = fakeStore({
      "silne.md": topic("Silné stránky", ["S. [isté] „x“ (chat, 2026-02-01)"]),
      "limity.md": topic("Limity", ["L. [pravdepodobné] „x“ (chat, 2026-02-01)"]),
    });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("- Silné stránky (silne.md)");
    expect(p).toContain("- Limity (limity.md)");
  });
  it("pri strope má zastúpenie každá téma, aj keď má menej istých tvrdení", async () => {
    const many = Array.from({ length: 200 }, (_, i) => `Silná stránka ${i} s dlhším popisom, aby zabrala miesto. [isté] „c${i}“ (chat, 2026-02-01)`);
    const { store } = fakeStore({
      "limity.md": topic("Limity", ["Zabúda zalievať kvety. [pravdepodobné] „x“ (chat, 2026-02-01)"]),
      "silne.md": topic("Silné stránky", many),
    });
    const r = await refreshProfile(store);
    expect(r.truncated).toBe(true);
    const p = await prof(store);
    expect(p).toContain("## Limity");
    expect(p).toContain("Zabúda zalievať kvety.");
    expect(p).toContain("skrátený");
    expect(p.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
    expect(r.omittedTopics).toEqual([]);
  });
  it("v rámci témy idú isté pred pravdepodobnými, aj keď sú v súbore neskôr", async () => {
    const lines = [
      ...Array.from({ length: 150 }, (_, i) => `Možno ${i} dlhší text tvrdenia na zaplnenie. [pravdepodobné] „c“ (chat, 2026-02-01)`),
      "Určite toto. [isté] „c“ (chat, 2026-02-01)",
    ];
    const { store } = fakeStore({ "a.md": topic("A", lines) });
    await refreshProfile(store);
    expect(await prof(store)).toContain("Určite toto.");
  });
  it("téma, na ktorú nezostal rozpočet, sa vráti v omittedTopics a ostane v obsahu", async () => {
    const files: Record<string, string> = {};
    for (let k = 0; k < 120; k++) files[`t${String(k).padStart(3, "0")}.md`] = topic(`Téma ${k}`, [`Fakt ${k} s dlhším popisom a podrobnosťami pre výplň. [isté] „c“ (chat, 2026-02-01)`]);
    const { store } = fakeStore(files);
    const r = await refreshProfile(store);
    expect(r.truncated).toBe(true);
    expect(r.omittedTopics.length).toBeGreaterThan(0);
    const p = await prof(store);
    expect(p.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
    for (const t of r.omittedTopics) expect(p).toContain(`- ${t} (`);
  });
  it("remíza v oboch kritériách dá rovnaký profil bez ohľadu na poradie vloženia", async () => {
    const mk = (order: string[]) => {
      const f: Record<string, string> = {};
      for (const n of order) f[`${n}.md`] = topic(n.toUpperCase(), [`Fakt ${n}. [isté] „c“ (chat, 2026-02-01)`]);
      return fakeStore(f).store;
    };
    const s1 = mk(["b", "a", "c"]);
    const s2 = mk(["c", "a", "b"]);
    await refreshProfile(s1);
    await refreshProfile(s2);
    expect(await loadProfile(s1)).toBe(await loadProfile(s2));
  });
  it("bez tém profil nezapíše", async () => {
    const { store, files } = fakeStore();
    await refreshProfile(store);
    expect(files.has(PROFILE_PATH)).toBe(false);
  });
  it("realistický profil zo štyroch plných tém sa zmestí pod strop a nesie obsah všetkých tém", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `Tvrdenie ${i} o zvyku, ktorý sa opakuje v rôznych situáciách. [isté] „krátky citát ${i}“ (chat, 2026-02-01)`);
    const files: Record<string, string> = {};
    for (const n of ["silne-stranky", "rozhodovanie", "nalady", "zvyky"]) files[`${n}.md`] = topic(n, lines);
    const { store } = fakeStore(files);
    const r = await refreshProfile(store);
    const p = await prof(store);
    expect(p.length).toBeLessThanOrEqual(PROFILE_MAX_CHARS);
    expect(p.length).toBeGreaterThan(2500);
    expect(p).not.toContain("citát");
    for (const n of ["silne-stranky", "rozhodovanie", "nalady", "zvyky"]) expect(p).toContain(`## ${n}`);
    expect(r.truncated).toBe(p.includes("skrátený"));
    expect(r.chars).toBe(p.length);
  });

  it("slabá stopa s počtom výskytov sa z profilu vynechá rovnako ako bez počtu", async () => {
    const { store } = fakeStore({
      "t.md": topic("Téma", [
        "Isté tvrdenie. [isté] „c“ (zdroj, 2026-01-01)",
        "Slabé tvrdenie. [slabá stopa, 1 výskyt] „c“ (zdroj, 2026-02-02)",
      ]),
    });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("Isté tvrdenie.");
    expect(p).not.toContain("Slabé tvrdenie.");
    expect(p).not.toContain("slabá stopa");
  });

  it("značka s doplnkom sa skráti na istotu a rok, citát ani zdroj sa nezapíšu", async () => {
    const { store } = fakeStore({
      "t.md": topic("Téma", ["Tvrdenie. [pravdepodobné, 3 výskyty] „dlhý citát“ (prepis, 2026-03-03)"]),
    });
    await refreshProfile(store);
    const p = await prof(store);
    expect(p).toContain("- Tvrdenie. [pravdepodobné, 2026]");
    expect(p).not.toContain("dlhý citát");
    expect(p).not.toContain("prepis");
  });
});
