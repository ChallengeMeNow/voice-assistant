// Lokálny stav dávky pre sondu widgetu: beží/nebeží a koľko je spracované.
// Iba číta — widget do KB_LOCAL_DIR nikdy nezapisuje.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { LOCK_NAME, LOCK_STALE_MS, alive } from "../kb-lock.js";
import { PARSER_VERSION } from "../../lib/kb/batch.js";

export interface LocalState {
  /** Dávka naozaj beží: zámok drží živý proces a nie je starší než LOCK_STALE_MS. */
  busy: boolean;
  /** Chýba, keď sa postup nedal prečítať. Prázdne pole = zmeraná nula. */
  processed?: { source: string; done: number }[];
  /** Čo sa z postupu nedalo použiť. Bez tohto by neznámo vyzeralo ako nula. */
  processedError?: string;
  lastBatchAt?: string;
}

/**
 * Prítomnosť zámku NESTAČÍ — po SIGKILL zostane ležať. Opakujeme preto tú istú úvahu
 * ako runner: živý pid A vek pod prahom. Inak by guľa po páde tvrdila až 6 hodín, že sa pracuje.
 */
function batchRunning(localDir: string, nowMs: number, aliveFn: (pid: number) => boolean): boolean {
  let held: { pid?: unknown; startedAt?: unknown };
  try {
    held = JSON.parse(readFileSync(join(localDir, LOCK_NAME), "utf8")) as typeof held;
  } catch {
    return false; // chýbajúci aj nečitateľný zámok = nebeží
  }
  if (typeof held.pid !== "number" || !aliveFn(held.pid)) return false;
  const age = typeof held.startedAt === "string" ? nowMs - Date.parse(held.startedAt) : Number.NaN;
  return !(Number.isFinite(age) && age > LOCK_STALE_MS);
}

export function readLocalState(
  localDir: string,
  now: () => number,
  aliveFn: (pid: number) => boolean = alive,
): LocalState {
  const busy = batchRunning(localDir, now(), aliveFn);

  let names: string[];
  try {
    names = readdirSync(localDir).filter((n) => /^progress-.+\.json$/.test(n));
  } catch (e) {
    return { busy, processedError: `${localDir} sa nedá prečítať: ${e instanceof Error ? e.message : String(e)}` };
  }

  const processed: { source: string; done: number }[] = [];
  const problems: string[] = [];
  let newest = 0;
  for (const name of names.sort()) {
    const path = join(localDir, name);
    let body: { source?: unknown; done?: unknown; parserVersion?: unknown };
    try {
      body = JSON.parse(readFileSync(path, "utf8")) as typeof body;
    } catch {
      problems.push(`${name}: nečitateľný`); // vynecháva iba svoj zdroj, nie celú odpoveď
      continue;
    }
    if (typeof body.source !== "string" || !Array.isArray(body.done)) {
      problems.push(`${name}: neznámy obsah`);
      continue;
    }
    // Runner pri nesúhlasnej parserVersion beh ZASTAVÍ a žiada rozhodnutie človeka
    // (mac/kb-batch.ts). Počet z takého súboru už nič neznamená a dávka nepokračuje —
    // widget to nesmie ukázať ako pokojný priebeh.
    if (body.parserVersion !== PARSER_VERSION) {
      problems.push(
        `${name}: parserVersion ${String(body.parserVersion)}, čakám ${PARSER_VERSION} — dávka je zastavená, kým to nerozhodneš`,
      );
      continue;
    }
    processed.push({ source: body.source, done: body.done.length });
    try {
      newest = Math.max(newest, statSync(path).mtimeMs);
    } catch {
      problems.push(`${name}: nezistil som čas zmeny`);
    }
  }

  return {
    busy,
    processed,
    ...(problems.length > 0 ? { processedError: problems.join("; ") } : {}),
    ...(newest > 0 ? { lastBatchAt: new Date(newest).toISOString() } : {}),
  };
}
