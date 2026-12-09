import { afterEach, describe, expect, it, vi } from "vitest";
import { createCursorWatcher, isInside } from "../../mac/app/cursor-watch.js";
import { createHoverDriver } from "../../mac/app/hover-driver.js";
import { makeHover } from "../../mac/app/hover.js";
import { createExpander } from "../../mac/app/expander.js";

afterEach(() => vi.useRealTimers());

describe("isInside", () => {
  const r = { x: 100, y: 100, width: 170, height: 170 };
  it("hrany: ľavý/horný vnútri, pravý/dolný vonku", () => {
    expect(isInside({ x: 100, y: 100 }, r)).toBe(true);
    expect(isInside({ x: 269, y: 269 }, r)).toBe(true);
    expect(isInside({ x: 270, y: 150 }, r)).toBe(false);
    expect(isInside({ x: 150, y: 270 }, r)).toBe(false);
    expect(isInside({ x: 99, y: 150 }, r)).toBe(false);
  });
});

// Celý reťazec: kurzor → watcher → driver → expander (okno je mock so skutočnými rozmermi).
function rig() {
  vi.useFakeTimers();
  let clock = 0;
  let cur = { x: 0, y: 0 };
  let b = { x: 100, y: 100, width: 170, height: 170 };
  const win = { getBounds: () => b, setBounds: (n: typeof b) => (b = n) };
  const ex = createExpander({ win, workAreaFor: () => ({ x: 0, y: 0, width: 1440, height: 875 }) });
  const d = createHoverDriver({
    hover: makeHover({ vstup: 200, vystup: 500 }),
    now: () => clock,
    onAkcia: (a) => (a === "rozbalit" ? ex.expand() : ex.collapse()),
  });
  const w = createCursorWatcher({
    cursor: () => cur,
    bounds: () => b,
    onChange: (i) => {
      ex.pointer(i);
      d.onHover(i);
    },
  });
  // 100 ms interval ako v main.ts
  const run = (ms: number) => {
    for (let t = 0; t < ms; t += 100) {
      clock += 100;
      vi.advanceTimersByTime(100);
      w.poll();
      vi.advanceTimersByTime(0); // časovač s nulovým čakaním by zbehol hneď
    }
  };
  return { ex, run, move: (x: number, y: number) => (cur = { x, y }), size: () => b };
}

describe("kurzor → rozbalenie/zmrštenie", () => {
  it("kurzor vojde → po ~200 ms sa rozbalí (nie hneď)", () => {
    const s = rig();
    s.move(150, 150);
    s.run(100);
    expect(s.size().width).toBe(170);
    s.run(200);
    expect(s.size().width).toBe(520);
    expect(s.ex.isExpanded()).toBe(true);
  });

  it("kurzor vyjde → po ~500 ms sa zmrští (nie hneď)", () => {
    const s = rig();
    s.move(150, 150);
    s.run(400);
    s.move(900, 700); // preč, aj od celého panelu (100..620 × 100..820)
    s.run(300);
    expect(s.size().width).toBe(520);
    s.run(300);
    expect(s.size()).toEqual({ x: 100, y: 100, width: 170, height: 170 });
  });

  it("kurzor sa pohybuje vnútri rozbaleného panelu (mimo pôvodnej gule) → nezmrští sa", () => {
    const s = rig();
    s.move(150, 150);
    s.run(400);
    s.move(500, 700); // mimo 170×170, ale vnútri 520×720
    s.run(3000);
    expect(s.size().width).toBe(520);
    s.move(300, 400);
    s.run(2000);
    expect(s.size().width).toBe(520);
  });

  it("prebehnutie cez guľu (< 200 ms) nerozbalí", () => {
    const s = rig();
    s.move(150, 150);
    s.run(100);
    s.move(900, 700);
    s.run(1500);
    expect(s.size().width).toBe(170);
  });
});

describe("createCursorWatcher", () => {
  it("hlási iba zmeny", () => {
    const on = vi.fn();
    let c = { x: 0, y: 0 };
    const w = createCursorWatcher({ cursor: () => c, bounds: () => ({ x: 10, y: 10, width: 10, height: 10 }), onChange: on });
    w.poll();
    expect(on).not.toHaveBeenCalled();
    c = { x: 12, y: 12 };
    w.poll();
    w.poll();
    expect(on.mock.calls).toEqual([[true]]);
    c = { x: 0, y: 0 };
    w.poll();
    expect(on.mock.calls).toEqual([[true], [false]]);
  });
});

describe("createCursorWatcher: pozastavenie počas kontextového menu", () => {
  const mk = () => {
    let p = { x: 50, y: 50 };
    const events: boolean[] = [];
    const w = createCursorWatcher({
      cursor: () => p,
      bounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      onChange: (i) => events.push(i),
    });
    return { w, events, move: (x: number, y: number) => (p = { x, y }) };
  };
  it("kým je pozastavené, kurzor mimo okna nič nehlási", () => {
    const { w, events, move } = mk();
    w.poll();
    w.pause();
    move(500, 500); // kurzor nad menu
    w.poll();
    expect(events).toEqual([true]);
  });
  it("po obnovení sa zosynchronizuje: kurzor medzitým odišiel -> hlási výstup", () => {
    const { w, events, move } = mk();
    w.poll();
    w.pause();
    move(500, 500);
    w.resume();
    expect(events).toEqual([true, false]);
  });
  it("po obnovení kurzor ostal v okne -> nič nehlási", () => {
    const { w, events, move } = mk();
    w.poll();
    w.pause();
    move(500, 500);
    w.poll();
    move(60, 60);
    w.resume();
    expect(events).toEqual([true]);
  });
  it("po obnovení poll opäť funguje", () => {
    const { w, events, move } = mk();
    w.poll();
    w.pause();
    w.resume();
    move(500, 500);
    w.poll();
    expect(events).toEqual([true, false]);
  });
});
