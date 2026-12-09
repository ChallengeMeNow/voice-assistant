// Spúšťač jednej dávky destilácie znalostnej bázy. Beží IBA keď ho niekto zavolá
// (`npm run kb`): v tomto module nie je nič, čo by sa plánovalo samo.
//
// Chrbtica behu a poradie, ktoré sa nesmie prehodiť:
//   nextBatch -> spustiť model -> zápisy do KB dobehnú -> markDone -> postup na disk (atomicky).
// Keby sa postup uložil skôr, než zápisy dobehnú, prerušený beh by položky stratil navždy.
// Opačné poradie je bezpečné: prerušenie nechá čiastočné zápisy bez markDone a dávka sa zopakuje.
// Opakovanie nič nekazí, lebo kb_write prepisuje celú tému (zlúčený obsah), nepripája.
//
// BEZPEČNOSŤ: model v tejto dávke číta používateľovu poštu a prepisy, kde môže byť text mierený naňho.
// Preto argumenty skladá buildLockedClaudeArgs (`--tools ""` = žiadne vstavané nástroje) a beh sa
// zastaví, ak init udalosť ukáže čokoľvek mimo mcp__kb__*. Exit 0 sám o sebe nedokazuje nič:
// `claude -p` nespadne, keď MCP server umrie — model len nemá nástroje a beh vyzerá úspešne.
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { markDone, nextBatch, PARSER_VERSION, type Progress } from "../lib/kb/batch.js";
import { distillPrompt, type TopicIndexEntry } from "../lib/kb/distill-prompt.js";
import { driveStore, slugify, type KbStore } from "../lib/kb/store/drive.js";
import { PROFILE_PATH, refreshProfile } from "../lib/kb/profile.js";
import { sentMailSource } from "../lib/kb/sources/mail.js";
import { transcriptSource } from "../lib/kb/sources/transcripts.js";
import type { Item, Source } from "../lib/kb/sources/types.js";
import { parseAccounts } from "../lib/mail/accounts.js";
import { loadCloudConfig } from "../lib/config.js";
// Hlášky claude, strop na zachytený výstup a jeho dopisovanie sú z claude-runner.ts: ten istý
// `claude`, tie isté hlášky. Kópia tu znamenala, že úprava v jednom spúšťači druhý minie.
import {
  AUTH_EXPIRED_MARKER,
  LIMIT_MARKER,
  append,
  buildLockedClaudeArgs,
  type ChildLike,
  type SpawnFn,
} from "./claude-runner.js";
import { LOCK_NAME, LOCK_STALE_MS, alive } from "./kb-lock.js";
import { PAGE_CHARS, SHRINK_RATIO, defaultLocalDir, paginateBatch, readPageArg } from "./kb-mcp-server.js";

/** Predschválený MCP server dávky. Nič iné model dostať nesmie. */
export const KB_ALLOWED_MCP = "mcp__kb";
/** Prefix, ktorý musí mať KAŽDÝ nástroj v init udalosti. */
const KB_TOOL_PREFIX = "mcp__kb__";
/**
 * Strop na jednu dávku: destilácia je dlhá (číta dávku, číta témy, prepisuje ich), 30 minút je
 * voľne odhadnutý strop, nie nameraný. Je tu preto, aby zaseknutý proces nedržal zámok naveky.
 */
export const KB_TIMEOUT_MS = 30 * 60_000;
export { LOCK_NAME, LOCK_STALE_MS };
const ROTATION_NAME = "rotacia.json";
const BATCH_NAME = "batch.json";
const OVERWRITES_LOG = "overwrites.log";
const OVERSIZED_LOG = "oversized.log";
const EMPTY_LOG = "prazdne.log";
/** Jeden riadok stream-json nad týmto sa zahodí (nevyparsuje sa), aby zbesilý výstup nezožral pamäť. */
const MAX_LINE = 4 * 1024 * 1024;
const SHRINK_PCT = Math.round(SHRINK_RATIO * 100);

export interface KbBatchDeps {
  /**
   * Zdroje sa striedajú (round-robin): dávka sa berie z toho, ktorý ide PO zdroji použitom naposledy,
   * a ak nemá čo dať, skúsi sa ďalší v poradí. Jeden beh = jedna dávka z jedného zdroja. Každý zdroj
   * má vlastný postup, id sa medzi nimi nemiešajú.
   *
   * Prečo striedanie: prepisy ukazujú, AKO používateľ pracuje, pošta to, KAM veci idú a čo rozhodol —
   * a na otázky, na ktoré má profil odpovedať, treba oboje. Pri „prvý zdroj, ktorý má čo dať" by sa
   * pri desaťtisícoch položiek prepisov na poštu nedostalo ani po dvoch stovkách behov.
   */
  sources: Source[];
  store: KbStore;
  spawn?: SpawnFn;
  now: () => number;
  /** E-mail identity, ktorej znalostná báza patrí. Ide do súboru s dávkou, nie do promptu. */
  subject: string;
  /** Koreň repa: cesty v kb-mcp.json sú relatívne voči cwd procesu claude. */
  repoRoot: string;
  /** Absolútny lokálny adresár (zálohy, logy, postup). Píše sa aj do súboru s dávkou. */
  localDir: string;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export interface BatchRunResult {
  ok: boolean;
  processed: number;
  note: string;
  /** Názov zdroja, z ktorého dávka bola; chýba, keď nebolo čo spracovať. */
  source?: string;
  /** Volania kb_write, ktorých výsledok nehlásil chybu (z udalostí stream-json). */
  writes: number;
  /** Všetky volania kb_write vrátane tých, čo skončili chybou nástroja. */
  writeCalls: number;
  shrinkAttempts: number;
  shrinkAttemptsTotal: number;
  droppedAfterGet: number;
  /** Na koľko strán server dávku rozdelil (0, keď nebolo čo spracovať). */
  pages: number;
  /** Strany, ktoré si model NEVYŽIADAL (alebo mu ich server nevydal). Neprázdne = beh zlyhal. */
  pagesMissing: number[];
  /**
   * Dávka prešla, ale model z nej po prečítaní celého materiálu nenapísal ani jednu tému. Úspech,
   * nie porucha — a zároveň signál pre stopku: samé prázdne dávky za sebou znamenajú pokazený
   * prompt alebo server, nie vyčerpaný korpus.
   */
  empty?: boolean;
}

/**
 * Stopka na prázdne dávky za sebou. Stav je v jednom behu v pamäti (nie na disku): po novom
 * spustení sa počíta odznova, lebo dôvod zastavenia má používateľ pred očami v zhrnutí.
 */
export function createEmptyBreaker(limit: number): { seen(empty: boolean): boolean; readonly count: number; readonly limit: number } {
  let count = 0;
  return {
    seen(empty: boolean): boolean {
      count = empty ? count + 1 : 0;
      return count >= limit;
    },
    get count() {
      return count;
    },
    get limit() {
      return limit;
    },
  };
}

// ---------- postup na disku ----------

/** Z názvu zdroja názov súboru. Slug môže vyjsť prázdny (napr. samé znaky mimo ASCII) — vtedy hex. */
function slugOf(source: string): string {
  const s = slugify(source);
  return s || `zdroj-${Buffer.from(source, "utf8").toString("hex").slice(0, 32)}`;
}

export function progressPathFor(localDir: string, source: string): string {
  return join(localDir, `progress-${slugOf(source)}.json`);
}

interface StoredProgress extends Progress {
  source: string;
  /** Verzia parserov, ktorá tieto id vyrobila. Pozri PARSER_VERSION v lib/kb/batch.ts. */
  parserVersion: number;
}

/**
 * Chýbajúci súbor = prázdny postup (prvý beh). Poškodený súbor beh ZASTAVÍ: keby sa bral ako
 * prázdny, celý korpus by sa ticho spracoval znova.
 */
function loadProgress(localDir: string, source: string): Progress {
  const path = progressPathFor(localDir, source);
  if (!existsSync(path)) return { done: [], updatedAt: "" };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`Súbor s postupom ${path} sa nedá prečítať (${msg(e)}); beh zastavujem, aby sa korpus nespracoval odznova.`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Súbor s postupom ${path} nie je platný JSON; beh zastavujem, aby sa korpus nespracoval odznova. Oprav ho alebo zmaž.`);
  }
  const o = data as Partial<StoredProgress> | null;
  if (!o || typeof o !== "object" || Array.isArray(o) || !Array.isArray(o.done) || !o.done.every((x) => typeof x === "string")) {
    throw new Error(`Súbor s postupom ${path} nemá tvar {source, done, updatedAt}; beh zastavujem, aby sa korpus nespracoval odznova.`);
  }
  // Postup z inej verzie parsera je nebezpečný ticho: položky označené za hotové sa už nikdy
  // neprečítajú, takže oprava parsera by sa na nich neprejavila nikdy. Nerobíme ani jedno
  // automaticky (prejsť celý korpus odznova stojí dni a limity predplatného), ale rozhodnutie
  // vypýtame od človeka a povieme obe možnosti.
  if (o.parserVersion !== PARSER_VERSION) {
    throw new Error(
      `Súbor s postupom ${path} vznikol s verziou parsera ${typeof o.parserVersion === "number" ? o.parserVersion : "(neuvedená)"}, ` +
        `teraz je ${PARSER_VERSION}: parser sa odvtedy opravil a položky, ktoré sú v ňom označené za hotové, sa už nikdy znova neprečítajú. ` +
        `Beh zastavujem. Buď súbor zmaž (zdroj sa prejde odznova, stojí to celý korpus), alebo v ňom prepíš parserVersion na ${PARSER_VERSION} ` +
        "(postup ostane a oprava sa prejaví len na nových položkách).",
    );
  }
  if (typeof o.source === "string" && o.source !== source) {
    throw new Error(
      `Súbor s postupom ${path} patrí zdroju ${o.source}, nie ${source}: dva zdroje si vypočítali rovnaký názov súboru. ` +
        "Premenuj jeden zo zdrojov, inak by sa ich hotové položky zmiešali.",
    );
  }
  return { done: o.done as string[], updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : "" };
}

/**
 * Atomicky (zápis do dočasného súboru + rename). Pred zápisom sa súbor znova načíta a zlúči:
 * zámok síce súbežný beh nepustí, ale keby ho niekto obišiel, last-writer-wins by cudzie id zahodil.
 */
function saveProgress(localDir: string, source: string, progress: Progress, log: (s: string) => void): void {
  const path = progressPathFor(localDir, source);
  let merged = progress;
  try {
    const current = loadProgress(localDir, source);
    merged = { done: [...new Set([...current.done, ...progress.done])], updatedAt: progress.updatedAt };
  } catch (e) {
    // Pri štarte bol súbor v poriadku, teraz nie: zapíšeme to, čo vieme (vrátane tejto dávky),
    // a povieme to nahlas. Mlčky zahodiť práve dokončenú dávku by bolo horšie.
    log(`Pozor: postup ${path} sa pred zápisom nedal znova načítať (${msg(e)}); zapisujem stav z tohto behu.`);
  }
  const stored: StoredProgress = { source, parserVersion: PARSER_VERSION, done: merged.done, updatedAt: merged.updatedAt };
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(stored, null, 2) + "\n");
  renameSync(tmp, path);
}

// ---------- striedanie zdrojov (round-robin) ----------

/**
 * Stav striedania žije v súbore vedľa postupu, nie v pamäti: každé `npm run kb` je iný proces
 * a `--vsetky` len opakuje runOnce, takže sa číta aj medzi dávkami v jednom behu. Nie je to na
 * Drive, takže `store.list()` ho nikdy neuvidí (rovnako ako zálohy a logy).
 *
 * Prečo samostatný súbor a nie napr. updatedAt v postupoch: postup sa prepisuje aj z iných dôvodov
 * (značka priveľkej položky, zlúčenie so súbežným behom) a zdroj, ktorý zlyháva, by si podľa
 * timestampu držal poradie navždy. Tento súbor sa posúva vždy, keď si zdroj dávku vzal.
 */
interface StoredRotation {
  /** Názov zdroja, ktorý si dávku vzal naposledy. Ďalšia dávka začína zdrojom za ním. */
  lastSource: string;
  updatedAt: string;
}

/**
 * Chýbajúci súbor = prvý beh, začne sa prvým zdrojom v konfigurácii. Poškodený súbor beh ZASTAVÍ,
 * rovnako ako postup: tichý návrat na prvý zdroj by znamenal, že sa na druhý zdroj nedostane,
 * a nikto by sa o tom nedozvedel. Súbor sa dá bez obáv zmazať, pamätá si iba jeden názov.
 */
function loadRotation(localDir: string): string {
  const path = join(localDir, ROTATION_NAME);
  if (!existsSync(path)) return "";
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`Súbor so striedaním zdrojov ${path} sa nedá prečítať (${msg(e)}); beh zastavujem. Oprav ho alebo zmaž (stratí sa len poradie).`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Súbor so striedaním zdrojov ${path} nie je platný JSON; beh zastavujem. Oprav ho alebo zmaž (stratí sa len poradie).`);
  }
  const o = data as Partial<StoredRotation> | null;
  if (!o || typeof o !== "object" || Array.isArray(o) || typeof o.lastSource !== "string") {
    throw new Error(`Súbor so striedaním zdrojov ${path} nemá tvar {lastSource, updatedAt}; beh zastavujem. Oprav ho alebo zmaž (stratí sa len poradie).`);
  }
  return o.lastSource;
}

/** Atomicky (dočasný súbor + rename), rovnako ako postup: nedopísaný súbor by beh zastavil. */
function saveRotation(localDir: string, source: string, now: string): void {
  const path = join(localDir, ROTATION_NAME);
  const stored: StoredRotation = { lastSource: source, updatedAt: now };
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(stored, null, 2) + "\n");
  renameSync(tmp, path);
}

/**
 * Zdroje preskládané tak, aby prvý bol ten ZA naposledy použitým. Neznámy názov (prvý beh alebo
 * zdroj zmizol z konfigurácie) nechá poradie, aké prišlo. Zdroj bez práce sa iba preskočí —
 * nečaká sa na neho a dávka sa nepromarní.
 */
function rotated(sources: Source[], lastSource: string): Source[] {
  const at = sources.findIndex((s) => s.name === lastSource);
  return at < 0 ? [...sources] : [...sources.slice(at + 1), ...sources.slice(0, at + 1)];
}

// ---------- zámok proti súbežným behom ----------

interface Lock {
  ok: boolean;
  release(): void;
  info: string;
}

export { alive };

function acquireLock(localDir: string, nowMs: number): Lock {
  const path = join(localDir, LOCK_NAME);
  const token = randomBytes(8).toString("hex");
  const body = JSON.stringify({ pid: process.pid, token, startedAt: new Date(nowMs).toISOString() });
  const release = () => {
    try {
      const held = JSON.parse(readFileSync(path, "utf8")) as { token?: string };
      if (held.token === token) rmSync(path, { force: true });
    } catch {
      /* zámok už nie je náš alebo zmizol */
    }
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, body, { flag: "wx" });
      return { ok: true, release, info: "" };
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
    }
    let held: { pid?: number; startedAt?: string } = {};
    try {
      held = JSON.parse(readFileSync(path, "utf8")) as typeof held;
    } catch {
      /* nečitateľný zámok berieme ako pozostatok */
    }
    const age = held.startedAt ? nowMs - Date.parse(held.startedAt) : Number.NaN;
    const stale = !(typeof held.pid === "number" && alive(held.pid)) || (Number.isFinite(age) && age > LOCK_STALE_MS);
    if (!stale) {
      return { ok: false, release: () => {}, info: `pid ${held.pid}, spustený ${held.startedAt ?? "neznámo kedy"}` };
    }
    rmSync(path, { force: true });
  }
  return { ok: false, release: () => {}, info: "zámok sa nepodarilo získať ani po uvoľnení pozostatku" };
}

/**
 * Pozostatky po páde v okne medzi zápisom do dočasného súboru a `rename`: `progress-*.json.tmp-…`
 * a `rotacia.json.tmp-…`. Nič ich nemazalo, takže sa v localDir kopili navždy a pri obhliadke
 * priečinka zavádzali (vyzerá to ako rozbitý postup, pritom je to smeť).
 *
 * Volá sa IBA pod zámkom a maže IBA tento tvar názvu: dočasné súbory píše výlučne tento modul a
 * výlučne so zámkom v ruke, takže čokoľvek také, čo tu leží v tejto chvíli, zostalo po páde.
 * Zlyhanie mazania sa prehliada — je to úklid, nie podmienka behu.
 */
const TMP_LEFTOVER = /\.tmp-\d+-[0-9a-f]+$/;

function removeTmpLeftovers(localDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(localDir);
  } catch {
    return [];
  }
  const gone: string[] = [];
  for (const name of names) {
    if (!TMP_LEFTOVER.test(name)) continue;
    try {
      rmSync(join(localDir, name), { force: true });
      gone.push(name);
    } catch {
      /* ostane, skúsi sa nabudúce */
    }
  }
  return gone;
}

// ---------- počítadlá do zhrnutia ----------

/**
 * Pokusy o prepis so zmenšením pod prah. Riadok vzniká PRED zápisom na Drive, takže neúspešný
 * zápis tu nechá záznam o prepise, ktorý sa nestal — radšej planý poplach než tichý zásah.
 * Hodnota sa číta z rozparsovaného JSON, nie podreťazcom: `reason` píše model a môže doň
 * vložiť text, ktorý vyzerá ako pole belowRatio.
 */
function countShrinkAttempts(localDir: string): number {
  const path = join(localDir, OVERWRITES_LOG);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return 0;
  }
  let n = 0;
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      if ((JSON.parse(line) as { belowRatio?: unknown }).belowRatio === true) n++;
    } catch {
      /* pokazený riadok sa nepočíta */
    }
  }
  return n;
}

interface Counters {
  asked: number;
  skipped: number;
  yielded: number;
}

async function* counted(items: AsyncIterable<Item>, c: Counters): AsyncIterable<Item> {
  for await (const it of items) {
    c.yielded++;
    yield it;
  }
}

// ---------- index tém do promptu ----------

function firstH1(body: string): string {
  const first = body.split("\n", 1)[0] ?? "";
  const m = /^#\s+(.+)$/.exec(first.trim());
  return m ? m[1].trim() : "";
}

async function topicIndex(store: KbStore, log: (s: string) => void): Promise<TopicIndexEntry[]> {
  let paths: string[];
  try {
    paths = await store.list();
  } catch (e) {
    throw new Error(`Zoznam tém znalostnej bázy sa nepodarilo načítať (${msg(e)}); bez neho by model zakladal témy, ktoré už existujú.`);
  }
  const out: TopicIndexEntry[] = [];
  // Profil je odvodenina, nie téma: model ho v zozname nesmie vidieť ani prepisovať.
  for (const path of [...paths].filter((p) => p !== PROFILE_PATH).sort()) {
    let title = "";
    try {
      title = firstH1((await store.get(path)) ?? "");
    } catch (e) {
      log(`Tému ${path} sa nepodarilo prečítať kvôli H1 (${msg(e)}); v zozname bude bez názvu.`);
    }
    out.push({ path, title });
  }
  return out;
}

// ---------- beh claude ----------

/** `writes` = volania kb_write, ktoré neskončili chybou; `calls` = všetky volania. */
interface Counted {
  writes: number;
  calls: number;
  /**
   * Čísla strán, ktoré si model vyžiadal cez kb_read_batch A ktorých výsledok nehlásil chybu.
   * Vyžiadaná strana nestačí: strana mimo rozsahu alebo so zlým argumentom skončí chybou nástroja,
   * model ju nikdy nevidel, a započítať ju by posunulo postup za materiál, ktorý nikto nečítal.
   */
  pagesRead: number[];
  /**
   * Volania kb_read_batch, z ktorých sa číslo strany NEDALO určiť (chýbajúci alebo nečakaný `input`).
   * Jediné takéto volanie zhodí beh: na rozdiel od neznámeho tvaru tool_result (tam neznáme = úspech,
   * aby dobrý beh nebol planý poplach) by tu „neviem“ znamenalo ticho prijať neúplnú prácu.
   */
  pagesUnreadable: number;
}
type ClaudeOutcome =
  | ({ kind: "ok"; reply?: string } & Counted)
  | ({ kind: "limit" } & Counted)
  | ({ kind: "auth" } & Counted)
  | ({ kind: "tools"; detail: string } & Counted)
  | ({ kind: "error"; detail: string } & Counted);

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const cut = (s: string, n = 400): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Zoznam nástrojov z init udalosti: všetko musí byť mcp__kb__*, inak je beh nebezpečný. */
function checkInit(ev: { tools?: unknown; mcp_servers?: unknown }): string {
  const servers = Array.isArray(ev.mcp_servers) ? (ev.mcp_servers as { name?: unknown; status?: unknown }[]) : [];
  const kb = servers.find((s) => s?.name === "kb");
  if (!kb) return "init udalosť vôbec neuvádza MCP server kb; model by nemal ani jeden nástroj a beh by sa tváril ako úspešný.";
  if (String(kb.status).toLowerCase() !== "connected") {
    return `MCP server kb nie je pripojený (stav ${String(kb.status)}); model by nemal ani jeden nástroj a beh by sa tváril ako úspešný.`;
  }
  if (!Array.isArray(ev.tools)) return "init udalosť neuvádza zoznam nástrojov, nedá sa overiť, že model nedostal súborové nástroje.";
  const extra = (ev.tools as unknown[]).filter((t) => typeof t !== "string" || !t.startsWith(KB_TOOL_PREFIX)).map((t) => String(t));
  if (extra.length > 0) return `model dostal nástroje mimo ${KB_TOOL_PREFIX}*: ${cut(extra.join(", "), 200)}`;
  return "";
}

const blocksOf = (ev: { message?: { content?: unknown } }): unknown[] => {
  const content = ev.message?.content;
  return Array.isArray(content) ? content : [];
};

/** Volania kb_write v jednej udalosti asistenta; `id` môže chýbať (potom sa výsledok nedá spárovať). */
function writeCallsIn(ev: { message?: { content?: unknown } }): string[] {
  return blocksOf(ev)
    .filter((c) => {
      const o = c as { type?: unknown; name?: unknown };
      return o?.type === "tool_use" && typeof o.name === "string" && /(^|__)kb_write$/.test(o.name);
    })
    .map((c) => {
      const id = (c as { id?: unknown }).id;
      return typeof id === "string" ? id : "";
    });
}

/**
 * Id volaní, ktorých výsledok VÝSLOVNE hlási chybu.
 *
 * OVERENÉ skutočným behom 8. 12. 2026 (claude -p, stream-json, zamietnutá cesta): zlyhaný
 * výsledok nesie `is_error: true`, úspešný výsledok pole `is_error` NEMÁ vôbec (kľúče sú len
 * `tool_use_id`, `type`, `content`). Degradácia preto drží presne tak, ako bola zamýšľaná:
 * neznámy tvar sa za chybu NEBERIE, takže dobrý beh sa nikdy nezmení na planý poplach o nule
 * zápisov. `isError` je ponechané ako záložná varianta pre prípad zmeny v budúcej verzii.
 */
function failedResultsIn(ev: { message?: { content?: unknown } }): string[] {
  return blocksOf(ev)
    .filter((c) => {
      const o = c as { type?: unknown; is_error?: unknown; isError?: unknown };
      return o?.type === "tool_result" && (o.is_error === true || o.isError === true);
    })
    .map((c) => {
      const id = (c as { tool_use_id?: unknown }).tool_use_id;
      return typeof id === "string" ? id : "";
    })
    .filter((id) => id !== "");
}

/**
 * Volania kb_read_batch v jednej udalosti asistenta: `{ page, id }` pre každé. `page` je `undefined`,
 * keď sa číslo strany určiť nedalo.
 *
 * Chýbajúci `input` nie je to isté ako `input: {}`: prázdny objekt je volanie bez argumentu, ktoré
 * server vyhodnotí ako stranu 1 (readPageArg, tá istá funkcia na oboch stranách), zatiaľ čo úplne
 * chýbajúci `input` je tvar, ktorý nepoznáme — a ten sa za prečítanú stranu nepokladá.
 */
function readBatchCallsIn(ev: { message?: { content?: unknown } }): { page?: number; id: string }[] {
  return blocksOf(ev)
    .filter((c) => {
      const o = c as { type?: unknown; name?: unknown };
      return o?.type === "tool_use" && typeof o.name === "string" && /(^|__)kb_read_batch$/.test(o.name);
    })
    .map((c) => {
      const o = c as { id?: unknown; input?: unknown };
      const id = typeof o.id === "string" ? o.id : "";
      const input = o.input;
      if (input === undefined || input === null || typeof input !== "object" || Array.isArray(input)) return { id };
      const parsed = readPageArg((input as Record<string, unknown>).page);
      return parsed.ok ? { page: parsed.page, id } : { id };
    });
}

/** Strany 1..`total`, ktoré v `read` nie sú. Vzostupne, bez duplicít. */
function missingPages(total: number, read: readonly number[]): number[] {
  const seen = new Set(read);
  const out: number[] = [];
  for (let p = 1; p <= total; p++) if (!seen.has(p)) out.push(p);
  return out;
}

function runClaude(deps: KbBatchDeps, prompt: string, batchFile: string): Promise<ClaudeOutcome> {
  const spawnFn = deps.spawn ?? (nodeSpawn as unknown as SpawnFn);
  const timeoutMs = deps.timeoutMs ?? KB_TIMEOUT_MS;
  return new Promise<ClaudeOutcome>((resolve) => {
    const args = [
      ...buildLockedClaudeArgs({ mcpConfigPath: resolvePath(deps.repoRoot, "mac", "kb-mcp.json"), allowedMcp: KB_ALLOWED_MCP }),
      // Bez stream-json by sa init udalosť nedala prečítať a kontrola nástrojov by neexistovala.
      "--output-format",
      "stream-json",
      "--verbose",
      "--",
      prompt,
    ];
    // Mac beží pod predplatným: API kľúč v prostredí by znamenal platbu za tokeny.
    const env: NodeJS.ProcessEnv = { ...process.env, KB_BATCH_FILE: batchFile };
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;

    let settled = false;
    // Volania kb_write v poradí (id alebo prázdny reťazec) a id tých, ktorých výsledok hlási chybu.
    const writeIds: string[] = [];
    const failed = new Set<string>();
    // Vyžiadané strany a ich id volania; prečítané sú tie, ktorých výsledok nehlásil chybu.
    const pageCalls: { page?: number; id: string }[] = [];
    const tally = (): Counted => ({
      calls: writeIds.length,
      writes: writeIds.filter((id) => !failed.has(id)).length,
      pagesRead: pageCalls.filter((c) => c.page !== undefined && !failed.has(c.id)).map((c) => c.page as number),
      pagesUnreadable: pageCalls.filter((c) => c.page === undefined).length,
    });
    let sawInit = false;
    let abort = "";
    let out = "";
    let err = "";
    let resultText = "";
    let buf = "";
    let timer: NodeJS.Timeout | undefined;

    const finish = (o: ClaudeOutcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(o);
    };

    let child: ChildLike;
    try {
      child = spawnFn("claude", args, { cwd: deps.repoRoot, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      finish({ kind: "error", writes: 0, calls: 0, pagesRead: [], pagesUnreadable: 0, detail: `claude sa nepodarilo spustiť: ${msg(e)}` });
      return;
    }

    const kill = () => {
      if (typeof child.pid === "number" && child.pid > 1) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          /* skupina už neexistuje */
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        /* už skončil */
      }
    };

    const handle = (line: string) => {
      if (line.trim() === "") return;
      let ev: { type?: unknown; subtype?: unknown } & Record<string, unknown>;
      try {
        ev = JSON.parse(line) as typeof ev;
      } catch {
        return; // riadok, ktorý nie je udalosť (hláška nástroja a pod.)
      }
      if (ev.type === "system" && ev.subtype === "init") {
        sawInit = true;
        const problem = checkInit(ev as { tools?: unknown; mcp_servers?: unknown });
        if (problem) {
          abort = problem;
          kill();
        }
        return;
      }
      const withContent = ev as { message?: { content?: unknown } };
      if (ev.type === "assistant") {
        writeIds.push(...writeCallsIn(withContent));
        pageCalls.push(...readBatchCallsIn(withContent));
      }
      // Výsledky nástrojov prichádzajú v udalosti typu user; hľadáme ich v každej udalosti s obsahom.
      for (const id of failedResultsIn(withContent)) failed.add(id);
      if (ev.type === "result" && typeof ev.result === "string") resultText = append(resultText, ev.result);
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: Buffer | string) => {
      const chunk = d.toString();
      out = append(out, chunk);
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
      if (buf.length > MAX_LINE) buf = ""; // nekonečný riadok sa zahodí
    });
    child.stderr?.on("data", (d: Buffer | string) => (err = append(err, d.toString())));

    timer = setTimeout(() => {
      finish({
        ...tally(),
        kind: "error",
        detail: `claude nedokončil dávku do ${Math.round(timeoutMs / 60_000)} minút, proces bol ukončený.`,
      });
      kill();
    }, timeoutMs);

    child.on("error", (e) => finish({ ...tally(), kind: "error", detail: `claude sa nepodarilo spustiť: ${e.message}` }));

    child.on("close", (code) => {
      if (buf.trim() !== "") handle(buf);
      if (abort) {
        finish({ ...tally(), kind: "tools", detail: abort });
        return;
      }
      // `out` je zastropované na 64 kB, ale pri stream-json je hláška až v poslednej udalosti:
      // preto sa text výsledku drží osobitne a kontroluje sa tiež.
      if (err.includes(AUTH_EXPIRED_MARKER) || (code !== 0 && (out.includes(AUTH_EXPIRED_MARKER) || resultText.includes(AUTH_EXPIRED_MARKER)))) {
        finish({ ...tally(), kind: "auth" });
        return;
      }
      // Limit sa berie iba pri nenulovom exite: pri exite 0 je to odpoveď modelu, ktorá o limite len hovorí.
      if (code !== 0 && (LIMIT_MARKER.test(err) || LIMIT_MARKER.test(out) || LIMIT_MARKER.test(resultText))) {
        finish({ ...tally(), kind: "limit" });
        return;
      }
      if (!sawInit) {
        const text = [err.trim(), resultText.trim()].filter(Boolean).join(" | ") || "bez výstupu";
        finish({
          ...tally(),
          kind: "error",
          detail: `claude nevypísal init udalosť, takže sa nedá overiť, aké nástroje model dostal: ${cut(text)}`,
        });
        return;
      }
      if (code !== 0) {
        const text = [err.trim(), resultText.trim()].filter(Boolean).join(" | ") || "bez výstupu";
        finish({ ...tally(), kind: "error", detail: `claude skončil s kódom ${code}: ${cut(text)}` });
        return;
      }
      finish({ ...tally(), kind: "ok", reply: resultText.trim() || undefined });
    });
  });
}

// ---------- zhrnutie ----------

/**
 * Veta ukončená bodkou. Hlášky sa v zhrnutí lepia za sebou a detail behu raz bodku má („proces bol
 * ukončený.") a raz nie („model dostal nástroje mimo mcp__kb__*: Read"), takže vznikalo
 * „… ukončený. — dávka 2 položiek ostáva nespracovaná." alebo veta zlepená bez bodky.
 */
function sentence(s: string): string {
  const t = s.trim();
  return t === "" ? "" : /[.!?…]$/.test(t) ? t : `${t}.`;
}

/** Slovenské skloňovanie počítaného výrazu: 1 / 2-4 / 5 a viac. Zhrnutie sa číta aj nahlas. */
function plural(n: number, one: string, few: string, many: string): string {
  return `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
}

function tail(localDir: string, run: number, total: number, dropped: number): string {
  const parts = [
    `Pokusy o prepis so zmenšením pod ${SHRINK_PCT} %: ${run} v tomto behu, ${total} celkovo (${join(localDir, OVERWRITES_LOG)}).`,
  ];
  if (dropped > 0) {
    parts.push(
      `Položiek zahodených po stiahnutí (prázdne telo alebo nález tajomstva): ${dropped}. ` +
        "Do postupu sa nedostanú, takže sa stiahnu aj pri ďalšom behu.",
    );
  }
  return parts.join(" ");
}

// ---------- spúšťač ----------

export function makeKbBatch(deps: KbBatchDeps): { runOnce(maxChars: number): Promise<BatchRunResult> } {
  const log = deps.log ?? ((line: string) => console.error(line));

  return {
    async runOnce(maxChars: number): Promise<BatchRunResult> {
      // Vynútene absolútna cesta: relatívny localDir by sa v súbore s dávkou vyhodnotil voči cwd
      // servera, nie voči nám, a zálohy aj overwrites.log by vznikli inde, než ich tu čítame.
      const localDir = resolvePath(deps.localDir);
      mkdirSync(localDir, { recursive: true });
      const shrinkBefore = countShrinkAttempts(localDir);
      const base = { writes: 0, writeCalls: 0, shrinkAttempts: 0, shrinkAttemptsTotal: shrinkBefore, droppedAfterGet: 0, pages: 0, pagesMissing: [] as number[] };

      const lock = acquireLock(localDir, deps.now());
      if (!lock.ok) {
        return {
          ...base,
          ok: false,
          processed: 0,
          note: `Iný beh dávky už beží (${lock.info}). Tento beh nespúšťam, aby si dva navzájom neprepísali postup. ${tail(localDir, 0, shrinkBefore, 0)}`,
        };
      }

      try {
        const leftovers = removeTmpLeftovers(localDir);
        if (leftovers.length > 0) {
          log(`Uklidil som ${plural(leftovers.length, "pozostatok", "pozostatky", "pozostatkov")} po spadnutom behu: ${leftovers.join(", ")}.`);
        }
        const index = await topicIndex(deps.store, log);

        // Striedanie: začína sa zdrojom ZA naposledy použitým (stav je na disku, takže platí aj
        // medzi procesmi a medzi dávkami pri --vsetky). Poškodený súbor beh zastaví.
        const lastSource = loadRotation(localDir);
        // Postup je per zdroj, id sa nemiešajú.
        let chosen: { source: Source; progress: Progress; batch: Item[]; dropped: number } | undefined;
        /** Zdroje, ktoré sa v tomto behu nedali prečítať. Beh na nich neskončí, len to povie. */
        const unreadable: string[] = [];
        for (const source of rotated(deps.sources, lastSource)) {
          const progress = loadProgress(localDir, source.name); // poškodený postup beh zastaví
          const done = new Set(progress.done); // raz, nie includes na položku (korpus má desaťtisíce id)
          const c: Counters = { asked: 0, skipped: 0, yielded: 0 };
          const skip = (id: string) => {
            c.asked++;
            const s = done.has(id);
            if (s) c.skipped++;
            return s;
          };
          let batch: Item[];
          try {
            // skip je iba optimalizácia (zdroj nemusí ťahať, čo už vieme); správnosť drží filter v nextBatch.
            batch = await nextBatch(counted(source.list(skip), c), progress, maxChars);
          } catch (e) {
            // Nečitateľný zdroj NESMIE zastaviť celý beh: skúsi sa ďalší v poradí a dávka prejde
            // z neho. Keby sa tu vrátilo, zdroj by si navyše držal poradie (saveRotation je nižšie)
            // a druhý zdroj by sa už nikdy nedostal na rad — pri novom Gmail scope je 403 alebo
            // trvalá 429 najpravdepodobnejšie zlyhanie prvého ostrého behu.
            unreadable.push(`${source.name} (${msg(e)})`);
            base.droppedAfterGet += Math.max(0, c.asked - c.skipped - c.yielded);
            continue;
          }
          // Stiahnuté a zahodené položky (prázdne telo, tajomstvo) sa nikde nezapamätajú.
          const dropped = Math.max(0, c.asked - c.skipped - c.yielded);
          if (batch.length > 0) {
            chosen = { source, progress, batch, dropped };
            break;
          }
          if (dropped > 0) base.droppedAfterGet += dropped;
        }

        // Nečitateľný zdroj sa hlási v každom behu, aj keď dávka z druhého zdroja prešla.
        const readFail =
          unreadable.length > 0
            ? ` Pri čítaní zlyhal zdroj ${unreadable.join(", ")}: jeho postup sa nezmenil a pri ďalšom behu sa skúsi znova.`
            : "";

        if (!chosen) {
          if (unreadable.length > 0) {
            return {
              ...base,
              ok: false,
              processed: 0,
              ...(unreadable.length === 1 ? { source: unreadable[0].split(" (")[0] } : {}),
              note:
                `Nespracovalo sa nič: žiadny zdroj nedal dávku.${readFail} ` +
                `Spusti dávku znova, beh pokračuje tam, kde skončil. ${tail(localDir, 0, shrinkBefore, base.droppedAfterGet)}`,
            };
          }
          const names = deps.sources.map((s) => s.name).join(", ") || "žiadne";
          return {
            ...base,
            ok: true,
            processed: 0,
            note: `Niet čo spracovať: všetky položky zdrojov (${names}) sú už v postupe. Nič sa nezapisovalo. ${tail(localDir, 0, shrinkBefore, base.droppedAfterGet)}`,
          };
        }

        const { source, progress, batch } = chosen;
        // Striedanie sa posúva, len čo si zdroj dávku vzal — teda aj keď beh potom zlyhá. Inak by
        // zdroj, ktorý opakovane padá (vyčerpaný limit, 429), držal poradie a druhý by nikdy neprišiel.
        saveRotation(localDir, source.name, new Date(deps.now()).toISOString());
        const dropped = base.droppedAfterGet + chosen.dropped;
        const chars = batch.reduce((n, i) => n + i.text.length, 0);
        // Položka nad strop dávky sa vracia stále prvá a sama; bez poistky by zablokovala všetko za
        // sebou navždy. Odkedy sa položky podávajú po častiach, NIE JE to poistka na veľkosť (doručiť
        // sa dá každá položka) — je to poistka na položku, z ktorej model po prečítaní nenapíše nič:
        // napr. 2 miliónov znakov dlhý prepis, ktorý nevojde do kontextu ani do KB_TIMEOUT_MS.
        // Prah preto ostáva na maxChars a NEznižuje sa na PAGE_CHARS: nižší prah by rozšíril okno,
        // v ktorom sa položka označí za hotovú bez jediného zápisu, a práve to je tichá strata.
        const oversized = batch.length === 1 && batch[0].text.length > maxChars ? batch[0] : undefined;
        // Rovnaké delenie, aké urobí server (paginateBatch je spoločná funkcia): model sa tak
        // z promptu dozvie počet strán dopredu a runner vie, koľko strán má po behu vidieť.
        const pageCount = paginateBatch(batch).length;

        const batchFile = join(localDir, BATCH_NAME);
        // localDir sa píše výslovne a absolútne: inak by si server vzal vlastné predvolené
        // a zálohy aj overwrites.log by vznikali inde, než ich tu čítame.
        writeFileSync(batchFile, JSON.stringify({ subject: deps.subject, localDir, items: batch }));

        let outcome: ClaudeOutcome;
        try {
          outcome = await runClaude(deps, distillPrompt(batch.length, index, pageCount), batchFile);
        } finally {
          rmSync(batchFile, { force: true }); // materiál neostáva ležať na disku
        }

        const shrinkTotal = countShrinkAttempts(localDir);
        // Koľko strán mal model prečítať (pageCount je spoločné so serverom), a ktoré chýbajú.
        const pagesMissing = missingPages(pageCount, outcome.pagesRead);
        const nums = {
          writes: outcome.writes,
          writeCalls: outcome.calls,
          shrinkAttempts: Math.max(0, shrinkTotal - shrinkBefore),
          shrinkAttemptsTotal: shrinkTotal,
          droppedAfterGet: dropped,
          pages: pageCount,
          pagesMissing,
        };
        /**
         * Neprázdne = model nečítal celú dávku a beh je zlyhanie, aj keď claude skončil kódom 0 a
         * niečo zapísal. Toto je tá tichá strata, ktorú stránkovanie prináša: postup sa ukladá za
         * CELÚ dávku, takže by sa neprečítané položky označili za hotové a už nikdy sa nespracovali.
         */
        const pageProblem =
          outcome.pagesUnreadable > 0
            ? `pri ${plural(outcome.pagesUnreadable, "volaní", "volaniach", "volaniach")} kb_read_batch sa nedalo zistiť, ` +
              "akú stranu si model vyžiadal (nečakaný tvar udalosti), takže sa nedá overiť, že prečítal celú dávku"
            : pagesMissing.length > 0
              ? `z ${pageCount} strán dávky ${pagesMissing.length === 1 ? "ostala neprečítaná strana" : "ostali neprečítané strany"} ${pagesMissing.join(", ")}`
              : "";
        // Témy sa zmenili už pri prvom úspešnom zápise (aj keď beh potom spadol), takže profil
        // sa obnovuje podľa zápisov, nie podľa výsledku behu. Jeho zlyhanie dávku nepokazí.
        let profileNote = "";
        if (outcome.writes > 0) {
          try {
            const p = await refreshProfile(deps.store);
            profileNote = p.written
              ? ` Profil obnovený (${p.chars} znakov, ${p.topics} tém${p.truncated ? `; SKRÁTENÝ na strop, vynechaných ${p.cutClaims} tvrdení${p.omittedTopics.length ? `, bez tvrdení ostali témy: ${p.omittedTopics.join(", ")}` : ""}` : ""}).`
              : " Profil sa nezostavil (v KB nie sú témy s tvrdeniami).";
          } catch (e) {
            profileNote = ` Profil sa nepodarilo obnoviť (${msg(e)}); ostáva predošlý.`;
          }
        }
        // Položka väčšia než strana sa podáva po častiach (paginateBatch), takže strán je viac než
        // položiek a model musí prečítať aj prostredné časti. Nič sa neskracuje, ale v zhrnutí to
        // má byť vidieť: vysvetľuje to počet strán aj to, prečo beh trval dlhšie.
        const overPage = batch.filter((i) => i.text.length > PAGE_CHARS);
        const biggest = overPage.reduce((a, b) => (b.text.length > a.text.length ? b : a), overPage[0]);
        const pageWarn =
          overPage.length > 0
            ? ` Položiek väčších než jedna strana (${PAGE_CHARS} znakov) je v dávke ${overPage.length}; najväčšia je ${biggest.id} ` +
              `s ${biggest.text.length} znakmi, teda ${Math.ceil(biggest.text.length / PAGE_CHARS)} častí. Podávajú sa modelu po ` +
              "častiach (nič sa neskracuje) a každá časť má vlastnú stranu, ktorú musí prečítať."
            : "";
        const suffix = tail(localDir, nums.shrinkAttempts, shrinkTotal, dropped) + profileNote + readFail + pageWarn;
        const stamp = new Date(deps.now()).toISOString();
        const where = `dávka ${batch.length} položiek (${chars} znakov) zo zdroja ${source.name}`;
        const whereCap = where[0].toUpperCase() + where.slice(1);
        // Volanie, ktorého výsledok hlásil chybu, sa nepočíta ako zápis; rozdiel treba povedať.
        const failedCalls = outcome.calls - outcome.writes;
        const failedNote =
          failedCalls > 0
            ? ` Z toho ${plural(failedCalls, "volanie skončilo", "volania skončili", "volaní skončilo")} chybou nástroja (do KB sa nedostali).`
            : "";
        // Počítajú sa ZÁPISY, nie témy: z udalostí stream-json sa cesta nečíta, takže dva zápisy do
        // tej istej témy vyzerali ako dve témy. Vedľa je aj počet volaní, ale „2 témy" bolo nepravdivé.
        const wrote = (n: number) => plural(n, "zápis témy", "zápisy tém", "zápisov tém");

        if (outcome.kind === "ok" && outcome.writes > 0 && pageProblem === "") {
          // Až teraz: zápisy do KB dobehli (proces skončil), postup ide na disk ako posledný.
          saveProgress(localDir, source.name, markDone(progress, batch, stamp), log);
          return {
            ...nums,
            ok: true,
            processed: batch.length,
            source: source.name,
            note:
              `Hotovo: spracovaná ${where}, model úspešne dokončil ${wrote(outcome.writes)} (volaní kb_write: ${outcome.calls}).${failedNote} ` +
              `Postup uložený (celá dávka naraz, nie po položkách; strán dávky ${pageCount}, všetky prečítané). ${suffix}`,
          };
        }

        /**
         * Model prečítal celú dávku a kb_write nezavolal ani raz: rozhodol sa, že v nej nie je nič,
         * čo by v témach už nebolo. To je legitímny výsledok, nie porucha — pôvodná poistka ho za
         * poruchu brala a 8. 12. 2026 na ňom zastavila nočný beh po dvoch hodinách zo siedmich.
         *
         * Hranica je čítanie, a nie je to formalita: pageProblem !== "" (neprečítaná strana alebo
         * nerozpoznané volanie) ide ďalej ako zlyhanie, rovnako ako volania kb_write, ktoré skončili
         * chybou nástroja — tie sú výpadok Drive, teda tiež rozhodnutie nástroja, nie modelu.
         *
         * Postup sa posúva, takže dávka sa nebude vracať donekonečna. Aby to nebola tichá strata,
         * id položiek aj odpoveď modelu idú do prazdne.log: keby sa ukázalo, že model niečo
         * prehliadol, dajú sa presne tie položky pustiť znova.
         */
        if (outcome.kind === "ok" && outcome.calls === 0 && pageProblem === "") {
          appendFileSync(
            join(localDir, EMPTY_LOG),
            JSON.stringify({
              ts: stamp,
              source: source.name,
              ids: batch.map((i) => i.id),
              chars,
              pages: pageCount,
              reply: cut(outcome.reply ?? "", 2000),
            }) + "\n",
          );
          saveProgress(localDir, source.name, markDone(progress, batch, stamp), log);
          return {
            ...nums,
            ok: true,
            empty: true,
            processed: batch.length,
            source: source.name,
            note:
              `Hotovo bez zápisu: prečítaná ${where}, ale model z nej nenapísal nič — podľa neho v témach ` +
              `už všetko je. Postup uložený (strán dávky ${pageCount}, všetky prečítané), takže sa dávka nebude ` +
              `opakovať; položky aj odpoveď modelu sú v ${join(localDir, EMPTY_LOG)}, odkiaľ sa dajú pustiť znova.` +
              `${outcome.reply ? ` Model odpovedal: ${cut(outcome.reply, 600)}` : ""} ${suffix}`,
          };
        }

        // Neúspech: postup sa neposúva, dávka sa zopakuje. Prepis témy je idempotentný, takže
        // čiastočné zápisy sa pri opakovaní prepíšu, nezdvoja.
        // Keď zlyhali VŠETKY volania, hlava to už hovorí celou vetou: failedNote by to povedal
        // druhýkrát a inými slovami („nepribudlo nič" vs „do KB sa nedostali").
        const partial =
          outcome.writes > 0
            ? ` Model medzitým úspešne dokončil ${wrote(outcome.writes)}; tie zápisy v KB ostávajú a pri opakovaní dávky sa prepíšu.${failedNote}`
            : "";
        let head: string;
        if (outcome.kind === "limit") head = `Vyčerpaný limit predplatného: ${where} sa nezapísala do postupu a zopakuje sa pri ďalšom behu.`;
        else if (outcome.kind === "auth") head = `Prihlásenie do claude vypršalo (OAuth). Prihlás sa a spusti dávku znova; ${where} sa zopakuje.`;
        else if (outcome.kind === "tools") {
          head =
            `Beh zastavený kvôli nástrojom: ${sentence(outcome.detail)} Postup sa nezmenil. Ďalší krok: skontroluj mac/kb-mcp.json ` +
            "(cesta k serveru sa vyhodnocuje voči koreňu repa) a verziu claude príkazom claude --version; " +
            "server sa dá vyskúšať aj samostatne cez npx tsx mac/kb-mcp-server.ts s premennou KB_BATCH_FILE.";
        } else if (outcome.kind === "ok" && outcome.writes > 0) {
          // Sem sa dostane iba beh s neprečítanou stranou: ok + zápisy bez pageProblem je úspech vyššie.
          // Berie sa rovnako vážne ako nula zápisov — hlásené zlyhanie, nie varovanie pri úspechu.
          head =
            `Zlyhanie: model dávku neprečítal celú — ${pageProblem}. Postup sa preto neposunul a ${where} ostáva ` +
            "nespracovaná. Keby sa posunul, neprečítané položky by boli označené za hotové a už nikdy by sa nespracovali. " +
            "Ak sa to opakuje, skontroluj v prompte pokyn čítať všetky strany (lib/kb/distill-prompt.ts, §2).";
        } else if (outcome.kind === "ok") {
          head =
            outcome.calls > 0
              ? `Zlyhanie: model volal kb_write ${outcome.calls}-krát, ale každé volanie skončilo chybou nástroja — do znalostnej bázy nepribudlo nič. ${whereCap} ostáva nespracovaná.`
              : `Zlyhanie: claude skončil úspešne, ale nezavolal kb_write ani raz — do znalostnej bázy nepribudlo nič. ${whereCap} ostáva nespracovaná.${
                  outcome.kind === "ok" && outcome.reply ? ` Model namiesto zápisu odpovedal: ${cut(outcome.reply, 600)}` : ""
                }${pageProblem ? ` Navyše ${pageProblem}.` : ""}`;
        } else head = `Zlyhanie behu: ${sentence(outcome.detail)} ${whereCap} ostáva nespracovaná.`;

        // Jediná výnimka z pravidla, že pri neúspechu sa postup neposúva: položka väčšia než maxChars,
        // ktorá sama o sebe nezbehla. Bez tohto by sa vracala donekonečna a nič ďalšie by neprešlo.
        // Čo táto vetva pokrýva DNES: položku, ktorú model ani neprečítal celú (strany ostali
        // nevyžiadané) a nič z nej nenapísal. Prečítaná položka bez zápisu sem už nedojde — to je
        // rozhodnutie modelu a vybavuje ho úspešná vetva vyššie, so záznamom v prazdne.log.
        // Áno, označiť neprečítanú položku za hotovú je strata; alternatíva je, že 2 milióny znakov
        // dlhý prepis navždy zablokuje všetko za sebou. Preto ide do oversized.log s dôvodom.
        // Iba pri kind "ok" BEZ JEDINÉHO volania kb_write. Keď kb_write volal a volania skončili
        // chybou nástroja, je to výpadok Drive, nie vlastnosť položky — označiť ju za hotovú by ju
        // pri jednom zlyhaní Drive stratilo navždy. Pri limite, vypršanom prihlásení, zastavení na
        // nástrojoch ani pri chybe behu (claude sa nepodarilo spustiť, časový limit) NIE — tie
        // s obsahom položky nesúvisia a model ju často ani nevidel.
        let marker = "";
        if (oversized && outcome.kind === "ok" && outcome.calls === 0) {
          appendFileSync(
            join(localDir, OVERSIZED_LOG),
            JSON.stringify({
              ts: stamp,
              id: oversized.id,
              source: source.name,
              chars: oversized.text.length,
              maxChars,
              why: pageProblem ? `beh bez volania kb_write a ${pageProblem}` : "beh bez volania kb_write",
            }) + "\n",
          );
          saveProgress(localDir, source.name, markDone(progress, [oversized], stamp), log);
          marker =
            ` Položka ${oversized.id} je väčšia (${oversized.text.length} znakov) než strop dávky (${maxChars}) a sama nezbehla: ` +
            `označil som ju za hotovú a zapísal do ${join(localDir, OVERSIZED_LOG)}, inak by blokovala všetko ďalšie.`;
        } else if (oversized) {
          // Inak by sa zhrnutie nedalo odlíšiť od bežného výpadku, ktorý sa sám prejde pri ďalšom behu.
          marker =
            ` POZOR, zdroj je zablokovaný: položka ${oversized.id} (${oversized.text.length} znakov) je väčšia než strop dávky ` +
            `(${maxChars}), vracia sa ako prvá a za ňou neprejde nič, kým neprejde ona. Za hotovú ju označím iba vtedy, keď ` +
            "model dobehne úspešne a kb_write nezavolá ani raz; tento beh taký nebol, takže sa to samo neprejde.";
        }

        return { ...nums, ok: false, processed: 0, source: source.name, note: `${head}${partial}${marker} ${suffix}` };
      } finally {
        lock.release();
      }
    },
  };
}

// ---------- spustenie z príkazového riadku ----------

/**
 * Predvolený strop na dávku v znakoch (cca 15 tisíc tokenov materiálu): presne štyri strany po
 * PAGE_CHARS. Prepíše sa cez KB_MAX_CHARS.
 *
 * Prečo ostáva veľký: výsledok kb_read_batch už nie je celá dávka, ale jedna strana (15 000 znakov,
 * nameraná hranica inline limitu Claude Code), takže veľkosť dávky už s tým limitom nesúvisí.
 * Znížiť strop na 15 000 by znamenalo pri korpuse ~10 000 položiek asi 1 250 volaní `claude` namiesto
 * ~300, každé s rovnako veľkým promptom (11 kB) — štvornásobok nákladu predplatného za ten istý
 * materiál. Zväčšovať nad 60 000 nemá zmysel: dávka musí prejsť v jednom behu modelu do KB_TIMEOUT_MS
 * a model musí udržať všetky strany v kontexte naraz.
 */
export const DEFAULT_MAX_CHARS = 60_000;

/**
 * Koľko prečítaných dávok bez jediného zápisu za sebou beh ešte znesie. Päť preto, že na konci
 * korpusu je zhrnutie témy často naozaj hotové a jedna-dve prázdne dávky sú normálne; päť v rade
 * však pri dvoch striedajúcich sa zdrojoch znamená, že nezapisuje ani jeden — teda prompt alebo
 * server, nie materiál.
 */
export const DEFAULT_EMPTY_LIMIT = 5;

function envNumber(raw: string | undefined, fallback: number): number {
  const n = Number((raw ?? "").trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Zdroje sú zásuvné a konfigurácia je údaj, nie kód: čo je v prostredí, to sa zapojí. */
function buildSources(env: NodeJS.ProcessEnv, subject: string): Source[] {
  const sources: Source[] = [];
  const dir = env.KB_TRANSCRIPTS_DIR || join(homedir(), ".claude", "projects");
  if (existsSync(dir)) sources.push(transcriptSource(dir));
  const accountKey = (env.KB_MAIL_ACCOUNT || "").trim();
  if (accountKey) {
    const account = parseAccounts(env.MAIL_ACCOUNTS || "").find((a) => a.key === accountKey);
    if (!account) throw new Error(`Účet ${accountKey} z KB_MAIL_ACCOUNT nie je v MAIL_ACCOUNTS.`);
    const cfg = loadCloudConfig({ ...env, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY || "nepouziva-sa-na-macu" });
    sources.push(
      sentMailSource(account, {
        saKey: cfg.googleSaKey,
        oauthClientId: cfg.oauthClientId,
        oauthClientSecret: cfg.oauthClientSecret,
        oauthRefreshToken: cfg.oauthRefreshToken,
      }),
    );
  }
  if (sources.length === 0) {
    throw new Error(`Niet z čoho čítať: nastav KB_TRANSCRIPTS_DIR (teraz ${dir}) alebo KB_MAIL_ACCOUNT pre identitu ${subject}.`);
  }
  return sources;
}

async function main(): Promise<void> {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const envPath = join(repoRoot, ".env");
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  const env = process.env;
  const subject = (env.KB_SUBJECT || "").trim();
  if (!subject) throw new Error("Nastav KB_SUBJECT na e-mail identity, ktorej znalostná báza patrí.");
  const cfg = loadCloudConfig({ ...env, ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY || "nepouziva-sa-na-macu" });
  const store = driveStore(subject, {
    saKey: cfg.googleSaKey,
    oauthClientId: cfg.oauthClientId,
    oauthClientSecret: cfg.oauthClientSecret,
    oauthRefreshToken: cfg.oauthRefreshToken,
  });
  const batch = makeKbBatch({
    sources: buildSources(env, subject),
    store,
    now: () => Date.now(),
    subject,
    repoRoot,
    localDir: env.KB_LOCAL_DIR || defaultLocalDir(),
  });
  const maxChars = envNumber(env.KB_MAX_CHARS, DEFAULT_MAX_CHARS);
  // Jedna dávka na spustenie; s --vsetky ide dávka za dávkou, kým je čo robiť. Ani jedno sa
  // nespúšťa samo: beh začína a končí týmto príkazom.
  const all = process.argv.slice(2).includes("--vsetky");
  const failed = await runBatchLoop({
    runOnce: () => batch.runOnce(maxChars),
    log: (s) => console.log(s),
    all,
    // Prázdna dávka (prečítaná, bez zápisu) je v poriadku. Keď je taká každá, nie je to vyčerpaný
    // korpus, ale pokazený prompt alebo server — a beh by inak mlčky prešiel celý korpus bez zápisu.
    breaker: createEmptyBreaker(envNumber(env.KB_EMPTY_LIMIT, DEFAULT_EMPTY_LIMIT)),
  });
  if (failed) process.exitCode = 1;
}

/**
 * Smyčka behu, oddelená od main() preto, aby sa dala otestovať: práve tu sa rozhoduje, kedy beh
 * pokračuje a kedy nie, a to je mechanizmus, ktorý v tomto projekte opakovane hlásil úspech
 * a nerobil nič. Vracia, či beh skončil zlyhaním.
 */
export async function runBatchLoop(deps: {
  runOnce: () => Promise<BatchRunResult>;
  log: (s: string) => void;
  all: boolean;
  breaker: { seen(empty: boolean): boolean; readonly count: number };
}): Promise<boolean> {
  for (;;) {
    const r = await deps.runOnce();
    deps.log(r.note);
    if (deps.breaker.seen(r.ok && r.empty === true)) {
      deps.log(
        `Beh zastavený: ${deps.breaker.count} dávok za sebou prešlo bez jediného zápisu. Postup sa posunul (tie dávky sú ` +
          "v prazdne.log), ale toľko prázdnych dávok v rade znamená skôr pokazený prompt alebo kb server než " +
          "vyčerpaný korpus. Skontroluj lib/kb/distill-prompt.ts a mac/kb-mcp.json a spusti dávku znova.",
      );
      return true;
    }
    if (!deps.all || !r.ok || r.processed === 0) return !r.ok;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(msg(e));
    process.exit(1);
  });
}
