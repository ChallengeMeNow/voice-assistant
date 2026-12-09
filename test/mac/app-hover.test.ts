import { describe, expect, it } from "vitest";
import { makeHover, VSTUP_MS, VYSTUP_MS } from "../../mac/app/hover.js";

const mk = () => makeHover({ vstup: VSTUP_MS, vystup: VYSTUP_MS });

describe("makeHover", () => {
  it("konštanty podľa zadania", () => {
    expect([VSTUP_MS, VYSTUP_MS]).toEqual([200, 500]);
  });

  it("vstup a zotrvanie 200 ms → rozbalit (skôr nie)", () => {
    const h = mk();
    h.enter(0);
    expect(h.due(199)).toBeNull();
    expect(h.due(200)).toBe("rozbalit");
  });

  it("rozbalit sa nevráti dvakrát", () => {
    const h = mk();
    h.enter(0);
    expect(h.due(200)).toBe("rozbalit");
    expect(h.due(300)).toBeNull();
  });

  it("blikanie: enter0 leave50 enter80 leave120 → nikdy rozbalit", () => {
    const h = mk();
    h.enter(0);
    expect(h.due(40)).toBeNull();
    h.leave(50);
    expect(h.due(60)).toBeNull();
    h.enter(80);
    expect(h.due(110)).toBeNull();
    h.leave(120);
    for (const t of [200, 280, 400, 1000, 5000]) expect(h.due(t)).toBeNull();
  });

  it("opätovný vstup odmeriava oneskorenie odznova (nie od prvého vstupu)", () => {
    const h = mk();
    h.enter(0);
    h.leave(50);
    h.enter(80);
    expect(h.due(250)).toBeNull(); // od prvého vstupu by to už bolo 250 ≥ 200
    expect(h.due(280)).toBe("rozbalit");
  });

  it("výstup: zmrští sa až po 500 ms", () => {
    const h = mk();
    h.enter(0);
    h.due(200);
    h.leave(1000);
    expect(h.due(1499)).toBeNull();
    expect(h.due(1500)).toBe("zmrstit");
    expect(h.due(1600)).toBeNull();
  });

  it("výstup a návrat do 500 ms → nezmrští sa", () => {
    const h = mk();
    h.enter(0);
    h.due(200);
    h.leave(1000);
    h.enter(1300);
    for (const t of [1500, 1900, 3000]) expect(h.due(t)).toBeNull();
    h.leave(3000);
    expect(h.due(3500)).toBe("zmrstit");
  });

  it("po zmrštení sa dá znova rozbaliť", () => {
    const h = mk();
    h.enter(0);
    h.due(200);
    h.leave(300);
    expect(h.due(800)).toBe("zmrstit");
    h.enter(900);
    expect(h.due(1100)).toBe("rozbalit");
  });

  it("nextDueIn: zostávajúci čas, 0 po termíne, null keď nič nečaká", () => {
    const h = mk();
    expect(h.nextDueIn(0)).toBeNull();
    h.enter(100);
    expect(h.nextDueIn(150)).toBe(150);
    expect(h.nextDueIn(400)).toBe(0);
    h.due(300);
    expect(h.nextDueIn(310)).toBeNull();
    h.leave(1000);
    expect(h.nextDueIn(1100)).toBe(400);
  });
});

describe("restart (násilné zbalenie mimo hoveru)", () => {
  it("po rozbalení restart() hovorí, že je zbalené: zmrstit sa už nevráti, nový vstup sa počíta odznova", () => {
    const h = mk();
    h.enter(0);
    expect(h.due(VSTUP_MS)).toBe("rozbalit");
    h.restart(1000); // kurzor je stále vnútri
    expect(h.due(1000 + 10_000)).toBe("rozbalit"); // zbalené + vnútri → rozbalí sa znova
  });

  it("restart() odmeriavanie vstupu začne od `now`, nie od pôvodného vstupu", () => {
    const h = mk();
    h.enter(0);
    h.due(VSTUP_MS);
    h.restart(1000);
    expect(h.due(1000 + VSTUP_MS - 1)).toBeNull();
    expect(h.nextDueIn(1000 + 50)).toBe(VSTUP_MS - 50);
    expect(h.due(1000 + VSTUP_MS)).toBe("rozbalit");
  });

  it("restart() pri kurzore mimo nič neplánuje a nič nevracia", () => {
    const h = mk();
    h.enter(0);
    h.due(VSTUP_MS);
    h.leave(100);
    h.restart(150);
    expect(h.nextDueIn(200)).toBeNull();
    expect(h.due(10_000)).toBeNull();
  });
});
