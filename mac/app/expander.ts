// Riadi rozbalenie/zmrštenie okna a vlastní príznak „rozbalený". Bez importu electronu —
// okno dostáva cez rozhranie, aby sa dalo testovať poradie krokov.
import type { Rectangle } from "electron";
import { expandedBounds, type Quadrant } from "./bounds.js";

export interface ExpanderWin {
  getBounds(): Rectangle;
  setBounds(b: Rectangle): void;
  invalidateShadow?(): void;
}

export function createExpander(o: {
  win: ExpanderWin;
  workAreaFor: (b: Rectangle) => Rectangle;
  /** Zavolá sa po zmrštení, už s expanded=false: okno je späť na kotve a nikto iný to ukladať nepôjde. */
  onCollapsed?: () => void;
  /** Zavolá sa tesne PRED zmenou veľkosti: v ktorom rohu okna guľa sedí a kde (posun v okne). */
  onExpand?: (quadrant: Quadrant, ball: { x: number; y: number }) => void;
}) {
  let expanded = false;
  let pointerInside = false;
  let anchor: Rectangle | null = null;
  let last = { x: 0, y: 0 }; // poloha okna, ktorú sme naposledy videli (po našom setBounds / po moved)
  let resizing = false; // sme vnútri nášho setBounds: `move` odtiaľ nie je ťahanie a kotvu nehýbe
  const resize = (b: Rectangle) => {
    resizing = true;
    try {
      o.win.setBounds(b);
    } finally {
      resizing = false;
    }
    o.win.invalidateShadow?.();
    const cur = o.win.getBounds();
    last = { x: cur.x, y: cur.y };
  };
  // Kotva sleduje ťahanie rozbaleného panelu: posunie sa o rovnaký rozdiel ako okno.
  // Vráti true, ak sa okno posunulo bez nášho pričinenia.
  const follow = (): boolean => {
    if (!expanded || !anchor) return false;
    const cur = o.win.getBounds();
    const dx = cur.x - last.x;
    const dy = cur.y - last.y;
    anchor = { ...anchor, x: anchor.x + dx, y: anchor.y + dy };
    last = { x: cur.x, y: cur.y };
    return dx !== 0 || dy !== 0;
  };
  return {
    // Čítá ho position saver: kým je true, poloha sa neukladá.
    isExpanded: () => expanded,
    // Hlási `moved` okna (volá main.ts). Vráti true, keď sa ROZBALENÉ okno posunulo bez nášho
    // setBounds — teda ho ťahá používateľ (záloha pre prípad, že `will-move` nevystrelí).
    moved(): boolean {
      return resizing ? false : follow();
    },
    // Hlási, kde je myš. Odchod = rozhodnutie o zmrštení padlo → podrobné merania končia hneď,
    // nie až po 500 ms a dokončenom setBounds.
    pointer(inside: boolean): void {
      pointerInside = inside;
    },
    // Merať drahé veci (sken repozitárov) má zmysel iba keď je panel otvorený a myš v ňom.
    wantsDetail: () => expanded && pointerInside,
    expand(): void {
      if (expanded) return;
      anchor = o.win.getBounds();
      // PRVÉ príznak: zmena veľkosti vyvolá `moved` a saver ukladá len pri expanded=false.
      expanded = true;
      pointerInside = true;
      const e = expandedBounds(anchor, o.workAreaFor(anchor));
      o.onExpand?.(e.quadrant, e.ball);
      resize(e.bounds);
    },
    collapse(): void {
      if (!expanded || !anchor) return;
      follow(); // dobehni ťahanie, o ktorom `moved` ešte nepovedal
      try {
        resize(anchor);
      } finally {
        // príznak späť na false až keď je okno znova 170×170
        expanded = false;
        pointerInside = false;
        anchor = null;
      }
      o.onCollapsed?.();
    },
  };
}
