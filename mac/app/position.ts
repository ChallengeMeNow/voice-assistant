// Čistý modul: žiadny import electronu (ani za behu, ani cez side-effect) — vitest Electron
// nespúšťa. Zoznam plôch obrazoviek dodáva main.ts z modulu `screen`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export interface Rect extends Point, Size {}

const FILE = "window-position.json";

export function readPosition(userDataDir: string): Point | null {
  try {
    const v = JSON.parse(readFileSync(join(userDataDir, FILE), "utf8"));
    if (v && Number.isFinite(v.x) && Number.isFinite(v.y)) return { x: v.x, y: v.y };
    return null;
  } catch {
    return null;
  }
}

// Zapamätanie polohy je pohodlie, nie dôvod na pád: chyba zápisu (plný disk, nedostupný
// userData) sa iba zaloguje, inak by výnimka v časovači hlavného procesu ukázala systémový dialóg.
export function writePosition(userDataDir: string, pos: Point): void {
  try {
    mkdirSync(userDataDir, { recursive: true });
    writeFileSync(join(userDataDir, FILE), JSON.stringify({ x: pos.x, y: pos.y }));
  } catch (e) {
    console.error("JARVIS: polohu okna sa nepodarilo uložiť:", e);
  }
}

// Predvolená poloha bez uloženej: stred pracovnej plochy (ľavý pruh blokuje Stage Manager).
export function centerIn(area: Rect, size: Size): Point {
  return {
    x: Math.round(area.x + (area.width - size.width) / 2),
    y: Math.round(area.y + (area.height - size.height) / 2),
  };
}

const overlap = (p: Point, s: Size, a: Rect): number =>
  Math.max(0, Math.min(p.x + s.width, a.x + a.width) - Math.max(p.x, a.x)) *
  Math.max(0, Math.min(p.y + s.height, a.y + a.height) - Math.max(p.y, a.y));

// vzdialenosť okna od plochy (0 keď sa dotýkajú/prekrývajú)
function gap(p: Point, s: Size, a: Rect): number {
  const dx = Math.max(a.x - (p.x + s.width), p.x - (a.x + a.width), 0);
  const dy = Math.max(a.y - (p.y + s.height), p.y - (a.y + a.height), 0);
  return Math.hypot(dx, dy);
}

// Vráti polohu, pri ktorej je okno celé v jednej z plôch. Celé vnútri → nezmenené.
// Inak sa vyberie plocha s najväčším prekrytím (pri nule najbližšia) a okno sa do nej
// posunie o najmenšiu možnú vzdialenosť (nie na stred).
export function clampToDisplays(pos: Point, size: Size, workAreas: Rect[]): Point {
  if (workAreas.length === 0) return pos;
  const inside = (a: Rect) =>
    pos.x >= a.x && pos.y >= a.y && pos.x + size.width <= a.x + a.width && pos.y + size.height <= a.y + a.height;
  if (workAreas.some(inside)) return pos;
  let best = workAreas[0];
  for (const a of workAreas) {
    const better =
      overlap(pos, size, a) > overlap(pos, size, best) ||
      (overlap(pos, size, a) === overlap(pos, size, best) && gap(pos, size, a) < gap(pos, size, best));
    if (better) best = a;
  }
  const maxX = Math.max(best.x, best.x + best.width - size.width);
  const maxY = Math.max(best.y, best.y + best.height - size.height);
  return { x: Math.min(Math.max(pos.x, best.x), maxX), y: Math.min(Math.max(pos.y, best.y), maxY) };
}

// Jediné miesto, ktoré rozhoduje, či sa poloha ukladá: iba v zloženom stave (170×170).
// Rozbalený panel 520×720 by inak prepísal polohu gule.
export function persistIfCollapsed(expanded: boolean, pos: Point, write: (p: Point) => void): void {
  if (!expanded) write(pos);
}

// Továreň ukladača pre handler `moved`: debounce `delay` ms, stav „rozbalený" sa číta až v
// okamihu zápisu (nie pri notify) a poloha sa berie z getteru až vtedy. main.ts používa iba toto.
export function createPositionSaver(o: {
  /** Okno môže byť v okamihu zápisu už zničené (getPosition() by hádzal) — vtedy sa nič nestane. */
  isAlive: () => boolean;
  isExpanded: () => boolean;
  write: (p: Point) => void;
  delay: number;
}): { notify: (getPos: () => Point) => void; cancel: () => void; flush: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: (() => Point) | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  };
  const run = () => {
    const getPos = pending;
    timer = undefined;
    pending = undefined;
    if (!getPos || !o.isAlive()) return;
    persistIfCollapsed(o.isExpanded(), getPos(), o.write);
  };
  return {
    cancel,
    // Zatvorenie okna: čakajúci zápis sa vykoná hneď (časovač by už nedobehol). Bez čakajúceho nič.
    flush() {
      clearTimeout(timer);
      run();
    },
    notify(getPos) {
      clearTimeout(timer);
      pending = getPos;
      timer = setTimeout(run, o.delay);
    },
  };
}
