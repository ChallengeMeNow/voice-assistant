import { describe, expect, it, vi } from "vitest";
import { createMenuState, menuAkcia, menuModel, registerShortcut, runMenu, SKRATKA, takeOptions } from "../../mac/app/menu-model.js";

describe("menuModel", () => {
  it("má tri položky so slovenskými popiskami v pevnom poradí", () => {
    expect(menuModel({ navrchu: false, hovori: false })).toEqual([
      { id: "navrchu", label: "Držať navrchu", checked: false },
      { id: "hovori", label: "Stav hovorí (ručne)", checked: false },
      { id: "ukoncit", label: "Ukončiť JARVIS" },
    ]);
  });

  it("checked sleduje stav každého prepínača zvlášť", () => {
    const m = menuModel({ navrchu: true, hovori: false });
    expect(m.find((p) => p.id === "navrchu")?.checked).toBe(true);
    expect(m.find((p) => p.id === "hovori")?.checked).toBe(false);
    const n = menuModel({ navrchu: false, hovori: true });
    expect(n.find((p) => p.id === "navrchu")?.checked).toBe(false);
    expect(n.find((p) => p.id === "hovori")?.checked).toBe(true);
  });

  it("Ukončiť nie je zaškrtávacia položka", () => {
    expect("checked" in menuModel({ navrchu: true, hovori: true }).find((p) => p.id === "ukoncit")!).toBe(false);
  });
});

describe("menuAkcia", () => {
  const s = { navrchu: false, hovori: false };
  it("navrchu prepne iba navrchu", () => {
    expect(menuAkcia("navrchu", s)).toEqual({ navrchu: true, hovori: false, ukoncit: false });
    expect(menuAkcia("navrchu", { navrchu: true, hovori: true })).toEqual({ navrchu: false, hovori: true, ukoncit: false });
  });
  it("hovori prepne iba hovori", () => {
    expect(menuAkcia("hovori", s)).toEqual({ navrchu: false, hovori: true, ukoncit: false });
    expect(menuAkcia("hovori", { navrchu: true, hovori: true })).toEqual({ navrchu: true, hovori: false, ukoncit: false });
  });
  it("ukoncit žiada koniec a stav nemení", () => {
    expect(menuAkcia("ukoncit", { navrchu: true, hovori: true })).toEqual({ navrchu: true, hovori: true, ukoncit: true });
  });
  it("neznáme id nič nezmení", () => {
    expect(menuAkcia("???", { navrchu: true, hovori: false })).toEqual({ navrchu: true, hovori: false, ukoncit: false });
  });
});

describe("registerShortcut", () => {
  it("úspech: zaregistruje danú skratku s danou obsluhou a nič nevypíše", () => {
    const register = vi.fn(() => true);
    const log = vi.fn();
    const onPress = vi.fn();
    expect(registerShortcut(register, SKRATKA, onPress, log)).toBe(true);
    expect(register).toHaveBeenCalledWith("Alt+Command+J", onPress);
    expect(log).not.toHaveBeenCalled();
  });
  it("zabratá skratka (false): správa po slovensky s názvom skratky, nehodí výnimku", () => {
    const log = vi.fn();
    expect(registerShortcut(() => false, SKRATKA, () => {}, log)).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain("Alt+Command+J");
    expect(log.mock.calls[0][0]).toContain("nepodarilo zaregistrovať");
  });
  it("výnimka z registrácie sa zachytí a nahlási s dôvodom", () => {
    const log = vi.fn();
    expect(
      registerShortcut(() => { throw new Error("zlý akcelerátor"); }, SKRATKA, () => {}, log),
    ).toBe(false);
    expect(log.mock.calls[0][0]).toContain("zlý akcelerátor");
  });
  it("SKRATKA je Alt+Command+J", () => {
    expect(SKRATKA).toBe("Alt+Command+J");
  });
});

describe("createMenuState", () => {
  const mk = () => {
    const calls: string[] = [];
    const st = createMenuState({
      onNavrchu: (b) => calls.push(`navrchu:${b}`),
      onChange: () => calls.push("zmena"),
      onQuit: () => calls.push("koniec"),
    });
    return { st, calls };
  };
  it("začína vypnuté", () => {
    const { st } = mk();
    expect([st.navrchu, st.hovori]).toEqual([false, false]);
  });
  it("apply('hovori') prepne vlastnosť hovori na stavovom objekte a zavolá onChange (nič o snapshote)", () => {
    const { st, calls } = mk();
    st.apply("hovori");
    expect(st.hovori).toBe(true);
    expect(st.navrchu).toBe(false);
    expect(calls).toEqual(["zmena"]);
    st.apply("hovori");
    expect(st.hovori).toBe(false);
  });
  it("apply('navrchu') vyvolá efekt s novou hodnotou a zmení navrchu", () => {
    const { st, calls } = mk();
    st.apply("navrchu");
    expect(st.navrchu).toBe(true);
    expect(calls).toEqual(["navrchu:true", "zmena"]);
    st.apply("navrchu");
    expect(calls).toEqual(["navrchu:true", "zmena", "navrchu:false", "zmena"]);
  });
  it("apply('hovori') nevolá efekt navrchu", () => {
    const { st, calls } = mk();
    st.apply("hovori");
    expect(calls).not.toContain("navrchu:true");
    expect(calls.some((c) => c.startsWith("navrchu"))).toBe(false);
  });
  it("apply('ukoncit') zavolá koniec a stav nemení", () => {
    const { st, calls } = mk();
    st.apply("ukoncit");
    expect(calls).toContain("koniec");
    expect([st.navrchu, st.hovori]).toEqual([false, false]);
  });
  it("po apply('navrchu') má model() položku navrchu zaškrtnutú", () => {
    const { st } = mk();
    st.apply("navrchu");
    expect(st.model().find((p) => p.id === "navrchu")?.checked).toBe(true);
  });
});

describe("takeOptions", () => {
  const mk = (wants: boolean) => {
    const st = createMenuState({ onNavrchu: () => {}, onChange: () => {}, onQuit: () => {} });
    return { st, opts: () => takeOptions(st, { wantsDetail: () => wants }) };
  };
  it("výstup takeOptions(...).hovori sleduje apply('hovori') (že ho main.ts naozaj pošle do take(), test nekryje)", () => {
    const { st, opts } = mk(false);
    expect(opts().hovori).toBe(false);
    st.apply("hovori");
    expect(opts().hovori).toBe(true);
    st.apply("hovori");
    expect(opts().hovori).toBe(false);
  });
  it("podrobne zodpovedá wantsDetail()", () => {
    expect(mk(true).opts().podrobne).toBe(true);
    expect(mk(false).opts().podrobne).toBe(false);
  });
  it("vráti iba hovori a podrobne", () => {
    expect(Object.keys(mk(true).opts()).sort()).toEqual(["hovori", "podrobne"]);
  });
});

describe("runMenu", () => {
  const mk = (alive: { v: boolean }) => {
    const calls: string[] = [];
    let close: () => void = () => {};
    runMenu({
      isAlive: () => alive.v,
      onError: () => {},
      pause: () => calls.push("pause"),
      resume: () => calls.push("resume"),
      popup: (cb) => {
        calls.push("popup");
        close = cb;
      },
    });
    return { calls, close: () => close() };
  };
  it("pauza pred popupom, obnovenie až po zatvorení", () => {
    const m = mk({ v: true });
    expect(m.calls).toEqual(["pause", "popup"]);
    m.close();
    expect(m.calls).toEqual(["pause", "popup", "resume"]);
  });
  it("okno sa medzitým zavrelo: resume sa nevolá", () => {
    const alive = { v: true };
    const m = mk(alive);
    alive.v = false;
    m.close();
    expect(m.calls).toEqual(["pause", "popup"]);
  });
  it("zničené okno: menu sa vôbec neotvorí a nič sa nepozastaví", () => {
    const m = mk({ v: false });
    expect(m.calls).toEqual([]);
  });
  it("popup hodí výnimku: hover sa obnoví (resume) a výnimka sa nahlási, nepadne von", () => {
    const calls: string[] = [];
    const errs: unknown[] = [];
    expect(() =>
      runMenu({
        isAlive: () => true,
        pause: () => calls.push("pause"),
        resume: () => calls.push("resume"),
        popup: () => {
          throw new Error("popup zlyhal");
        },
        onError: (e) => errs.push(e),
      }),
    ).not.toThrow();
    expect(calls).toEqual(["pause", "resume"]);
    expect((errs[0] as Error).message).toBe("popup zlyhal");
  });
  it("popup hodí výnimku a okno je zničené: resume sa nevolá", () => {
    const calls: string[] = [];
    let alive = true;
    runMenu({
      isAlive: () => alive,
      pause: () => calls.push("pause"),
      resume: () => calls.push("resume"),
      popup: () => {
        alive = false;
        throw new Error("x");
      },
      onError: () => {},
    });
    expect(calls).toEqual(["pause"]);
  });
  it("resume v catch hodí: výnimka z popup sa aj tak nahlási a nepadne von", () => {
    const errs: unknown[] = [];
    expect(() =>
      runMenu({
        isAlive: () => true,
        pause: () => {},
        resume: () => {
          throw new Error("resume zlyhal");
        },
        popup: () => {
          throw new Error("popup zlyhal");
        },
        onError: (e) => errs.push(e),
      }),
    ).not.toThrow();
    expect(errs.map((e) => (e as Error).message)).toEqual(["popup zlyhal", "resume zlyhal"]);
  });
});
