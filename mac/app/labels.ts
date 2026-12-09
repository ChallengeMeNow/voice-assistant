// Popisky pre renderer. Čistý modul bez DOM-u a bez Electronu — aby sa pravidlo poctivosti
// dalo testovať: CHÝBAJÚCE pole sa nikdy nevydáva za zmeranú nulu, prázdne pole je zmeraná nula.
// Renderer ho dostáva zbundlovaný (dist-app/labels.js, globál JarvisLabels).
import type { Snapshot } from "../widget/snapshot.js";

// Snapshot bez hodnoty AJ bez dôvodu nie je zlyhanie: tak vyzerá každý zložený snapshot a každý
// štart. Tvrdiť „nepodarilo sa" by bolo tvrdenie, ktoré nikto nezmeral.
const NEZMERANE = "Zatiaľ nezmerané.";

export function popisPostupu(s: Snapshot): { text: string; jePocet: boolean } {
  if (!s.processed) {
    return { text: s.processedError ?? "Postup sa nepodarilo prečítať.", jePocet: false };
  }
  // Prázdne pole SPOLU s dôvodom (napr. jediný progress-*.json je poškodený) nie je zmeraná nula:
  // nedalo sa prečítať nič, takže „nič spracované" by bolo tvrdenie, ktoré nikto nezmeral.
  if (s.processed.length === 0) {
    return s.processedError
      ? { text: s.processedError, jePocet: false }
      : { text: "Zatiaľ nič spracované", jePocet: false };
  }
  return { text: String(s.processed.reduce((a, p) => a + p.done, 0)), jePocet: true };
}

/** null = zoznam repozitárov sa kreslí; text = namiesto zoznamu sa ukáže tento text. */
export function popisRepozitarov(s: Snapshot): string | null {
  if (!s.repos) return s.reposError ?? NEZMERANE;
  if (s.repos.length === 0) return "Dnes sa zatiaľ nikde necommitovalo.";
  return null;
}

/**
 * Najstaršia hodnota, ktorú smie podať snapshot.ts (kým sa obnovuje na pozadí) aj ponechať
 * renderer (kým je panel zložený). Jedna hodnota pre obe miesta.
 */
export const STALE_CEILING_MS = 5 * 60_000;

const sameDay = (a: number, b: number): boolean => {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
};

export function predChvilou(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "čas neznámy";
  const age = now - t;
  if (age < 60_000) return "pred chvíľou"; // aj budúcnosť (nesúlad hodín)
  if (age < 3_600_000) return `pred ${Math.floor(age / 60_000)} min`;
  if (sameDay(t, now)) return `pred ${Math.floor(age / 3_600_000)} h`;
  const d = new Date(t);
  return `${d.getDate()}. ${d.getMonth() + 1}.`;
}

export function intervalMs(podrobne: boolean): number {
  return podrobne ? 2000 : 10_000;
}

/**
 * Témy: chýbajúce pole → dôvod; prázdne bez dôvodu → zmeraná nula; prázdne s dôvodom → dôvod
 * (rovnaké pravidlo ako pri postupe); neprázdne → zoznam, prípadná chyba ide ako poznámka.
 */
export function popisTem(s: Snapshot): { topics: string[] | null; text: string | null; poznamka: string | null } {
  if (!s.topics) return { topics: null, text: s.topicsError ?? NEZMERANE, poznamka: null };
  if (s.topics.length === 0) {
    return { topics: null, text: s.topicsError ?? "Znalostná báza je zatiaľ prázdna.", poznamka: null };
  }
  return { topics: s.topics, text: null, poznamka: s.topicsError ?? null };
}

/**
 * Zložený snapshot nemá `topics*`/`repos*` vôbec (nie nula, nie prázdne pole). Vtedy sa ponechá
 * posledná zmeraná skupina aj s jej vekom. Skupina sa nahradí, len keď nový snapshot o nej niečo
 * povie (hodnota, chyba alebo čas merania) — takže chyba nahradí starú hodnotu a tá sa nevydáva
 * za čerstvú. `processed*` a `lastBatchAt` sú lokálne a lacné, berú sa vždy z nového snapshotu.
 */
export function mergeSnapshot(prev: Snapshot, s: Snapshot): Snapshot {
  const next: Snapshot = {
    state: s.state,
    takenAt: s.takenAt,
    localDir: s.localDir,
    ...(s.processed ? { processed: s.processed } : {}),
    ...(s.processedError ? { processedError: s.processedError } : {}),
    ...(s.lastBatchAt ? { lastBatchAt: s.lastBatchAt } : {}),
  };
  const hasT = s.topics !== undefined || s.topicsError !== undefined || s.topicsAt !== undefined;
  const hasR = s.repos !== undefined || s.reposError !== undefined || s.reposAt !== undefined;
  // Ponechaná skupina má strop veku (ako v snapshot.ts): po hodinách zloženého stavu by pod
  // nadpisom „dnes" ostalo včerajšie s popisom „pred 15 min". Vek sa meria voči času nového
  // snapshotu (nie Date.now), takže je to deterministické.
  const now = Date.parse(s.takenAt);
  const fresh = (at: string | undefined, sameDayOnly: boolean): boolean => {
    if (!at || !Number.isFinite(now)) return false;
    const t = Date.parse(at);
    return Number.isFinite(t) && now - t < STALE_CEILING_MS && (!sameDayOnly || sameDay(t, now));
  };
  const none: Partial<Snapshot> = {};
  const t = hasT ? s : fresh(prev.topicsAt, false) ? prev : none;
  const r = hasR ? s : fresh(prev.reposAt, true) ? prev : none;
  if (t.topics) next.topics = t.topics;
  if (t.topicsError) next.topicsError = t.topicsError;
  if (t.topicsAt) next.topicsAt = t.topicsAt;
  if (r.repos) next.repos = r.repos;
  if (r.reposError) next.reposError = r.reposError;
  if (r.reposAt) next.reposAt = r.reposAt;
  return next;
}

/** Limity zoznamov v paneli (okno 520×720: do bunky repozitárov sa zmestí ~11 riadkov, do tém ~9). */
export const MAX_TEMY = 8;
export const MAX_REPOZITARE = 8;

export interface Tvary {
  jeden: string; // 1
  niekolko: string; // 2–4
  vela: string; // 5+
}
// Slovenské tvary podľa rodu podstatného mena: téma je ženského rodu, repozitár mužského.
export const TEMY_TVARY: Tvary = { jeden: "ďalšia téma", niekolko: "ďalšie témy", vela: "ďalších tém" };
export const REPOZITARE_TVARY: Tvary = { jeden: "ďalší repozitár", niekolko: "ďalšie repozitáre", vela: "ďalších repozitárov" };

function dalsich(n: number, t: Tvary): string {
  return `+ ${n} ${n === 1 ? t.jeden : n >= 2 && n <= 4 ? t.niekolko : t.vela}`;
}

/** Zoznam sa neorezáva potichu: čo sa nezmestí, ohlási počtom („+ 12 ďalších"). */
export function orez<T>(items: T[], max: number, tvary: Tvary): { shown: T[]; skryte: number; dalsich: string | null } {
  const skryte = Math.max(0, items.length - max);
  return { shown: items.slice(0, max), skryte, dalsich: skryte > 0 ? dalsich(skryte, tvary) : null };
}

// Snímková frekvencia gule. Zmerané 8. 12. 2026 (celý strom procesov, 60 s, zložený stav,
// 520 bodov): 60 fps ≈ 35–41 % jadra (renderer ~20 + GPU ~15), 30 fps ≈ 16 %, 20 fps ≈ 12 %,
// zamrznutá ≈ 2 %. Appka beží celý deň, preto zložená guľa 30 (rozhodol používateľ); rozbalený panel
// sa sleduje krátko, tam plná plynulosť. Počet bodov sa nemení: 200 oproti 520 ušetrí pri 30 fps
// ~3 body, čo je v rámci šumu. Nemazať ako svojvôľu — viď report úlohy 5.
export const FPS_ZLOZENA = 30;
export const FPS_ROZBALENA = 60;

/** Je na rade ďalší snímok? Tolerancia 2 ms: na 60 Hz displeji (16,7 ms) by inak 30 fps pre jitter vypadlo na 20. */
export function snimokJeNaRade(now: number, last: number, fps: number): boolean {
  return now - last >= 1000 / fps - 2;
}
