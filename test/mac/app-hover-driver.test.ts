import { afterEach, describe, expect, it, vi } from "vitest";
import { createHoverDriver } from "../../mac/app/hover-driver.js";
import { makeHover } from "../../mac/app/hover.js";

function setup() {
  vi.useFakeTimers();
  let clock = 0;
  const akcie: string[] = [];
  const d = createHoverDriver({ hover: makeHover({ vstup: 200, vystup: 500 }), now: () => clock, onAkcia: (a) => akcie.push(a) });
  // timery bežia podľa fake časovača; hodiny `clock` sa posúvajú samostatne, aby sa dal simulovať rozchod
  const tick = (ms: number) => {
    clock += ms;
    vi.advanceTimersByTime(ms);
  };
  return { d, akcie, tick, setClock: (v: number) => (clock = v) };
}
afterEach(() => vi.useRealTimers());

describe("createHoverDriver", () => {
  it("vstup → po 200 ms rozbalit, po výstupe → po 500 ms zmrstit", () => {
    const s = setup();
    s.d.onHover(true);
    s.tick(199);
    expect(s.akcie).toEqual([]);
    s.tick(1);
    expect(s.akcie).toEqual(["rozbalit"]);
    s.d.onHover(false);
    s.tick(499);
    expect(s.akcie).toEqual(["rozbalit"]);
    s.tick(1);
    expect(s.akcie).toEqual(["rozbalit", "zmrstit"]);
  });

  it("blikanie (myš len prebehne) nič nespustí", () => {
    const s = setup();
    s.d.onHover(true);
    s.tick(50);
    s.d.onHover(false);
    s.tick(30);
    s.d.onHover(true);
    s.tick(40);
    s.d.onHover(false);
    s.tick(2000);
    expect(s.akcie).toEqual([]);
  });

  it("časovač zbehne skôr než hodiny (due vráti null) → naplánuje sa ďalšia kontrola a automat nezostane stáť", () => {
    const s = setup();
    s.d.onHover(true);
    vi.advanceTimersByTime(200); // časovač zbehol, ale hodiny ešte ukazujú 0
    expect(s.akcie).toEqual([]);
    s.setClock(200); // hodiny dobehli
    vi.advanceTimersByTime(250); // žiadna ďalšia udalosť myši, a predsa sa musí rozbaliť
    expect(s.akcie).toEqual(["rozbalit"]);
  });

  it("po rozbalení s myšou stále vnútri sa už nič neplánuje (žiadna slučka)", () => {
    const s = setup();
    s.d.onHover(true);
    s.tick(200);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancel zruší čakajúcu kontrolu", () => {
    const s = setup();
    s.d.onHover(true);
    s.d.cancel();
    s.tick(1000);
    expect(s.akcie).toEqual([]);
  });
});

describe("createHoverDriver: pauza počas kontextového menu", () => {
  it("čakajúce rozbalenie sa počas pauzy nespustí (panel sa nesmie roztiahnuť pod menu)", () => {
    const s = setup();
    s.d.onHover(true);
    s.tick(100);
    s.d.pause();
    s.tick(1000);
    expect(s.akcie).toEqual([]);
  });
  it("po obnovení, ak myš ostala v okne, sa rozbalenie dokončí", () => {
    const s = setup();
    s.d.onHover(true);
    s.tick(100);
    s.d.pause();
    s.tick(1000);
    s.d.resume();
    s.tick(1);
    expect(s.akcie).toEqual(["rozbalit"]);
  });
  it("po obnovení, ak myš medzitým odišla (leave), sa rozbalenie zruší", () => {
    const s = setup();
    s.d.onHover(true);
    s.tick(100);
    s.d.pause();
    s.tick(1000);
    s.d.resume();
    s.d.onHover(false); // watcher.resume() zistí, že kurzor je vonku
    s.tick(2000);
    expect(s.akcie).toEqual([]);
  });
  it("čakajúce zbalenie sa počas pauzy tiež nespustí", () => {
    const s = setup();
    s.d.onHover(true);
    s.tick(200);
    s.d.onHover(false);
    s.tick(100);
    s.d.pause();
    s.tick(1000);
    expect(s.akcie).toEqual(["rozbalit"]);
  });
  it("udalosť hoveru počas pauzy nenaplánuje nič (až resume)", () => {
    const s = setup();
    s.d.pause();
    s.d.onHover(true);
    s.tick(1000);
    expect(s.akcie).toEqual([]);
    s.d.resume();
    s.tick(200);
    expect(s.akcie).toEqual(["rozbalit"]);
  });

  it("pauza z dvoch dôvodov (zámok + menu): odomknutie nerozbehne čakajúce rozbalenie, kým je menu otvorené", () => {
    const s = setup();
    s.d.onHover(true);
    s.d.pause("lock");
    s.d.pause("menu");
    s.d.resume("lock");
    s.tick(1000);
    expect(s.akcie).toEqual([]); // menu stále pozastavuje
    s.d.resume("menu");
    s.tick(1000);
    expect(s.akcie).toEqual(["rozbalit"]);
  });

  it("pauza bez dôvodu sa správa ako jeden spoločný dôvod (spätná kompatibilita)", () => {
    const s = setup();
    s.d.onHover(true);
    s.d.pause();
    s.tick(1000);
    expect(s.akcie).toEqual([]);
    s.d.resume();
    s.tick(1000);
    expect(s.akcie).toEqual(["rozbalit"]);
  });

  // M9: výnimka z onAkcia vyletela z callbacku časovača a schedule() sa už nezavolalo → hover mŕtvy.
  it("výnimka v onAkcia sa odchytí, ohlási cez onError a hover ďalej funguje", () => {
    vi.useFakeTimers();
    let clock = 0;
    const chyby: unknown[] = [];
    const akcie: string[] = [];
    let hod = true;
    const d = createHoverDriver({
      hover: makeHover({ vstup: 200, vystup: 500 }),
      now: () => clock,
      onAkcia: (a) => { akcie.push(a); if (hod) { hod = false; throw new Error("setBounds zlyhalo"); } },
      onError: (e) => chyby.push(e),
    });
    const tick = (ms: number) => { clock += ms; vi.advanceTimersByTime(ms); };
    d.onHover(true);
    expect(() => tick(200)).not.toThrow();
    expect(chyby).toHaveLength(1);
    d.onHover(false);
    tick(500);
    d.onHover(true);
    tick(200);
    expect(akcie).toEqual(["rozbalit", "zmrstit", "rozbalit"]); // po výnimke hover žije
  });
});

describe("createHoverDriver.restart", () => {
  it("pri pauze „drag“ restart nič nenaplánuje; po resume sa rozbalí 200 ms od restartu", () => {
    const s = setup();
    s.d.onHover(true);
    s.tick(200); // rozbalit
    s.d.pause("drag");
    s.d.restart();
    s.tick(5000);
    expect(s.akcie).toEqual(["rozbalit"]);
    s.d.restart(); // koniec ťahania
    s.d.resume("drag");
    s.tick(199);
    expect(s.akcie).toEqual(["rozbalit"]);
    s.tick(1);
    expect(s.akcie).toEqual(["rozbalit", "rozbalit"]);
  });
});
