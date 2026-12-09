// Čistý stavový automat bez časovačov (čas dodáva volajúci), aby sa dal testovať s pevným časom.
// Žiadny import electronu.
export const VSTUP_MS = 200;
export const VYSTUP_MS = 500;

export type HoverAkcia = "rozbalit" | "zmrstit";

export function makeHover(opts: { vstup: number; vystup: number } = { vstup: VSTUP_MS, vystup: VYSTUP_MS }) {
  let inside = false;
  let since = 0; // čas poslednej zmeny inside — každý vstup/výstup odmerávanie začína odznova
  let open = false;
  return {
    enter(now: number): void {
      if (inside) return;
      inside = true;
      since = now;
    },
    leave(now: number): void {
      if (!inside) return;
      inside = false;
      since = now;
    },
    // Okno sa zbalilo mimo hoveru (ťahanie): automat je „zbalený" a odmeriavanie vstupu začína od
    // `now`. Kurzor, ktorý je stále vnútri, rozbalí okno znova až `vstup` ms po tomto okamihu.
    restart(now: number): void {
      open = false;
      since = now;
    },
    // Za koľko ms bude niečo splatné (0 = už teraz); null = nič nečaká. Podľa toho si
    // volajúci plánuje ďalšiu kontrolu, namiesto hádania pevnej rezervy.
    nextDueIn(now: number): number | null {
      if (!open && inside) return Math.max(0, since + opts.vstup - now);
      if (open && !inside) return Math.max(0, since + opts.vystup - now);
      return null;
    },
    // Vráti akciu, keď je splnené oneskorenie, a rovno si ju zapamätá (nevráti ju dvakrát).
    due(now: number): HoverAkcia | null {
      if (!open && inside && now - since >= opts.vstup) {
        open = true;
        return "rozbalit";
      }
      if (open && !inside && now - since >= opts.vystup) {
        open = false;
        return "zmrstit";
      }
      return null;
    },
  };
}
