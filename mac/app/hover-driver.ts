// Plánovanie kontrol hoveru bez electronu: čas a časovač sa injektujú. Po každej kontrole, ktorá
// nič nevrátila, sa podľa nextDueIn() naplánuje ďalšia — automat nikdy nezostane stáť, ani keď
// časovač zbehne skôr, než hodiny dosiahli termín (NTP, uspatie). `now` má byť monotónny
// (performance.now), nie Date.now.
import type { HoverAkcia, makeHover } from "./hover.js";

export function createHoverDriver(o: {
  hover: ReturnType<typeof makeHover>;
  now: () => number;
  onAkcia: (a: HoverAkcia) => void;
  /** Výnimka z onAkcia (napr. zlyhané setBounds) sa odchytí sem — časovač nesmie zomrieť. */
  onError?: (e: unknown) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}): { onHover(inside: boolean): void; restart(): void; cancel(): void; pause(reason?: string): void; resume(reason?: string): void } {
  const setT = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let has = false;
  // Pauza môže mať viac dôvodov naraz (kontextové menu, zamknutá obrazovka); ide, až keď nezostal žiadny.
  const pauses = new Set<string>();
  const isPaused = () => pauses.size > 0;
  const cancel = () => {
    if (has) clearT(timer);
    has = false;
  };
  const schedule = () => {
    cancel();
    if (isPaused()) return;
    const wait = o.hover.nextDueIn(o.now());
    if (wait === null) return;
    has = true;
    timer = setT(check, wait);
  };
  function check() {
    has = false;
    try {
      const a = o.hover.due(o.now());
      if (a) o.onAkcia(a);
    } catch (e) {
      o.onError?.(e);
    }
    schedule(); // nič nevrátené (príliš skoro) → znova podľa zostávajúceho času
  }
  return {
    onHover(inside) {
      if (inside) o.hover.enter(o.now());
      else o.hover.leave(o.now());
      schedule();
    },
    // Okno sa zbalilo mimo hoveru (ťahanie): automat začne odznova a kontrola sa naplánuje
    // (pri pauze sa nenaplánuje nič — schedule to rešpektuje).
    restart() {
      o.hover.restart(o.now());
      schedule();
    },
    cancel,
    // Kontextové menu: čakajúca akcia (rozbalenie/zbalenie) sa podrží. resume() ju znova
    // naplánuje podľa stavu hoveru; ak kurzor medzitým odišiel, onHover(false) ju zruší.
    pause(reason = "default") {
      pauses.add(reason);
      cancel();
    },
    resume(reason = "default") {
      pauses.delete(reason);
      schedule(); // schedule samo nič neurobí, kým zostáva iný dôvod
    },
  };
}
