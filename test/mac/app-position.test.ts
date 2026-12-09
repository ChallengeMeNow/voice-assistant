import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  centerIn,
  clampToDisplays,
  createPositionSaver,
  persistIfCollapsed,
  readPosition,
  writePosition,
} from "../../mac/app/position.js";

const SIZE = { width: 170, height: 170 };
const MAIN = { x: 0, y: 0, width: 1440, height: 875 };
const RIGHT = { x: 1440, y: 0, width: 1920, height: 1055 };

describe("readPosition / writePosition", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "jarvis-pos-"));

  it("bez súboru vráti null", () => {
    expect(readPosition(dir())).toBeNull();
  });

  it("poškodený JSON vráti null a nespadne", () => {
    const d = dir();
    writeFileSync(join(d, "window-position.json"), "{ nie json");
    expect(readPosition(d)).toBeNull();
  });

  it("JSON bez číselných x/y vráti null", () => {
    const d = dir();
    writeFileSync(join(d, "window-position.json"), JSON.stringify({ x: "1", y: null }));
    expect(readPosition(d)).toBeNull();
    writeFileSync(join(d, "window-position.json"), JSON.stringify({ x: 1, y: Infinity }));
    expect(readPosition(d)).toBeNull();
  });

  it("zapísané sa prečíta späť, aj do ešte neexistujúceho adresára", () => {
    const d = join(dir(), "vnorene", "userData");
    writePosition(d, { x: 300, y: -40 });
    expect(readPosition(d)).toEqual({ x: 300, y: -40 });
    expect(JSON.parse(readFileSync(join(d, "window-position.json"), "utf8"))).toEqual({ x: 300, y: -40 });
  });
});

describe("clampToDisplays", () => {
  it("celé okno vo workArea sa nezmení", () => {
    expect(clampToDisplays({ x: 500, y: 300 }, SIZE, [MAIN])).toEqual({ x: 500, y: 300 });
  });

  it("okno presne na okraji (celé vnútri) sa nezmení", () => {
    expect(clampToDisplays({ x: 1440 - 170, y: 875 - 170 }, SIZE, [MAIN])).toEqual({ x: 1270, y: 705 });
  });

  it("okno celé na druhom monitore sa nezmení", () => {
    expect(clampToDisplays({ x: 2000, y: 100 }, SIZE, [MAIN, RIGHT])).toEqual({ x: 2000, y: 100 });
  });

  it("čiastočne mimo dolného okraja sa posunie nahor, nie na stred", () => {
    // x ostáva, y sa zníži presne tak, aby okno sedelo na dolnom okraji
    expect(clampToDisplays({ x: 500, y: 800 }, SIZE, [MAIN])).toEqual({ x: 500, y: 705 });
  });

  it("čiastočne mimo pravého a horného okraja sa posunie dnu", () => {
    expect(clampToDisplays({ x: 1400, y: -50 }, SIZE, [MAIN])).toEqual({ x: 1270, y: 0 });
  });

  it("odpojený monitor: poloha mimo všetkých plôch ide do najbližšej, celé okno vnútri", () => {
    // uložené na pravom monitore, ktorý už nie je pripojený
    const p = clampToDisplays({ x: 2500, y: 400 }, SIZE, [MAIN]);
    expect(p).toEqual({ x: 1270, y: 400 });
  });

  it("odpojený monitor vľavo a hore: najbližší roh", () => {
    expect(clampToDisplays({ x: -3000, y: -900 }, SIZE, [MAIN])).toEqual({ x: 0, y: 0 });
  });

  it("z dvoch plôch vyberie tú bližšiu, nie prvú v zozname", () => {
    const far = { x: 0, y: 0, width: 800, height: 600 };
    const near = { x: 5000, y: 0, width: 800, height: 600 };
    expect(clampToDisplays({ x: 6000, y: 100 }, SIZE, [far, near])).toEqual({ x: 5630, y: 100 });
  });

  it("okno medzi dvoma monitormi sa vtiahne do toho s väčším prekrytím (tu pravý: 130 px vs 40 px)", () => {
    expect(clampToDisplays({ x: 1400, y: 100 }, SIZE, [MAIN, RIGHT])).toEqual({ x: 1440, y: 100 });
    // a naopak: viac na hlavnom -> hlavný, nezávisle od poradia v zozname
    expect(clampToDisplays({ x: 1350, y: 100 }, SIZE, [RIGHT, MAIN])).toEqual({ x: 1270, y: 100 });
  });

  it("plocha menšia než okno: okno sa pripne na jej ľavý horný roh", () => {
    expect(clampToDisplays({ x: 530, y: 480 }, SIZE, [{ x: 500, y: 400, width: 100, height: 100 }])).toEqual({
      x: 500,
      y: 400,
    });
  });

  it("bez plôch vráti polohu nezmenenú (nemáme čo porovnať)", () => {
    expect(clampToDisplays({ x: 9, y: 9 }, SIZE, [])).toEqual({ x: 9, y: 9 });
  });
});

describe("centerIn", () => {
  it("stred pracovnej plochy (aj s nenulovým počiatkom)", () => {
    expect(centerIn({ x: 0, y: 34, width: 1512, height: 888 }, SIZE)).toEqual({ x: 671, y: 393 });
    expect(centerIn({ x: 1440, y: 0, width: 1920, height: 1055 }, SIZE)).toEqual({ x: 2315, y: 443 });
  });
});

describe("writePosition odolnosť", () => {
  it("do nezapisovateľnej cesty nehodí výnimku", () => {
    const d = mkdtempSync(join(tmpdir(), "jarvis-pos-"));
    const blocker = join(d, "subor");
    writeFileSync(blocker, "x"); // súbor tam, kde má byť adresár -> mkdir aj write zlyhajú
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => writePosition(join(blocker, "userData"), { x: 1, y: 2 })).not.toThrow();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("createPositionSaver", () => {
  afterEach(() => vi.useRealTimers());
  const P = (x: number) => () => ({ x, y: 0 });

  it("viac pohybov za sebou zapíše raz, až po delay, poslednú polohu", () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const s = createPositionSaver({ isAlive: () => true, isExpanded: () => false, write, delay: 500 });
    s.notify(P(1));
    vi.advanceTimersByTime(300);
    s.notify(P(2));
    vi.advanceTimersByTime(300);
    expect(write).not.toHaveBeenCalled(); // 600 ms od prvého, ale iba 300 od druhého
    vi.advanceTimersByTime(200);
    expect(write).toHaveBeenCalledExactlyOnceWith({ x: 2, y: 0 });
  });

  it("zničené okno: časovač nič nečíta ani nezapíše (getter by hádzal)", () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const getPos = vi.fn(() => {
      throw new Error("Object has been destroyed");
    });
    let alive = true;
    const s = createPositionSaver({ isAlive: () => alive, isExpanded: () => false, write, delay: 500 });
    s.notify(getPos);
    alive = false;
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(getPos).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("v rozbalenom stave nezapíše nič ani po delay", () => {
    vi.useFakeTimers();
    const write = vi.fn();
    let expanded = false;
    const s = createPositionSaver({ isAlive: () => true, isExpanded: () => expanded, write, delay: 500 });
    s.notify(P(1));
    expanded = true; // stav sa číta až pri zápise, nie pri notify
    vi.advanceTimersByTime(1000);
    expect(write).not.toHaveBeenCalled();
    s.notify(P(3));
    vi.advanceTimersByTime(1000);
    expect(write).not.toHaveBeenCalled();
  });

  it("zrušenie pred uplynutím delay nezapíše nič", () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const s = createPositionSaver({ isAlive: () => true, isExpanded: () => false, write, delay: 500 });
    s.notify(P(1));
    vi.advanceTimersByTime(400);
    s.cancel();
    vi.advanceTimersByTime(1000);
    expect(write).not.toHaveBeenCalled();
  });
});

describe("persistIfCollapsed", () => {
  it("v zloženom stave poloha ide do zápisu", () => {
    const write = vi.fn();
    persistIfCollapsed(false, { x: 10, y: 20 }, write);
    expect(write).toHaveBeenCalledExactlyOnceWith({ x: 10, y: 20 });
  });

  it("v rozbalenom stave sa NEZAPÍŠE nič (panel 520x720 by prepísal polohu gule)", () => {
    const write = vi.fn();
    persistIfCollapsed(true, { x: 10, y: 20 }, write);
    expect(write).not.toHaveBeenCalled();
  });
});

describe("createPositionSaver.flush", () => {
  afterEach(() => vi.useRealTimers());
  it("zapíše čakajúcu polohu hneď a časovač potom nezapíše druhýkrát", () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const s = createPositionSaver({ isAlive: () => true, isExpanded: () => false, write, delay: 500 });
    s.notify(() => ({ x: 7, y: 8 }));
    s.flush();
    expect(write).toHaveBeenCalledExactlyOnceWith({ x: 7, y: 8 });
    vi.advanceTimersByTime(1000);
    expect(write).toHaveBeenCalledTimes(1);
  });
  it("bez čakajúceho zápisu nerobí nič", () => {
    const write = vi.fn();
    const s = createPositionSaver({ isAlive: () => true, isExpanded: () => false, write, delay: 500 });
    s.flush();
    expect(write).not.toHaveBeenCalled();
  });
});
