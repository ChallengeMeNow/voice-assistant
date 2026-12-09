import { describe, expect, it } from "vitest";
import { expandedBounds, ROZBALENE, type Quadrant } from "../../mac/app/bounds.js";

const WA = { x: 0, y: 38, width: 1440, height: 837 };
const ball = (x: number, y: number) => ({ x, y, width: 170, height: 170 });
type R = { x: number; y: number; width: number; height: number };
const inside = (b: R, a: R) =>
  b.x >= a.x && b.y >= a.y && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height;

/** Obrazovková poloha gule po rozbalení: ľavý horný roh okna + posun gule v okne, ktorý hlási expandedBounds. */
const ballOnScreenAfter = (e: ReturnType<typeof expandedBounds>) => ({ x: e.bounds.x + e.ball.x, y: e.bounds.y + e.ball.y });

describe("expandedBounds", () => {
  it("rozmery zo zadania", () => {
    expect(ROZBALENE).toEqual({ width: 520, height: 720 });
  });

  // Jadro požiadavky (používateľ): guľa ostane stáť na mieste a panel vyrastie tam, kde je miesto.
  // Testuje sa OBRAZOVKOVÁ poloha gule pred a po rozbalení, nie len rozmery okna.
  const cases: { name: string; at: [number, number]; q: Quadrant; wa: R }[] = [
    { name: "voľne vľavo hore → panel rastie doprava a nadol", at: [400, 100], q: "tl", wa: WA },
    { name: "pri pravom okraji → panel rastie doľava", at: [1270, 100], q: "tr", wa: WA },
    { name: "pri dolnom okraji → panel rastie nahor", at: [300, 705], q: "bl", wa: WA },
    { name: "v pravom dolnom rohu → panel rastie šikmo doľava hore", at: [1270, 705], q: "br", wa: WA },
    { name: "v ľavom hornom rohu", at: [0, 38], q: "tl", wa: WA },
    { name: "druhý monitor vpravo (workArea s nenulovým počiatkom), roh vpravo dole", at: [3190, 880], q: "br", wa: { x: 1440, y: 0, width: 1920, height: 1055 } },
    { name: "druhý monitor vľavo so zápornými súradnicami, roh vľavo dole", at: [-1900, 700], q: "bl", wa: { x: -1920, y: 0, width: 1920, height: 1055 } },
  ];
  it.each(cases)("$name", ({ at, q, wa }) => {
    const a = ball(at[0], at[1]);
    const e = expandedBounds(a, wa);
    expect(e.quadrant).toBe(q);
    expect(e.bounds.width).toBe(520);
    expect(e.bounds.height).toBe(720);
    expect(inside(e.bounds, wa)).toBe(true);
    expect(ballOnScreenAfter(e)).toEqual({ x: a.x, y: a.y }); // guľa sa nepohla ani o pixel
  });

  it("kvadrant zodpovedá tomu, kde v okne guľa naozaj sedí (roh okna 520×720)", () => {
    const at: Record<Quadrant, [number, number]> = { tl: [400, 100], tr: [1270, 100], bl: [300, 705], br: [1270, 705] };
    for (const q of ["tl", "tr", "bl", "br"] as Quadrant[]) {
      const e = expandedBounds(ball(...at[q]), WA);
      expect(e.quadrant).toBe(q);
      expect(e.ball.x).toBe(q === "tl" || q === "bl" ? 0 : 520 - 170);
      expect(e.ball.y).toBe(q === "tl" || q === "tr" ? 0 : 720 - 170);
    }
  });

  it("prednosť má smer doprava a nadol (ako doteraz), keď sa zmestí", () => {
    expect(expandedBounds(ball(100, 100), WA).quadrant).toBe("tl");
  });

  // Uprostred výšky sa panel 720 nezmestí ani nahor, ani nadol (workArea 837): guľa nesmie skočiť,
  // takže panel je nižší a vyrastie tam, kde je miesta viac.
  it("hranice vertikálne: 155 ešte plný nadol; 156 nižší nadol (719); 587 nižší nahor (719); 588 plný nahor", () => {
    const f = (y: number) => expandedBounds(ball(100, y), WA);
    expect(f(155)).toMatchObject({ quadrant: "tl", bounds: { height: 720 } });
    expect(f(156)).toMatchObject({ quadrant: "tl", bounds: { y: 156, height: 719 } });
    expect(f(587)).toMatchObject({ quadrant: "bl", bounds: { height: 719 } });
    expect(f(588)).toMatchObject({ quadrant: "bl", bounds: { y: 38, height: 720 } });
  });

  it("uprostred výšky: guľa stojí a panel je nižší — viac miesta dolu → nadol, viac hore → nahor", () => {
    for (const [y, q] of [[300, "tl"], [450, "bl"]] as const) {
      const e = expandedBounds(ball(100, y), WA);
      expect(e.quadrant).toBe(q);
      expect(e.bounds.height).toBeLessThan(720);
      expect(e.bounds.height).toBeGreaterThanOrEqual(480);
      expect(inside(e.bounds, WA)).toBe(true);
      expect(ballOnScreenAfter(e)).toEqual({ x: 100, y: y });
    }
  });

  it("hranice horizontálne: kým sa zmestí doprava, ide doprava; o pixel ďalej doľava", () => {
    const right = 1440 - 520;
    expect(expandedBounds(ball(right, 100), WA).quadrant).toBe("tl");
    expect(expandedBounds(ball(right + 1, 100), WA).quadrant).toBe("tr");
  });

  it("úzka plocha (900 px): panel sa zúži, guľa stojí, šírka nejde pod 400", () => {
    const narrow = { x: 0, y: 0, width: 900, height: 900 };
    const e = expandedBounds(ball(500, 100), narrow); // doprava 400, doľava 670 → plný doľava
    expect(e.quadrant).toBe("tr");
    expect(e.bounds.width).toBe(520);
    const e2 = expandedBounds(ball(300, 100), { x: 0, y: 0, width: 600, height: 900 }); // doprava 300, doľava 470
    expect(e2.bounds.width).toBe(470);
    expect(e2.bounds.width).toBeGreaterThanOrEqual(400);
    expect(ballOnScreenAfter(e2)).toEqual({ x: 300, y: 100 });
  });

  it("malá workArea (nezmestí sa ani jedným smerom) → zmenší sa na workArea, ako doteraz; guľa padne do najbližšieho rohu", () => {
    const small = { x: 0, y: 25, width: 400, height: 600 };
    const e = expandedBounds(ball(200, 300), small);
    expect(e.bounds).toEqual({ x: 0, y: 25, width: 400, height: 600 });
    expect(inside(e.bounds, small)).toBe(true);
    expect(e.quadrant).toBe("br");
    expect(e.ball).toEqual({ x: 400 - 170, y: 600 - 170 });
  });

  it("malá workArea: guľa blízko ľavého horného rohu → roh tl", () => {
    const small = { x: 0, y: 0, width: 400, height: 450 };
    const e = expandedBounds(ball(10, 20), small);
    expect(e.bounds).toEqual({ x: 0, y: 0, width: 400, height: 450 });
    expect(e.quadrant).toBe("tl");
    expect(e.ball).toEqual({ x: 0, y: 0 });
  });
});
