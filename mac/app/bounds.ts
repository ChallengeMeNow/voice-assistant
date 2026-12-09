// Čistý modul: žiadny import electronu. workArea dodáva main.ts zo screen.getDisplayMatching().
import type { Rectangle } from "electron";

export const ROZBALENE = { width: 520, height: 720 };

/** V ktorom rohu rozbaleného okna sedí guľa: vľavo/vpravo × hore/dole. */
export type Quadrant = "tl" | "tr" | "bl" | "br";

export interface Expanded {
  /** Nové okno (rozbalené). */
  bounds: Rectangle;
  /** Kde v rozbalenom okne sedí guľa (ľavý horný roh jej 170×170 štvorca, v pixeloch okna) — vždy v rohu. */
  ball: { x: number; y: number };
  quadrant: Quadrant;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

// Najmenšie rozmery, pri ktorých panel ešte dáva zmysel. Šírka 400 je aj hranica media query
// v renderer.html (od nej sa ukáže panel namiesto gule) — nesmie ísť pod ňu.
export const MIN_ROZBALENE = { width: 400, height: 480 };

interface AxisResult {
  pos: number;
  size: number;
  /** true = guľa ostala stáť (okno vyrástlo od nej dopredu alebo dozadu); false = malý displej, okno sa pritisnulo. */
  kept: boolean;
}

// Jedna os. Panel rastie od gule dopredu (doprava/nadol), ak sa tam zmestí v plnej veľkosti; inak
// dozadu (doľava/nahor); inak sa zmenší na miesto, ktorého je na jednej strane viac (ak aspoň
// `min`) — guľa tak stále stojí a panel je len nižší/užší. Až keď nie je dosť miesta nikde
// (malý displej), okno sa zmenší na workArea a pritisne k okraju: guľa sa pohne.
function axis(a: number, aSize: number, full: number, min: number, waPos: number, waSize: number): AxisResult {
  const waEnd = waPos + waSize;
  const fwd = a >= waPos ? waEnd - a : 0; // miesto od ľavého/horného okraja gule k okraju plochy
  const back = a + aSize <= waEnd ? a + aSize - waPos : 0; // miesto od pravého/dolného okraja gule späť
  if (fwd >= full) return { pos: a, size: full, kept: true };
  if (back >= full) return { pos: a + aSize - full, size: full, kept: true };
  const best = Math.max(fwd, back);
  if (best >= min) return fwd >= back ? { pos: a, size: fwd, kept: true } : { pos: a + aSize - back, size: back, kept: true };
  const size = Math.min(full, waSize);
  return { pos: clamp(a, waPos, waEnd - size), size, kept: false };
}

// Guľa je kotva a NEPOHNE sa: panel vyrastie vedľa nej tým smerom, kde je miesto, a guľa vždy
// sedí v rohu rozbaleného okna (renderer rozloží obsah okolo nej). Kvadrant hovorí, v ktorom.
// Ak sa guľa pohnúť musí (malý displej, `kept` false), padne do najbližšieho rohu okna.
export function expandedBounds(anchor: Rectangle, workArea: Rectangle): Expanded {
  const h = axis(anchor.x, anchor.width, ROZBALENE.width, MIN_ROZBALENE.width, workArea.x, workArea.width);
  const v = axis(anchor.y, anchor.height, ROZBALENE.height, MIN_ROZBALENE.height, workArea.y, workArea.height);
  const right = h.kept
    ? h.pos !== anchor.x // okno vyrástlo dozadu → guľa je v pravom rohu
    : anchor.x - h.pos + anchor.width / 2 > h.size / 2;
  const bottom = v.kept ? v.pos !== anchor.y : anchor.y - v.pos + anchor.height / 2 > v.size / 2;
  return {
    bounds: { x: h.pos, y: v.pos, width: h.size, height: v.size },
    ball: { x: right ? h.size - anchor.width : 0, y: bottom ? v.size - anchor.height : 0 },
    quadrant: `${bottom ? "b" : "t"}${right ? "r" : "l"}` as Quadrant,
  };
}
