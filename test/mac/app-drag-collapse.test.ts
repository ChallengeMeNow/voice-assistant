// Ťahanie rozbaleného okna: panel sa zbalí, ťahá sa len guľa. Všetko bez Electronu — okno je
// atrapa, ktorá si pamätá rozmery. Čo sa tu overiť NEDÁ (vitest nespúšťa Electron): či `will-move`
// na macOS naozaj vystrelí pri ťahaní cez -webkit-app-region a či ťahanie prežije zmenu veľkosti.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDragCollapse, handleWindowMoved, wireDragCollapse } from "../../mac/app/drag-collapse.js";
import { createPlacement } from "../../mac/app/placement.js";
import { createHoverDriver } from "../../mac/app/hover-driver.js";
import { makeHover } from "../../mac/app/hover.js";

afterEach(() => vi.useRealTimers());

describe("createDragCollapse (samotný riadič)", () => {
  function mk() {
    vi.useFakeTimers();
    const log: string[] = [];
    const d = createDragCollapse({
      quietMs: 250,
      onStart: () => log.push("start"),
      collapse: () => log.push("collapse"),
      onEnd: () => log.push("end"),
    });
    return { d, log };
  }

  it("začiatok ťahania: najprv onStart, potom collapse (hover sa pozastaví skôr, než sa mení veľkosť)", () => {
    const { d, log } = mk();
    d.start();
    expect(log).toEqual(["start", "collapse"]);
    expect(d.isDragging()).toBe(true);
  });

  it("opakované start() počas ťahania nezbalí znova", () => {
    const { d, log } = mk();
    d.start();
    d.start();
    expect(log).toEqual(["start", "collapse"]);
  });

  it("koniec ťahania až po 250 ms bez pohybu; každý moved() odmeriavanie začne odznova", () => {
    const { d, log } = mk();
    d.start();
    vi.advanceTimersByTime(200);
    d.moved();
    vi.advanceTimersByTime(200);
    d.moved();
    vi.advanceTimersByTime(249);
    expect(log).toEqual(["start", "collapse"]);
    vi.advanceTimersByTime(1);
    expect(log).toEqual(["start", "collapse", "end"]);
    expect(d.isDragging()).toBe(false);
  });

  it("moved() bez ťahania nespustí nič (ani koniec)", () => {
    const { d, log } = mk();
    d.moved();
    vi.advanceTimersByTime(1000);
    expect(log).toEqual([]);
  });

  it("výnimka z collapse nenechá ťahanie visieť: koniec ťahania aj tak príde", () => {
    vi.useFakeTimers();
    const log: string[] = [];
    const chyby: unknown[] = [];
    const d = createDragCollapse({
      quietMs: 250,
      onStart: () => log.push("start"),
      collapse: () => { throw new Error("setBounds zlyhalo"); },
      onEnd: () => log.push("end"),
      onError: (e) => chyby.push(e),
    });
    expect(() => d.start()).not.toThrow();
    expect(chyby).toHaveLength(1);
    vi.advanceTimersByTime(250);
    expect(log).toEqual(["start", "end"]);
  });

  it("cancel() zruší čakajúci koniec ťahania a onEnd nezavolá", () => {
    const { d, log } = mk();
    d.start();
    d.cancel();
    vi.advanceTimersByTime(1000);
    expect(log).toEqual(["start", "collapse"]);
    expect(d.isDragging()).toBe(false);
  });
});

// Celé zapojenie tak, ako ho robí main.ts: expander+saver (placement), hover automat + driver, riadič ťahania.
function wired() {
  vi.useFakeTimers();
  let clock = 0;
  // Guľa je dole pri spodnej hrane plochy → panel sa rozvinie nahor (okno siaha až k hornému okraju).
  const WA = { x: 0, y: 38, width: 1440, height: 837 };
  let bounds = { x: 600, y: 700, width: 170, height: 170 };
  const sizes: number[] = []; // šírky po každom setBounds
  const writes: { x: number; y: number; widthAtWrite: number }[] = [];
  const akcie: string[] = [];
  const win = {
    getBounds: () => bounds,
    setBounds: (b: typeof bounds) => { bounds = b; sizes.push(b.width); },
    getPosition: () => [bounds.x, bounds.y],
  };
  const placement = createPlacement({
    win,
    workAreaFor: () => WA,
    isAlive: () => true,
    write: (p) => writes.push({ ...p, widthAtWrite: bounds.width }),
    delay: 500,
  });
  const hover = makeHover({ vstup: 200, vystup: 500 });
  const driver = createHoverDriver({
    hover,
    now: () => clock,
    onAkcia: (a) => {
      akcie.push(a);
      if (a === "rozbalit") placement.expander.expand();
      else placement.expander.collapse();
    },
  });
  const drag = wireDragCollapse({ driver, placement, isAlive: () => true });
  const tick = (ms: number) => { clock += ms; vi.advanceTimersByTime(ms); };
  // tak, ako to robí main.ts
  const onHover = (inside: boolean) => { placement.expander.pointer(inside); driver.onHover(inside); };
  const onMoved = () => handleWindowMoved(placement, drag);
  // systém posunie okno o (dx,dy) a vystrelí `moved`
  const sysMove = (dx: number, dy: number) => { bounds = { ...bounds, x: bounds.x + dx, y: bounds.y + dy }; onMoved(); };
  return { placement, driver, drag, tick, onHover, onMoved, sysMove, get: () => bounds, sizes, writes, akcie };
}

describe("ťahanie rozbaleného okna — zapojenie ako v main.ts", () => {
  it("will-move pri rozbalenom okne: okno sa zmrští na 170×170 presne na guli (nahor rozvinutý panel → guľa dole)", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200); // rozbalí sa
    expect(s.get().height).toBe(720);
    expect(s.get().y).toBeLessThan(700); // panel vyrástol nahor
    s.drag.start(); // will-move
    expect(s.get()).toEqual({ x: 600, y: 700, width: 170, height: 170 }); // guľa stojí, kde stála
    expect(s.placement.expander.isExpanded()).toBe(false);
  });

  it("po zbalení sa počas ťahania okno hýbe samo (170×170) a hover ho nerozbalí, ani keď kurzor ostane nad guľou", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    s.drag.start();
    for (let i = 0; i < 20; i++) { s.sysMove(0, -30); s.tick(50); } // 1 s ťahania nahor, kurzor stále „vnútri"
    expect(s.sizes).toEqual([520, 170]); // po zbalení už žiadne setBounds
    expect(s.get()).toEqual({ x: 600, y: 100, width: 170, height: 170 });
    expect(s.akcie).toEqual(["rozbalit"]); // žiadne ďalšie rozbalenie počas ťahania
  });

  it("po pustení (250 ms ticha) a kurzore stále nad guľou sa panel rozbalí znova — až 200 ms po konci ťahania, nie skôr", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    s.drag.start();
    s.sysMove(0, -300);
    s.tick(249);
    expect(s.sizes).toEqual([520, 170]);
    s.tick(1); // koniec ťahania
    s.tick(199);
    expect(s.sizes).toEqual([520, 170]);
    s.tick(1);
    expect(s.sizes).toEqual([520, 170, 520]);
    expect(s.placement.expander.isExpanded()).toBe(true);
  });

  it("po pustení s kurzorom mimo gule sa nerozbalí nič a hover nie je mŕtvy: nabehnutie neskôr rozbalí", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    s.drag.start();
    s.sysMove(0, -300);
    s.onHover(false); // guľa sa vzdialila od kurzora
    s.tick(2000);
    expect(s.sizes).toEqual([520, 170]);
    s.onHover(true);
    s.tick(200);
    expect(s.sizes).toEqual([520, 170, 520]);
  });

  it("ťahanie, po ktorom kurzor odíde od gule: každý zápis polohy nastal pri 170 px okne a posledný je poloha gule", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    s.drag.start();
    for (let i = 0; i < 10; i++) { s.sysMove(10, -20); s.tick(30); }
    s.onHover(false);
    s.tick(5000);
    expect(s.writes.length).toBeGreaterThan(0);
    expect(s.writes.every((w) => w.widthAtWrite === 170)).toBe(true);
    expect(s.writes.at(-1)).toEqual({ x: 700, y: 500, widthAtWrite: 170 });
  });

  it("ťahanie → pustenie S kurzorom stále nad guľou: poloha gule sa zapíše hneď pri konci ťahania, nie až po ďalšom zbalení", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    s.drag.start();
    for (let i = 0; i < 6; i++) { s.sysMove(10, -20); s.tick(30); }
    s.tick(250 - 30 + 1); // koniec ťahania; rozbalenie (+200) a časovač saveru (+500 od posledného moved) ešte neprišli
    expect(s.sizes).toEqual([520, 170]);
    expect(s.writes.at(-1)).toEqual({ x: 660, y: 580, widthAtWrite: 170 });
    const n = s.writes.length;
    s.tick(3000); // panel sa rozbalí pod kurzorom, oneskorené zápisy sa zahodia
    expect(s.placement.expander.isExpanded()).toBe(true);
    expect(s.writes).toHaveLength(n);
    expect(s.writes.every((w) => w.widthAtWrite === 170)).toBe(true);
  });

  it("onEnd zlyhá (výnimka z onDragEnd): dôvod „drag“ sa aj tak uvoľní a hover žije", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    const orig = s.placement.onDragEnd;
    s.placement.onDragEnd = () => { throw new Error("zápis zlyhal"); };
    s.drag.start();
    s.tick(250);
    s.placement.onDragEnd = orig;
    s.tick(1000);
    expect(s.sizes).toEqual([520, 170, 520]); // po výnimke sa panel rozbalil znova
  });

  it("koniec ťahania sám požiada o zápis polohy (aj bez ďalšieho moved)", () => {
    const s = wired();
    s.drag.start(); // ťahanie zloženej gule
    s.tick(10);
    const pred = s.writes.length;
    s.tick(250); // koniec ťahania
    s.tick(600);
    expect(s.writes.length).toBeGreaterThan(pred);
    expect(s.writes.at(-1)).toMatchObject({ x: 600, y: 700 });
  });

  it("ťahanie ZLOŽENEJ gule (will-move bez rozbalenia) zruší čakajúce rozbalenie — okno sa pod rukou nerozrastie", () => {
    const s = wired();
    s.onHover(true);
    s.tick(150); // rozbalenie ešte čaká (200 ms)
    s.drag.start();
    s.tick(100); // vstupné oneskorenie by už uplynulo
    expect(s.sizes).toEqual([]);
  });

  it("záloha: nevysvetlený posun rozbaleného okna (moved bez will-move) spustí zbalenie", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    s.sysMove(0, -40); // `will-move` nepríde, príde len `moved`
    expect(s.placement.expander.isExpanded()).toBe(false);
    expect(s.get().width).toBe(170);
    expect(s.get()).toEqual({ x: 600, y: 660, width: 170, height: 170 }); // guľa sa posunula o rovnaké 40 px
  });

  it("moved po našom vlastnom setBounds (rozbalenie) ťahanie NEspustí", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    s.onMoved(); // Electron na macOS hlási `move` aj po programovom setBounds
    expect(s.placement.expander.isExpanded()).toBe(true);
    expect(s.drag.isDragging()).toBe(false);
  });

  it("pauza z iného dôvodu (menu) ostane v platnosti aj po konci ťahania", () => {
    const s = wired();
    s.onHover(true);
    s.tick(200);
    s.driver.pause("menu");
    s.drag.start();
    s.tick(250); // koniec ťahania → resume("drag"), ale „menu" drží
    s.tick(1000);
    expect(s.sizes).toEqual([520, 170]);
    s.driver.resume("menu");
    s.tick(200);
    expect(s.sizes).toEqual([520, 170, 520]);
  });
});

describe("handleWindowMoved (handler `moved`, ktorý volá main.ts)", () => {
  function mk(onMoved: boolean) {
    const log: string[] = [];
    const placement = { onMoved: () => { log.push("onMoved"); return onMoved; } };
    const drag = { start: () => log.push("start"), moved: () => log.push("moved") };
    handleWindowMoved(placement, drag);
    return log;
  }
  it("nevysvetlený posun: onMoved → start → moved", () => {
    expect(mk(true)).toEqual(["onMoved", "start", "moved"]);
  });
  it("vysvetlený posun: onMoved → moved, bez start", () => {
    expect(mk(false)).toEqual(["onMoved", "moved"]);
  });
});

describe("main.ts zapája ťahanie", () => {
  const src = readFileSync(new URL("../../mac/app/main.ts", import.meta.url), "utf8");
  it("riadič vzniká cez wireDragCollapse s driverom a placementom; will-move aj moved idú doň, na zatvorení okna sa zruší", () => {
    expect(src).toMatch(/const drag = wireDragCollapse\(\{[\s\S]{0,120}driver,\s*placement,/);
    expect(src).toMatch(/win\.on\("will-move",\s*\(\)\s*=>\s*drag\.start\(\)\)/);
    expect(src).toMatch(/win\.on\("moved",\s*\(\)\s*=>\s*handleWindowMoved\(placement,\s*drag\)\)/);
    expect(src).toMatch(/drag\.cancel\(\)/);
  });
});
