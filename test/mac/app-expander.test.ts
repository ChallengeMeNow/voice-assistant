import { describe, expect, it } from "vitest";
import { createExpander } from "../../mac/app/expander.js";

const WA = { x: 0, y: 0, width: 1440, height: 875 };

function setup() {
  const log: string[] = [];
  let bounds = { x: 100, y: 100, width: 170, height: 170 };
  let ex!: ReturnType<typeof createExpander>;
  const win = {
    getBounds: () => bounds,
    setBounds: (b: typeof bounds) => {
      log.push(`setBounds ${b.width}x${b.height} expanded=${ex.isExpanded()} detail=${ex.wantsDetail()}`);
      bounds = b;
    },
    invalidateShadow: () => log.push("invalidateShadow"),
  };
  ex = createExpander({ win, workAreaFor: () => WA });
  return { ex, log, win, get: () => bounds };
}

describe("createExpander", () => {
  it("príznak je true už v okamihu setBounds pri rozbalení", () => {
    const s = setup();
    s.ex.expand();
    expect(s.log[0]).toBe("setBounds 520x720 expanded=true detail=true");
    expect(s.log[1]).toBe("invalidateShadow");
  });

  it("pri zmršťovaní je príznak ešte true počas setBounds, ale podrobne sa nemeria", () => {
    const s = setup();
    s.ex.expand();
    s.log.length = 0;
    s.ex.pointer(false); // myš odišla → rozhodnutie o zmrštení
    s.ex.collapse();
    expect(s.log[0]).toBe("setBounds 170x170 expanded=true detail=false");
    expect(s.ex.isExpanded()).toBe(false);
    expect(s.ex.wantsDetail()).toBe(false);
    expect(s.get()).toEqual({ x: 100, y: 100, width: 170, height: 170 });
  });

  it("zložený stav nechce podrobnosti", () => {
    expect(setup().ex.wantsDetail()).toBe(false);
  });

  it("opakované expand/collapse je idempotentné", () => {
    const s = setup();
    s.ex.expand();
    s.ex.expand();
    s.ex.collapse();
    s.ex.collapse();
    expect(s.log.filter((l) => l.startsWith("setBounds"))).toHaveLength(2);
  });

  it("po zmrštení zavolá onCollapsed už s expanded=false; pri nečinnom collapse nezavolá", () => {
    const calls: boolean[] = [];
    let bounds = { x: 100, y: 100, width: 170, height: 170 };
    let ex!: ReturnType<typeof createExpander>;
    ex = createExpander({
      win: { getBounds: () => bounds, setBounds: (b) => { bounds = b; } },
      workAreaFor: () => WA,
      onCollapsed: () => calls.push(ex.isExpanded()),
    });
    ex.collapse(); // nič nerozbalené
    expect(calls).toEqual([]);
    ex.expand();
    ex.collapse();
    expect(calls).toEqual([false]);
  });

  it("ťahanie rozbaleného panelu: po zmrštení guľa skončí na pôvodnej kotve posunutej o (dx, dy)", () => {
    const s = setup();
    s.ex.expand(); // kotva 100,100
    const b = s.get();
    s.win.setBounds({ ...b, x: b.x + 40, y: b.y + 25 }); // Používateľ potiahol panel
    s.ex.moved();
    s.ex.collapse();
    expect(s.get()).toEqual({ x: 140, y: 125, width: 170, height: 170 });
  });

  it("ťahanie funguje aj keď `moved` ešte neprišiel (collapse dobehne posun)", () => {
    const s = setup();
    s.ex.expand();
    const b = s.get();
    s.win.setBounds({ ...b, x: b.x - 30, y: b.y + 10 });
    s.ex.collapse();
    expect(s.get()).toEqual({ x: 70, y: 110, width: 170, height: 170 });
  });

  it("kotva pri guli na pravom okraji: panel rastie doľava, ťahanie sa počíta od skutočnej polohy panelu", () => {
    const s = setup();
    s.get().x = 1270; // guľa pri pravom okraji → panel vyrastie doľava
    s.ex = createExpander({ win: s.win, workAreaFor: () => WA });
    s.ex.expand();
    expect(s.get().x).toBe(1270 + 170 - 520);
    const b = s.get();
    s.win.setBounds({ ...b, x: b.x - 10 });
    s.ex.moved();
    s.ex.collapse();
    expect(s.get().x).toBe(1260);
  });

  // Jadro požiadavky: guľa na obrazovke stojí. Sleduje sa okno cez setBounds a polohu, ktorú
  // expander oznámi rendereru (onExpand) — obrazovková poloha = roh okna + posun gule.
  const miesta: { q: string; at: [number, number] }[] = [
    { q: "tl", at: [400, 200] },
    { q: "tr", at: [1270, 100] },
    { q: "bl", at: [300, 705] },
    { q: "br", at: [1270, 705] },
  ];
  it.each(miesta)("kvadrant $q: obrazovková poloha gule pred rozbalením = po rozbalení, panel celý vo workArea; po zmrštení späť", ({ q, at }) => {
    const WA2 = { x: 0, y: 38, width: 1440, height: 837 };
    let bounds = { x: at[0], y: at[1], width: 170, height: 170 };
    const hlasene: { quadrant: string; ball: { x: number; y: number } }[] = [];
    const ex = createExpander({
      win: { getBounds: () => bounds, setBounds: (b) => { bounds = b; } },
      workAreaFor: () => WA2,
      onExpand: (quadrant, ball) => hlasene.push({ quadrant, ball }),
    });
    ex.expand();
    expect(hlasene).toHaveLength(1);
    expect(hlasene[0].quadrant).toBe(q);
    expect({ x: bounds.x + hlasene[0].ball.x, y: bounds.y + hlasene[0].ball.y }).toEqual({ x: at[0], y: at[1] });
    expect(bounds.x >= WA2.x && bounds.y >= WA2.y && bounds.x + bounds.width <= WA2.x + WA2.width && bounds.y + bounds.height <= WA2.y + WA2.height).toBe(true);
    ex.collapse();
    expect(bounds).toEqual({ x: at[0], y: at[1], width: 170, height: 170 });
  });

  it("onExpand sa volá PRED setBounds (renderer má rozloženie skôr než zmenu veľkosti okna)", () => {
    const log: string[] = [];
    let bounds = { x: 100, y: 100, width: 170, height: 170 };
    const ex = createExpander({
      win: { getBounds: () => bounds, setBounds: (b) => { log.push(`setBounds ${b.width}`); bounds = b; } },
      workAreaFor: () => WA,
      onExpand: () => log.push("onExpand"),
    });
    ex.expand();
    expect(log).toEqual(["onExpand", "setBounds 520"]);
  });

  it("wantsDetail je false hneď po odchode myši, hoci je okno ešte veľké; po návrate znova true", () => {
    const s = setup();
    s.ex.expand();
    expect(s.ex.wantsDetail()).toBe(true);
    s.ex.pointer(false);
    expect(s.get().width).toBe(520); // ešte nezmrštené
    expect(s.ex.wantsDetail()).toBe(false);
    s.ex.pointer(true);
    expect(s.ex.wantsDetail()).toBe(true);
  });
});

describe("createExpander.moved — nevysvetlený posun", () => {
  it("rozbalené okno posunuté systémom: moved() vráti true; bez posunu false", () => {
    const s = setup();
    s.ex.expand();
    expect(s.ex.moved()).toBe(false); // move po našom setBounds — poloha sa nezmenila oproti zapamätanej
    (s.win as { getBounds: () => unknown }).getBounds = () => ({ x: 130, y: 100, width: 520, height: 720 });
    expect(s.ex.moved()).toBe(true);
    expect(s.ex.moved()).toBe(false); // už zohľadnené
  });

  it("zložené okno: moved() je vždy false (ťahanie gule nie je „nevysvetlený posun panelu“)", () => {
    const s = setup();
    (s.win as { getBounds: () => unknown }).getBounds = () => ({ x: 500, y: 100, width: 170, height: 170 });
    expect(s.ex.moved()).toBe(false);
  });

  it("moved() zavolané priamo z vnútra setBounds (synchrónny move) nepohne kotvou ani nehlási ťahanie", () => {
    let bounds = { x: 100, y: 100, width: 170, height: 170 };
    let ex!: ReturnType<typeof createExpander>;
    let hlasene: boolean | undefined;
    ex = createExpander({
      win: {
        getBounds: () => bounds,
        setBounds: (b) => { bounds = b; hlasene = ex.moved(); },
      },
      workAreaFor: () => WA,
    });
    ex.expand();
    expect(hlasene).toBe(false);
    ex.collapse();
    expect(bounds).toEqual({ x: 100, y: 100, width: 170, height: 170 }); // kotva nebola posunutá
  });
});
