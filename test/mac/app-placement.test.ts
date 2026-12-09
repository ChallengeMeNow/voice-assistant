// ZAPOJENIE expander + saver tak, ako ho používa main.ts (createPlacement). Test NEvolá `moved`
// po zmrštení — appka to nerobí; zápis po zmrštení musí vzniknúť sám.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlacement } from "../../mac/app/placement.js";

const WA = { x: 0, y: 0, width: 1440, height: 875 };

function setup(over: { alive?: () => boolean } = {}) {
  let bounds = { x: 100, y: 100, width: 170, height: 170 };
  const writes: { x: number; y: number }[] = [];
  const win = {
    getBounds: () => bounds,
    setBounds: (b: typeof bounds) => { bounds = b; },
    getPosition: () => [bounds.x, bounds.y],
    invalidateShadow: () => {},
  };
  const p = createPlacement({
    win,
    workAreaFor: () => WA,
    isAlive: over.alive ?? (() => true),
    write: (pos) => writes.push(pos),
    delay: 500,
  });
  // Používateľ ťahá okno: systém posunie okno a vystrelí `moved`.
  const drag = (dx: number, dy: number) => {
    bounds = { ...bounds, x: bounds.x + dx, y: bounds.y + dy };
    p.onMoved();
  };
  return { p, writes, drag, get: () => bounds };
}

describe("createPlacement (zapojenie expander + saver)", () => {
  afterEach(() => vi.useRealTimers());

  it("rozbalenie → ťahanie → zmrštenie zapíše novú polohu BEZ ďalšieho moved()", () => {
    vi.useFakeTimers();
    const s = setup();
    s.p.expander.expand();
    s.drag(40, 25);
    vi.advanceTimersByTime(1000);
    expect(s.writes).toEqual([]); // rozbalené: nič sa nezapíše
    s.p.expander.collapse(); // okno sa vráti na kotvu; žiadny moved() odtiaľ nepríde
    vi.advanceTimersByTime(1000);
    expect(s.writes).toEqual([{ x: 140, y: 125 }]);
  });

  it("rozbalenie bez ťahania zapíše pôvodnú polohu gule (nie polohu panelu)", () => {
    vi.useFakeTimers();
    const s = setup();
    s.p.expander.expand();
    s.p.onMoved(); // moved po zmene veľkosti
    s.p.expander.collapse();
    vi.advanceTimersByTime(1000);
    expect(s.writes).toEqual([{ x: 100, y: 100 }]);
  });

  it("zatvorenie okna počas rozbalenia: flush hneď zapíše polohu kotvy", () => {
    vi.useFakeTimers();
    const s = setup();
    s.p.expander.expand();
    s.drag(-30, 10);
    s.p.onClose();
    expect(s.writes).toEqual([{ x: 70, y: 110 }]); // bez čakania na časovač
    vi.advanceTimersByTime(1000);
    expect(s.writes).toHaveLength(1);
  });

  it("zatvorenie zloženého okna s čakajúcim zápisom ho zapíše hneď", () => {
    vi.useFakeTimers();
    const s = setup();
    s.drag(5, 5);
    s.p.onClose();
    expect(s.writes).toEqual([{ x: 105, y: 105 }]);
  });

  it("zatvorenie bez akejkoľvek zmeny nezapíše nič", () => {
    vi.useFakeTimers();
    const s = setup();
    s.p.onClose();
    expect(s.writes).toEqual([]);
  });

  it("flush po zničení okna nezapíše a nehodí", () => {
    vi.useFakeTimers();
    let alive = true;
    const s = setup({ alive: () => alive });
    s.drag(5, 5);
    alive = false;
    expect(() => s.p.onClose()).not.toThrow();
    expect(s.writes).toEqual([]);
  });
});

describe("main.ts zapája placement", () => {
  const src = readFileSync(new URL("../../mac/app/main.ts", import.meta.url), "utf8");
  it("`close` okna ide do placement (close, nie closed — okno musí ešte žiť) a `moved` cez placement.onMoved", () => {
    expect(src).toContain('win.on("moved", () => handleWindowMoved(placement, drag))');
    expect(src).toContain('win.on("close", placement.onClose)');
  });
  it("expander a saver sa v main.ts nevytvárajú mimo placement", () => {
    expect(src).not.toMatch(/createExpander\(|createPositionSaver\(/);
  });
});

describe("createPlacement — kvadrant pre renderer", () => {
  it("onExpand dostane kvadrant a posun gule z expandedBounds (guľa dole vpravo → br)", () => {
    let bounds = { x: 1270, y: 705, width: 170, height: 170 };
    const hlasene: unknown[] = [];
    const p = createPlacement({
      win: { getBounds: () => bounds, setBounds: (b) => { bounds = b; }, getPosition: () => [bounds.x, bounds.y] },
      workAreaFor: () => ({ x: 0, y: 38, width: 1440, height: 837 }),
      isAlive: () => true,
      write: () => {},
      delay: 500,
      onExpand: (quadrant, ball) => hlasene.push({ quadrant, ball }),
    });
    p.expander.expand();
    expect(hlasene).toEqual([{ quadrant: "br", ball: { x: 350, y: 550 } }]);
    expect({ x: bounds.x + 350, y: bounds.y + 550 }).toEqual({ x: 1270, y: 705 });
  });
});


describe("createPlacement.onMoved / onDragEnd", () => {
  function mk() {
    vi.useFakeTimers();
    let bounds = { x: 100, y: 100, width: 170, height: 170 };
    const writes: { x: number; y: number }[] = [];
    const p = createPlacement({
      win: { getBounds: () => bounds, setBounds: (b) => { bounds = b; }, getPosition: () => [bounds.x, bounds.y] },
      workAreaFor: () => WA,
      isAlive: () => true,
      write: (pos) => writes.push(pos),
      delay: 500,
    });
    return { p, writes, move: (dx: number, dy: number) => { bounds = { ...bounds, x: bounds.x + dx, y: bounds.y + dy }; } };
  }

  it("onMoved vráti true len pri nevysvetlenom posune ROZBALENÉHO okna", () => {
    const s = mk();
    s.move(5, 0);
    expect(s.p.onMoved()).toBe(false); // zložené okno
    s.p.expander.expand();
    expect(s.p.onMoved()).toBe(false); // move po našom setBounds
    s.move(0, -20);
    expect(s.p.onMoved()).toBe(true);
  });

  it("onDragEnd zapíše aktuálnu polohu HNEĎ (bez čakania na saver) a čakajúci zápis nezdvojí", () => {
    const s = mk();
    s.move(30, 40);
    s.p.onMoved(); // naplánuje zápis na +500 ms
    s.p.onDragEnd();
    expect(s.writes).toEqual([{ x: 130, y: 140 }]);
    vi.advanceTimersByTime(1000);
    expect(s.writes).toEqual([{ x: 130, y: 140 }]);
  });

  it("onDragEnd počas rozbaleného okna nezapíše nič (poloha panelu nie je poloha gule)", () => {
    const s = mk();
    s.p.expander.expand();
    s.p.onDragEnd();
    vi.advanceTimersByTime(1000);
    expect(s.writes).toEqual([]);
  });
});
