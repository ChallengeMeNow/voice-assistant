// Prostredie appky. Žiadne `process.loadEnvFile` — to sype všetko do process.env, a odtiaľ
// by premenné zdedili aj `git` procesy skenu repozitárov. Tu sa .env číta do vlastného objektu
// a ANTHROPIC_* sa z neho (aj zo základného prostredia) vyhodí skôr, než ho dostane čokoľvek ďalšie.
// Dôvod: na Macu sa ANTHROPIC_API_KEY nečíta ani nevyžaduje (používateľ by platil za tokeny namiesto
// predplatného).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

const FORBIDDEN = /^anthropic_/i;

/** `fileText` = obsah .env (null = súbor chýba). Premenné z `base` majú prednosť (ako pri loadEnvFile). */
export function buildEnv(fileText: string | null, base: Record<string, string | undefined>): Record<string, string> {
  const merged: Record<string, string | undefined> = { ...(fileText ? parseEnv(fileText) : {}), ...base };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged)) {
    if (v !== undefined && !FORBIDDEN.test(k)) out[k] = v;
  }
  return out;
}

/**
 * Zmaže ANTHROPIC_* z daného prostredia (v appke z `process.env`) a vráti názvy zmazaných.
 * Kľúč môže niesť aj samotné spustenie appky; `git` procesy skenu repozitárov by ho zdedili.
 */
export function scrubProcessEnv(env: Record<string, string | undefined>): string[] {
  const removed: string[] = [];
  for (const k of Object.keys(env)) {
    if (FORBIDDEN.test(k)) {
      delete env[k];
      removed.push(k);
    }
  }
  return removed;
}

/** Kde hľadať .env: najprv userData (zabalená appka), potom koreň repozitára (iba vo vývoji). */
export function envCesty(userDataDir: string, repoRoot: string | null): string[] {
  return [join(userDataDir, ".env"), ...(repoRoot ? [join(repoRoot, ".env")] : [])];
}

/**
 * Všetky cesty, kde sa hľadá .env, v poradí: JARVIS_ENV (ak je neprázdne), <userData>/.env,
 * a len v nezabalenej appke <appDir>/../.env (dist-app/ leží v koreni repozitára).
 */
export function vsetkyCesty(o: { jarvisEnv?: string; userData: string; packaged: boolean; appDir: string }): string[] {
  return [...(o.jarvisEnv ? [o.jarvisEnv] : []), ...envCesty(o.userData, o.packaged ? null : join(o.appDir, ".."))];
}

/**
 * Prvý čitateľný .env z `cesty` (zlučovanie sa nerobí). Vracia jeho TEXT — nikdy ho nedáva do
 * process.env. Nečitateľný súbor (priečinok, práva) nespadne: preskočí sa a dôvod to povie.
 * `dovod` je nastavený, keď sa nič nenačítalo, alebo keď sa niečo cestou preskočilo.
 */
export function nacitajEnv(cesty: string[], vyslovna?: string): { nacitane: string | null; text?: string; dovod?: string } {
  // Výslovne zadaná cesta (JARVIS_ENV) sa neobchádza: ak neexistuje, zlyhá nahlas a na ostatné cesty sa nepadá.
  if (vyslovna) {
    if (!existsSync(vyslovna)) {
      return { nacitane: null, dovod: `JARVIS_ENV ukazuje na neexistujúci súbor: ${vyslovna} — témy sa nedajú načítať.` };
    }
    try {
      return { nacitane: vyslovna, text: readFileSync(vyslovna, "utf8") };
    } catch (e) {
      return {
        nacitane: null,
        dovod: `JARVIS_ENV ukazuje na súbor, ktorý sa nepodarilo načítať: ${vyslovna} (${e instanceof Error ? e.message : String(e)}) — témy sa nedajú načítať.`,
      };
    }
  }
  const preskocene: string[] = [];
  for (const c of cesty) {
    if (!existsSync(c)) continue;
    try {
      return {
        nacitane: c,
        text: readFileSync(c, "utf8"),
        ...(preskocene.length ? { dovod: `Preskočené: ${preskocene.join("; ")}.` } : {}),
      };
    } catch (e) {
      preskocene.push(`${c} sa nepodarilo načítať (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const hladane = cesty.join(", ");
  return {
    nacitane: null,
    dovod: preskocene.length
      ? `Žiadny použiteľný .env (hľadané: ${hladane}). ${preskocene.join("; ")}.`
      : `Chýba súbor .env (hľadané: ${hladane}) — témy sa nedajú načítať.`,
  };
}

/**
 * Celé načítanie prostredia appky na jednom mieste (main.ts ho iba volá):
 * 1. scrub ANTHROPIC_* z `processEnv` (kľúč môže niesť samotné spustenie),
 * 2. prečítanie `.env` do TEXTU (nie do processEnv — dedia ho `git` procesy skenu),
 * 3. zostavenie lokálneho objektu bez ANTHROPIC_*.
 * `processEnv` sa mení iba scrubom — nikdy sa doň nezapisuje nič z .env. Každá cesta hľadania
 * ide týmto istým kanálom.
 */
export function prepareEnv(cesty: string[], processEnv: Record<string, string | undefined>, vyslovna?: string): { env: Record<string, string>; error?: string } {
  scrubProcessEnv(processEnv);
  const r = nacitajEnv(cesty, vyslovna);
  return { env: buildEnv(r.text ?? null, processEnv), ...(r.dovod ? { error: r.dovod } : {}) };
}

/**
 * Zapojenie pre main.ts: cesty (vrátane JARVIS_ENV z `processEnv`) + prepareEnv. Výslovne zadané
 * JARVIS_ENV sa neobchádza (preklep zlyhá nahlas). main.ts doň iba podáva hodnoty z `app`.
 */
export function prepareEnvForApp(o: {
  processEnv: Record<string, string | undefined>;
  userData: string;
  packaged: boolean;
  appDir: string;
}): { env: Record<string, string>; error?: string } {
  const jarvisEnv = o.processEnv.JARVIS_ENV || undefined;
  const cesty = vsetkyCesty({ jarvisEnv, userData: o.userData, packaged: o.packaged, appDir: o.appDir });
  return prepareEnv(cesty, o.processEnv, jarvisEnv);
}
