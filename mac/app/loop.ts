// Samoplánovacia slučka (setTimeout, nie setInterval): oneskorenie sa číta znova pri každom
// kole, takže sa dá meniť (2 s rozbalené / 10 s zložené). Bez Electronu, aby sa dala testovať.
export function createLoop(o: { fn: () => void; delay: () => number; onError?: (e: unknown) => void }) {
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    timer = undefined;
    try {
      o.fn();
    } catch (e) {
      o.onError?.(e);
    }
    if (running) timer = setTimeout(tick, o.delay());
  };
  return {
    /** Spustí sa hneď a potom po `delay()`. Druhé volanie za behu nerobí nič. */
    start(): void {
      if (running) return;
      running = true;
      tick();
    },
    stop(): void {
      running = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
    /** Zavolá `fn` hneď a preplánuje s aktuálnym `delay()`. V zastavenom stave nerobí nič. */
    poke(): void {
      if (!running) return;
      if (timer !== undefined) clearTimeout(timer);
      tick();
    },
  };
}

/**
 * Pauza z viacerých dôvodov (zamknutá obrazovka, uspatý Mac): beží len keď neplatí ani jeden.
 * Prebudenie z uspania na zamknutú obrazovku teda slučky nerozbehne.
 */
export function createGate(o: { stop: () => void; start: () => void }) {
  const reasons = new Set<string>();
  return {
    set(reason: string, on: boolean): void {
      const was = reasons.size > 0;
      if (on) reasons.add(reason);
      else reasons.delete(reason);
      const now = reasons.size > 0;
      if (now && !was) o.stop();
      else if (!now && was) o.start();
    },
  };
}
