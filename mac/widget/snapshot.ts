// Skladanie stavu pre widget — bez HTTP. Používa ho sonda (server.ts) aj Electron appka.
// Drahé veci (sken repozitárov, dopyt na Drive) sa merajú len keď o ne niekto stojí:
// `podrobne: false` číta iba lokálny stav a nič iné nespustí.
import type { KbStore } from "../../lib/kb/store/drive.js";
import { readLocalState } from "./local-state.js";
import { readTopics } from "./topics.js";
import { safeErrorLabel } from "./safe-error.js";
import { STALE_CEILING_MS } from "../app/labels.js";
import { reposTouchedToday, type RepoToday, type Runner } from "./repos.js";

const TOPICS_CACHE_MS = 15_000;
// Jeden sken všetkých repozitárov = 296 ms a ~1,6 s CPU (zmerané 8. 12. 2026, vrátane `git`
// procesov). Pri 10 s by to bolo ~15 % jadra nepretržite, kým je stránka otvorená — a „na čom
// sa dnes pracuje" sa tak rýchlo nemení. Prestaviteľné cez WIDGET_REPOS_CACHE_MS.
const REPOS_CACHE_MS = 30_000;

export interface WidgetDeps {
  localDir: string;
  store: KbStore | null;
  reposRoot: string;
  now: () => number;
  reposCacheMs?: number;
  run?: Runner;
  /** Dôvod, prečo `store` chýba — uprednostní sa pred všeobecnou hláškou z `readTopics`. */
  storeError?: string;
}

/**
 * Pomalá vec sa meria na pozadí, odpoveď na ňu NIKDY nečaká: vráti posledné zmerané
 * (aj s časom merania) alebo nič. Naraz beží najviac jedno meranie — bez toho by každé
 * 2-sekundové obnovenie stránky začalo ďalší sken všetkých repozitárov a ďalší dopyt na Drive.
 */
// Exportované kvôli testu (neodchytené odmietnutie).
export function background<T extends { error?: string }>(load: () => Promise<T>, now: () => number, ttlMs: number) {
  let value: T | undefined;
  let at = -Infinity;
  let inFlight: Promise<void> | null = null;
  let startedAt = -Infinity;

  return {
    read(): { value?: T; at: number; waitingMs: number } {
      if (!inFlight && now() - at >= ttlMs) {
        const t = now();
        startedAt = t;
        // Promise.resolve().then(load): aj synchrónna výnimka z load() je odmietnutie. Každé
        // odmietnutie sa odchytí — neodchytené by v hlavnom procese Electronu padlo s dialógom.
        inFlight = Promise.resolve()
          .then(load)
          .then((v) => {
            value = v;
            at = t;
          })
          .catch((e) => {
            console.error("JARVIS: meranie zlyhalo:", e);
            value = { error: `Meranie zlyhalo (${safeErrorLabel(e)}).` } as T;
            at = t;
          })
          .finally(() => {
            inFlight = null;
          });
      }
      // vek < TTL: čerstvá. TTL ≤ vek < strop: podá sa aj s `at` a obnova beží na pozadí
      // (stale-while-revalidate, ako vždy v sonde). vek ≥ strop: chýba, ako pri studenom štarte.
      const ok = now() - at < STALE_CEILING_MS;
      return { value: ok ? value : undefined, at: ok ? at : -Infinity, waitingMs: inFlight ? now() - startedAt : 0 };
    },
  };
}

/**
 * Najstaršia hodnota, ktorá sa ešte smie podať, kým sa na pozadí obnovuje. Nie je to zbytočnosť:
 * rozlišuje „mierne starú hodnotu, ktorá sa práve obnovuje" (bez tohto by guľa pri každom
 * vypršaní TTL na ~300 ms blikla hláškou „meriam" namiesto čísel) od „hodnoty spred hodín,
 * ktorá by sa tvárila ako dnešná" (po dlhom zbalení by „dnes dotknuté repozitáre" boli z iného
 * dňa). Spoločný pre obe merania; hodnota žije v labels.ts, kde ju používa aj renderer.
 */
// (STALE_CEILING_MS sa importuje z ../app/labels.js)

const sek = (ms: number): string => (ms / 1000).toFixed(1).replace(".", ",");

export interface Snapshot {
  state: "pokoj" | "pracuje" | "hovori";
  topics?: string[];
  topicsError?: string;
  /** Kedy sa témy naozaj merali — staré číslo sa nesmie čítať ako čerstvé. */
  topicsAt?: string;
  processed?: { source: string; done: number }[];
  processedError?: string;
  lastBatchAt?: string;
  /** Chýba, kým sken nedobehol alebo keď zlyhal. Prázdne pole = dnes naozaj nikde nič. */
  repos?: RepoToday[];
  reposError?: string;
  reposAt?: string;
  takenAt: string;
  /** Z ktorej cesty sa stav čítal — bez toho sa nesúlad s dávkou nedá uvidieť. */
  localDir: string;
}


export interface SnapshotOptions {
  hovori: boolean;
  /** Rozbalené okno. Keď false, nezmerané veci v odpovedi úplne chýbajú (nie 0, nie []). */
  podrobne: boolean;
}

export function makeSnapshots(deps: WidgetDeps): { take(opts: SnapshotOptions): Snapshot } {
  const reposCache = background(
    () => reposTouchedToday(deps.reposRoot, deps.now, deps.run),
    deps.now,
    deps.reposCacheMs ?? REPOS_CACHE_MS,
  );
  const topicsCache = background(
    () => (!deps.store && deps.storeError ? Promise.resolve({ error: deps.storeError }) : readTopics(deps.store)),
    deps.now,
    TOPICS_CACHE_MS,
  );
  const iso = (ms: number) => new Date(ms).toISOString();

  return {
    take({ hovori, podrobne }) {
      const local = readLocalState(deps.localDir, deps.now);
      // Zložená guľa: nezmerané sa nečíta ani z cache a meranie sa nezačne.
      const t = podrobne ? topicsCache.read() : null;
      const r = podrobne ? reposCache.read() : null;

      return {
        state: hovori ? "hovori" : local.busy ? "pracuje" : "pokoj",
        ...(t?.value?.topics ? { topics: t.value.topics } : {}),
        ...(t?.value?.error ? { topicsError: t.value.error } : {}),
        ...(t && !t.value ? { topicsError: `Drive ešte neodpovedal (čakám ${sek(t.waitingMs)} s).` } : {}),
        ...(t && Number.isFinite(t.at) ? { topicsAt: iso(t.at) } : {}),
        ...(local.processed ? { processed: local.processed } : {}),
        ...(local.processedError ? { processedError: local.processedError } : {}),
        ...(local.lastBatchAt ? { lastBatchAt: local.lastBatchAt } : {}),
        ...(r?.value?.repos ? { repos: r.value.repos } : {}),
        ...(r?.value?.error ? { reposError: r.value.error } : {}),
        ...(r && !r.value ? { reposError: `Sken priečinka ešte beží (${sek(r.waitingMs)} s).` } : {}),
        ...(r && Number.isFinite(r.at) ? { reposAt: iso(r.at) } : {}),
        takenAt: iso(deps.now()),
        localDir: deps.localDir,
      };
    },
  };
}
