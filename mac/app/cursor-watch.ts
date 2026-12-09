// Zdroj hoveru: poloha kurzora v hlavnom procese vs. rozmery okna. Bez importu electronu —
// „kde je kurzor" a „aké sú rozmery okna" sa injektujú. (DOM mouseenter/mouseleave sa nedá
// použiť: `-webkit-app-region: drag` cez celé okno pohlcuje myšie udalosti.)
// Obmedzenie: ak je nad naším oknom cudzie okno a kurzor je nad ním, poloha to nerozlíši
// a berie sa to ako „vnútri".
export interface Pt { x: number; y: number }
export interface Rc { x: number; y: number; width: number; height: number }

export function isInside(p: Pt, r: Rc): boolean {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

// Hlási iba ZMENU vnútri/vonku. Rozmery sa čítajú pri každom čítaní, takže po rozbalení
// sa za „vnútri" počíta celý panel.
export function createCursorWatcher(o: {
  cursor: () => Pt;
  bounds: () => Rc;
  onChange: (inside: boolean) => void;
}): { poll(): void; pause(): void; resume(): void } {
  let inside = false;
  let paused = false;
  return {
    poll() {
      if (paused) return;
      const now = isInside(o.cursor(), o.bounds());
      if (now === inside) return;
      inside = now;
      o.onChange(now);
    },
    // Kontextové menu: kurzor je počas neho nad menu (mimo okna), čo nie je „myš odišla".
    // Počas pauzy sa nič nehlási; resume() hneď porovná so skutočnou polohou.
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      this.poll();
    },
  };
}
