// Pauza z hlavného procesu pri zamknutí obrazovky a uspatí (volá ju gate z loop.ts). Bez electronu.
// Hover sa zisťuje z polohy kurzora a nevie o zamknutí ani o prekrytí, takže bez tejto pauzy by sa
// okno mohlo rozbaliť za zamknutou obrazovkou: guľa by bežala na 60 fps a každých 30 s by sa
// skenovali repozitáre. Pauza preto zastaví slučky (kurzor, snapshoty), pozastaví hover driver
// (aby čakajúce rozbalenie nedobehlo) a rendereru povie, nech zastaví animáciu.
export const PAUSE_REASON = "power"; // vlastný dôvod: nekríži sa s pauzou kontextového menu

export function createPauseControl(o: {
  driver: { pause(reason: string): void; resume(reason: string): void };
  loops: { stop(): void; start(): void }[];
  notifyRenderer: (paused: boolean) => void;
}) {
  const safeNotify = (p: boolean) => {
    try {
      o.notifyRenderer(p);
    } catch {
      /* okno už zaniklo — slučky sa zastavia aj tak */
    }
  };
  return {
    stop(): void {
      o.driver.pause(PAUSE_REASON);
      safeNotify(true);
      for (const l of o.loops) l.stop();
    },
    start(): void {
      safeNotify(false);
      for (const l of o.loops) l.start();
      o.driver.resume(PAUSE_REASON); // až keď znova beží čítanie kurzora
    },
  };
}
