// Ťahanie okna: kým používateľ ťahá, panel je zbalený (170×170 na guli) a hover je pozastavený.
// Prečo: rozbalené okno siaha od gule až k okraju plochy, a macOS nepustí okno vyššie než po
// hornú hranu pracovnej plochy — guľa by dole „uviazla". Zbalené okno nič neobmedzuje.
// Bez importu electronu; časovač sa injektuje.
//
// Koniec ťahania: macOS nemá udalosť „pustil som myš" (`moved` je tam alias `move`, ktorý prichádza
// počas celého ťahania), preto sa koniec poznáva podľa ticha — `quietMs` bez `moved`.
// Cena: keď používateľ drží myš a ani sa nepohne dlhšie než `quietMs`, berie sa to ako koniec.
export function createDragCollapse(o: {
  /** Zbalí okno na guľu (expander.collapse); po návrate je príznak „rozbalený" false. */
  collapse: () => void;
  /** Pred zbalením: pozastaviť hover a vynulovať jeho automat. */
  onStart: () => void;
  /** Po tichu: zapísať polohu, obnoviť hover. */
  onEnd: () => void;
  onError?: (e: unknown) => void;
  quietMs: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}): { start(): void; moved(): void; isDragging(): boolean; cancel(): void } {
  const setT = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let dragging = false;
  let timer: unknown;
  let armed = false;
  const disarm = () => {
    if (armed) clearT(timer);
    armed = false;
  };
  const arm = () => {
    disarm();
    armed = true;
    timer = setT(end, o.quietMs);
  };
  function end() {
    armed = false;
    dragging = false;
    try {
      o.onEnd();
    } catch (e) {
      o.onError?.(e);
    }
  }
  return {
    start() {
      if (dragging) {
        arm();
        return;
      }
      dragging = true;
      try {
        o.onStart(); // hover najprv: zmena veľkosti nesmie dostať konkurenciu od čakajúceho rozbalenia
        o.collapse();
      } catch (e) {
        o.onError?.(e);
      }
      arm(); // aj po výnimke — ťahanie nesmie ostať visieť a hover pozastavený
    },
    moved() {
      if (dragging) arm();
    },
    isDragging: () => dragging,
    cancel() {
      disarm();
      dragging = false;
    },
  };
}

// Zapojenie riadiča na hover driver a placement — jediné miesto, takže main.ts aj test používajú
// presne to isté (dôvod „drag" sa nekríži s pauzou menu ("default") ani zamknutia ("power")).
export const DRAG_QUIET_MS = 250;
export const DRAG_PAUSE_REASON = "drag";

export function wireDragCollapse(o: {
  driver: { pause(reason: string): void; resume(reason: string): void; restart(): void };
  placement: { expander: { collapse(): void }; onDragEnd(): void };
  isAlive: () => boolean;
  /** Po zbalení: napr. nový snapshot, kým je panel preč. */
  afterCollapse?: () => void;
  onError?: (e: unknown) => void;
  quietMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}) {
  return createDragCollapse({
    quietMs: o.quietMs ?? DRAG_QUIET_MS,
    ...(o.setTimer ? { setTimer: o.setTimer } : {}),
    ...(o.clearTimer ? { clearTimer: o.clearTimer } : {}),
    ...(o.onError ? { onError: o.onError } : {}),
    onStart: () => {
      o.driver.pause(DRAG_PAUSE_REASON);
      o.driver.restart();
    },
    collapse: () => {
      if (!o.isAlive()) return;
      o.placement.expander.collapse(); // príznak „rozbalený" sa zhodí, až keď je okno späť 170×170
      o.afterCollapse?.();
    },
    onEnd: () => {
      if (!o.isAlive()) return;
      try {
        o.placement.onDragEnd();
        o.driver.restart();
      } finally {
        o.driver.resume(DRAG_PAUSE_REASON); // výnimka vyššie nesmie nechať hover pozastavený navždy
      }
    },
  });
}

// Handler `moved` okna — volá ho main.ts aj test. Posun rozbaleného okna, ktorý nespôsobili sme
// my (záloha pre `will-move`), spustí ťahanie; každý `moved` predlžuje ticho pred koncom ťahania.
export function handleWindowMoved(
  placement: { onMoved(): boolean },
  drag: { start(): void; moved(): void },
): void {
  if (placement.onMoved()) drag.start();
  drag.moved();
}
