// Zapojenie expandera a ukladača polohy na jednom mieste, aby sa dalo testovať bez electronu.
// Poloha gule sa ukladá len v zloženom stave. Keď používateľ guľu chytí, okno je už rozbalené
// (hover = poloha kurzora), takže žiadny `moved` počas ťahania nezapisuje. Preto expander po
// zmrštení sám požiada saver o zápis (onCollapsed) — okno je vtedy späť na kotve, ktorá ťahanie
// sledovala. Zvolené riešenie (a nie zápis priamo v collapse): rozhodnutie „kedy je poloha
// ukladateľná" ostáva na jednom mieste (saver + persistIfCollapsed) a zápis ostáva debounced.
import { createExpander, type ExpanderWin } from "./expander.js";
import { createPositionSaver, persistIfCollapsed, type Point } from "./position.js";
import type { Rectangle } from "electron";
import type { Quadrant } from "./bounds.js";

export interface PlacementWin extends ExpanderWin {
  getPosition(): number[];
}

export function createPlacement(o: {
  win: PlacementWin;
  workAreaFor: (b: Rectangle) => Rectangle;
  isAlive: () => boolean;
  write: (p: Point) => void;
  delay: number;
  /** Kvadrant a posun gule v rozbalenom okne — volá sa tesne pred zmenou veľkosti. */
  onExpand?: (quadrant: Quadrant, ball: { x: number; y: number }) => void;
}) {
  const getPos = (): Point => {
    const [x, y] = o.win.getPosition();
    return { x, y };
  };
  const expander = createExpander({
    win: o.win,
    workAreaFor: o.workAreaFor,
    onCollapsed: () => saver.notify(getPos),
    ...(o.onExpand ? { onExpand: o.onExpand } : {}),
  });
  const saver = createPositionSaver({
    isAlive: o.isAlive,
    isExpanded: expander.isExpanded,
    write: o.write,
    delay: o.delay,
  });
  return {
    expander,
    saver,
    // Vráti true, keď sa rozbalené okno posunulo bez nášho pričinenia (ťahá ho používateľ).
    onMoved(): boolean {
      const dragged = expander.moved();
      saver.notify(getPos);
      return dragged;
    },
    // Ťahanie skončilo: okno je 170×170, takže getPosition() je presne poloha gule — zapíše sa HNEĎ.
    // Cez saver by zápis dorazil až po opätovnom rozbalení (kurzor stále nad guľou) a zahodil by sa.
    onDragEnd(): void {
      saver.cancel();
      if (o.isAlive()) persistIfCollapsed(expander.isExpanded(), getPos(), o.write);
    },
    // Zatvorenie okna (volať z `close`, kým okno ešte žije): rozbalený panel sa vráti na kotvu
    // (tá je polohou gule) a čakajúci zápis ide na disk hneď.
    onClose(): void {
      if (!o.isAlive()) return;
      expander.collapse();
      saver.flush();
    },
  };
}
