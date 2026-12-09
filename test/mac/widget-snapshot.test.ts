import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeSnapshots, type WidgetDeps } from "../../mac/widget/snapshot.js";
import type { KbStore } from "../../lib/kb/store/drive.js";

const T0 = Date.parse("2026-12-08T15:00:00.000Z");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(over: Partial<WidgetDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "widget-snap-"));
  mkdirSync(join(root, "a", ".git"), { recursive: true });
  const counts = { git: 0, list: 0 };
  const clock = { t: T0 };
  const store: KbStore = {
    list: async () => {
      counts.list++;
      return ["dane.md"];
    },
    get: async () => null,
    put: async () => {},
  };
  const deps: WidgetDeps = {
    localDir: mkdtempSync(join(tmpdir(), "widget-snap-stav-")),
    store,
    reposRoot: root,
    now: () => clock.t,
    run: async (_c, args) => {
      counts.git++;
      return args.includes("log") ? "2026-12-08T10:00:00+01:00" : "";
    },
    ...over,
  };
  return { snaps: makeSnapshots(deps), counts, clock, deps };
}

describe("makeSnapshots", () => {
  it("podrobne:false nespustí ani jeden git príkaz a nezavolá store.list()", async () => {
    const { snaps, counts } = setup();
    snaps.take({ hovori: false, podrobne: false });
    await sleep(50);
    snaps.take({ hovori: false, podrobne: false });
    await sleep(50);
    expect(counts.git).toBe(0);
    expect(counts.list).toBe(0);
  });

  it("zložená odpoveď nemá polia z nezmeraných vecí — ani nulu, ani prázdne pole", () => {
    const { snaps, deps } = setup();
    const s = snaps.take({ hovori: false, podrobne: false }) as unknown as Record<string, unknown>;
    for (const k of ["topics", "topicsError", "topicsAt", "repos", "reposError", "reposAt"]) {
      expect(k in s, k).toBe(false);
    }
    // Lokálne veci tam ostávajú.
    expect(s.state).toBe("pokoj");
    expect(s.localDir).toBe(deps.localDir);
    expect(s.takenAt).toBe(new Date(T0).toISOString());
  });

  it("podrobne:true spustí oboje, druhé volanie do 30 s už nie", async () => {
    const { snaps, counts, clock } = setup();
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    expect(counts.list).toBe(1);
    expect(counts.git).toBeGreaterThan(0);
    const git = counts.git;
    clock.t = T0 + 20_000; // repozitáre majú cache 30 s; témy 15 s, tie sa smú obnoviť
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    expect(counts.git).toBe(git);
    clock.t = T0 + 31_000;
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    expect(counts.git).toBeGreaterThan(git);
  });

  it("prechod false → true meranie spustí a ďalšie čítanie už nesie hodnoty", async () => {
    const { snaps, counts } = setup();
    snaps.take({ hovori: false, podrobne: false });
    await sleep(20);
    expect(counts.git + counts.list).toBe(0);
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    expect(counts.list).toBe(1);
    expect(counts.git).toBeGreaterThan(0);
    const s = snaps.take({ hovori: false, podrobne: true });
    expect(s.topics).toEqual(["dane.md"]);
    expect(Array.isArray(s.repos)).toBe(true);
    expect(s.topicsAt).toMatch(/^\d{4}-/);
    expect(s.reposAt).toMatch(/^\d{4}-/);
  });

  it("po zbalení sa nová požiadavka na meranie nespúšťa, ani keď cache vypršala", async () => {
    const { snaps, counts, clock } = setup();
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    const { git, list } = counts;
    clock.t = T0 + 120_000;
    snaps.take({ hovori: false, podrobne: false });
    await sleep(50);
    expect(counts.git).toBe(git);
    expect(counts.list).toBe(list);
  });

  it("kým meranie beží, ďalšie take() nezačne druhé", async () => {
    let logs = 0;
    let lists = 0;
    const { snaps } = setup({
      store: { list: () => (lists++, new Promise<string[]>(() => {})), get: async () => null, put: async () => {} },
      run: async (_c, args) => {
        if (args.includes("log")) logs++;
        await sleep(100);
        return "";
      },
    });
    for (let i = 0; i < 4; i++) snaps.take({ hovori: false, podrobne: true });
    await sleep(200);
    expect(logs).toBe(1);
    expect(lists).toBe(1);
  });

  it("keď git zlyhá vo všetkých repozitároch, repos je [] a reposError nesie dôvod; prázdna báza je []", async () => {
    const { snaps } = setup({
      store: { list: async () => [], get: async () => null, put: async () => {} },
      run: async () => {
        throw new Error("git zlyhal");
      },
    });
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    const s = snaps.take({ hovori: false, podrobne: true });
    expect(s.topics).toEqual([]);
    expect(s.topicsError).toBeUndefined();
    expect(s.repos).toEqual([]);
    expect(s.reposError).toMatch(/git zlyhal v 1/);
  });

  it("v rámci TTL sa zmeraná hodnota vráti z cache", async () => {
    const { snaps, counts, clock } = setup();
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    clock.t = T0 + 10_000; // < 15 s (témy) aj < 30 s (repozitáre)
    const s = snaps.take({ hovori: false, podrobne: true });
    expect(s.topics).toEqual(["dane.md"]);
    expect(Array.isArray(s.repos)).toBe(true);
    expect(s.topicsAt).toBe(new Date(T0).toISOString());
    expect(s.reposAt).toBe(new Date(T0).toISOString());
    expect(counts.list).toBe(1);
  });

  it("medzi TTL a stropom sa mierne stará hodnota vráti aj s jej časom a meranie beží na pozadí", async () => {
    const { snaps, counts, clock } = setup();
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    const git = counts.git;
    clock.t = T0 + 60_000; // nad TTL (15 s, 30 s), pod stropom 5 min
    const s = snaps.take({ hovori: false, podrobne: true });
    expect(s.topics).toEqual(["dane.md"]);
    expect(Array.isArray(s.repos)).toBe(true);
    expect(s.topicsAt).toBe(new Date(T0).toISOString()); // poctivo: čas starého merania
    expect(s.reposAt).toBe(new Date(T0).toISOString());
    expect(s.topicsError).toBeUndefined();
    expect(s.reposError).toBeUndefined();
    await sleep(50);
    expect(counts.list).toBe(2);
    expect(counts.git).toBeGreaterThan(git);
    expect(snaps.take({ hovori: false, podrobne: true }).reposAt).toBe(new Date(T0 + 60_000).toISOString());
  });

  it("nad stropom sa stará hodnota nepodá: pole chýba, ide dôvod a meranie sa spustí nanovo", async () => {
    const { snaps, counts, clock } = setup();
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    const git = counts.git;
    clock.t = T0 + 3 * 3600_000; // po hodinách zbalenia, ďaleko nad stropom
    const s = snaps.take({ hovori: false, podrobne: true });
    expect(s.topics).toBeUndefined();
    expect(s.repos).toBeUndefined();
    expect(s.topicsAt).toBeUndefined();
    expect(s.reposAt).toBeUndefined();
    expect(s.topicsError).toMatch(/neodpovedal/);
    expect(s.reposError).toMatch(/beží/);
    await sleep(50);
    expect(counts.list).toBe(2);
    expect(counts.git).toBeGreaterThan(git);
    const fresh = snaps.take({ hovori: false, podrobne: true });
    expect(fresh.topics).toEqual(["dane.md"]);
    expect(fresh.reposAt).toBe(new Date(T0 + 3 * 3600_000).toISOString());
  });

  it("kým meranie beží, chýba hodnota a ide dôvod", () => {
    const { snaps } = setup({ run: () => new Promise<string>(() => {}) });
    const s = snaps.take({ hovori: false, podrobne: true });
    expect(s.repos).toBeUndefined();
    expect(s.reposError).toMatch(/beží/);
    expect(s.topicsError).toMatch(/neodpovedal/);
  });

  it("storeError sa uprednostní pred všeobecnou hláškou, keď store je null", async () => {
    const { snaps } = setup({ store: null, storeError: "Hľadal som .env v /a a /b." });
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    const s = snaps.take({ hovori: false, podrobne: true });
    expect(s.topics).toBeUndefined();
    expect(s.topicsError).toBe("Hľadal som .env v /a a /b.");
  });

  it("bez storeError ostane hláška o KB_SUBJECT", async () => {
    const { snaps } = setup({ store: null });
    snaps.take({ hovori: false, podrobne: true });
    await sleep(50);
    expect(snaps.take({ hovori: false, podrobne: true }).topicsError).toMatch(/KB_SUBJECT/);
  });

  it("hovori má prednosť pred pracuje a pokoj", () => {
    const { snaps } = setup();
    expect(snaps.take({ hovori: true, podrobne: false }).state).toBe("hovori");
  });
});

// M8: neodchytené odmietnutie v hlavnom procese Electronu je pád s dialógom na ploche.
describe("background — odmietnuté meranie sa neodchytené nešíri", () => {
  it("rejection z load() nevyvolá unhandledRejection a ukáže sa ako chyba merania", async () => {
    const { background } = await import("../../mac/widget/snapshot.js");
    const nezachytene: unknown[] = [];
    const h = (e: unknown) => nezachytene.push(e);
    process.on("unhandledRejection", h);
    try {
      let t = 0;
      const b = background<{ error?: string }>(() => Promise.reject(new Error("tajne GOOGLE SA KEY")), () => t, 1000);
      b.read(); // spustí meranie
      await sleep(30); // nech sa odmietnutie prejaví
      await sleep(30);
      expect(nezachytene).toEqual([]);
      t = 10;
      const r = b.read();
      expect(r.value?.error).toMatch(/Meranie zlyhalo/);
      expect(r.value?.error).not.toContain("tajne"); // text výnimky nejde na obrazovku
    } finally {
      process.off("unhandledRejection", h);
    }
  });
  it("load(), ktoré hodí synchrónne, nezhodí read()", async () => {
    const { background } = await import("../../mac/widget/snapshot.js");
    const b = background<{ error?: string }>(() => { throw new Error("hneď"); }, () => 0, 1000);
    expect(() => b.read()).not.toThrow();
    await sleep(30);
    expect(b.read().value?.error).toMatch(/Meranie zlyhalo/);
  });
});
