// Kompaktný profil: krátky text, ktorý ide s každou cloudovou požiadavkou, aby hlasový asistent
// vedel, s kým hovorí. Stojí peniaze pri KAŽDEJ požiadavke, preto je PROFILE_MAX_CHARS tvrdý
// strop, nie cieľ: nič sa nedopĺňa na plnú dĺžku a profil, ktorý sa zmestí, ostáva krátky.
//
// Profil je odvodenina tém (zostavuje ho refreshProfile po dávke), nie ručne písaný text.
import { titleLine } from "./title.js";
import type { KbStore } from "./store/drive.js";

export const PROFILE_MAX_CHARS = 6000;

/**
 * Názov súboru profilu v tom istom plochom priečinku ako témy. Úmyselne nie je to plausibilné
 * meno témy (profil.md by si model vybral sám): je VYHRADENÝ, model ho cez kb_write/kb_read
 * nedosiahne (mac/kb-mcp-server.ts), zapisuje ho iba refreshProfile cez úložisko.
 */
export const PROFILE_PATH = "kompaktny-profil.md";

const HEADER =
  "# Profil používateľa\nZhrnutie z jeho vlastných materiálov. V hranatých zátvorkách je istota tvrdenia a roky, z ktorých pochádza. " +
  "Slabé stopy sú vynechané; úplné znenie je v témach.";
const TRUNCATION_NOTE = "_Profil je skrátený: niektoré tvrdenia alebo témy sa nezmestili a sú vynechané; o nich viem len to, čo je v obsahu._";

export interface ProfileSection {
  topic: string;
  markdown: string;
}

/** Riadky sa krátia po celých riadkoch (riadok = jedno tvrdenie), nikdy uprostred vety. */
function renderSection(s: ProfileSection): string {
  const title = titleLine(s.topic) || "Bez názvu";
  return `## ${title}\n${s.markdown.trim()}`;
}

/**
 * Zloží profil. Poradie sekcií na vstupe JE poradie dôležitosti a určuje ho volajúci; pri
 * prekročení stropu sa sekcie odoberajú od konca zoznamu, celé. Ak sa nezmestí ani prvá, orezá sa
 * po riadkoch (prázdny profil by bol horší než čiastočný). Výstup závisí iba od vstupu.
 */
export function buildProfile(
  sections: ProfileSection[],
  maxChars: number = PROFILE_MAX_CHARS,
): { text: string; truncated: boolean } {
  const rendered = sections.filter((s) => s.markdown.trim() !== "").map(renderSection);
  if (rendered.length === 0) return { text: "", truncated: false };

  const full = [HEADER, ...rendered].join("\n\n");
  if (full.length <= maxChars) return { text: full, truncated: false };

  const room = maxChars - TRUNCATION_NOTE.length - 2;
  const kept: string[] = [HEADER];
  let len = HEADER.length;
  for (const r of rendered) {
    const add = r.length + 2;
    if (len + add > room) break;
    kept.push(r);
    len += add;
  }
  if (kept.length === 1) {
    // Prvá sekcia sama presahuje strop: nechaj z nej toľko celých riadkov, koľko sa zmestí.
    const lines = rendered[0].split("\n");
    let acc = lines[0];
    if (len + 2 + acc.length <= room) {
      for (const line of lines.slice(1)) {
        if (len + 2 + acc.length + 1 + line.length > room) break;
        acc += `\n${line}`;
      }
      kept.push(acc);
    }
  }
  const text = [...kept, TRUNCATION_NOTE].join("\n\n");
  return { text, truncated: true };
}

/** Profil z úložiska, alebo null (chýba, je prázdny, alebo čítanie zlyhalo). Nikdy nevyhodí. */
export async function loadProfile(store: KbStore): Promise<string | null> {
  try {
    const body = await store.get(PROFILE_PATH);
    return body !== null && body.trim() !== "" ? body : null;
  } catch {
    return null;
  }
}

// ---------- zostavenie z tém ----------

// Značka istoty, aj s doplnkom vnútri zátvorky: model píše aj `[slabá stopa, 1 výskyt]`.
// Bez tolerancie doplnku sa značka nerozpozná, riadok prepadne medzi text bez značky — a potom
// slabá stopa ostane v profile s celým citátom, hoci hlavička tvrdí, že slabé stopy sú vynechané.
// Namerané pri prvom ostrom behu 8. 12. 2026.
const TAG = /\[(isté|pravdepodobné|slabá stopa)(?:[^\]]*)\]/i;
// Iba tvary dátumu: YYYY-MM, YYYY-MM-DD, alebo samotný rok ako celý prvok citácie ((chat, 2024)).
// Holé číslo ako „2000 riadkov“ alebo „1999 EUR“ rok nie je: zlý rok je horší než žiadny.
const YEAR = /(?<![\w-])((?:19|20)\d{2})(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?(?!\d)|(?=\s*[,)]|\s*$))/g;
const OBSAH = "Obsah znalostnej bázy (všetky témy)";
/** Rezerva na vetu o skrátení, aby sa dala pripojiť bez prekročenia stropu. */
const NOTE_RESERVE = TRUNCATION_NOTE.length + 2;

interface Claim {
  text: string;
  /** 0 = isté alebo „zatiaľ nedostatok“, 1 = pravdepodobné, 2 = text bez značky. */
  rank: number;
}
interface Compact {
  path: string;
  title: string;
  claims: Claim[];
  certain: number;
}

const yearsLabel = (tail: string): string => {
  const ys = [...tail.matchAll(YEAR)].map((m) => Number(m[1]));
  if (ys.length === 0) return "";
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  return lo === hi ? String(lo) : `${lo}–${hi}`;
};

/**
 * Z riadka tvrdenia `Tvrdenie. [istota] „citát“, „citát“ (zdroj, dátum)` urobí `Tvrdenie. [istota, rok]`.
 * Všetko za značkou (citáty, zdroje aj zátvorky v nich, počty) sa zahodí, z neho sa berú iba roky.
 * Vráti null pre slabú stopu a pre riadok s prázdnym tvrdením.
 */
function parseClaim(line: string): Claim | null {
  const m = TAG.exec(line);
  if (!m) {
    // Bez značky: veta „zatiaľ nedostatok dôkazov“ ostáva (je to jediná ochrana pred istou odpoveďou z ničoho).
    return { text: `- ${line.replace(/^[-*]\s+/, "")}`, rank: /^zatiaľ nedostatok/i.test(line) ? 0 : 2 };
  }
  const tag = m[1].toLowerCase();
  if (tag === "slabá stopa") return null;
  const claim = line.slice(0, m.index).replace(/^[-*]\s+/, "").trim();
  if (claim === "") return null;
  const yrs = yearsLabel(line.slice(m.index + m[0].length));
  return { text: `- ${claim} [${tag}${yrs ? `, ${yrs}` : ""}]`, rank: tag === "isté" ? 0 : 1 };
}

function compactTopic(path: string, md: string): Compact {
  const lines = md.split("\n");
  let title = "";
  let start = 0;
  const m = /^#\s+(.+)$/.exec((lines[0] ?? "").trim());
  if (m) {
    title = titleLine(m[1]);
    start = 1;
  }
  if (!title) title = path.replace(/\.md$/, "");
  const claims: Claim[] = [];
  let certain = 0;
  for (const raw of lines.slice(start)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const c = parseClaim(line);
    if (!c) continue;
    if (c.rank === 0) certain++;
    claims.push(c);
  }
  // Stabilné zoradenie: istejšie tvrdenia pred slabšími, v rámci istoty poradie v súbore.
  const ordered = claims.map((c, i) => ({ c, i })).sort((a, b) => a.c.rank - b.c.rank || a.i - b.i).map((x) => x.c);
  return { path, title, claims: ordered, certain };
}

export interface ProfileRefresh {
  /** Či sa niečo muselo vynechať (tvrdenia alebo celé témy). */
  truncated: boolean;
  /** Názvy tém, z ktorých sa do profilu nezmestilo ani jedno tvrdenie (v obsahu ostávajú). */
  omittedTopics: string[];
  /** Počet tvrdení vynechaných kvôli stropu (okrem slabých stôp, tie sa vynechávajú vždy). */
  cutClaims: number;
  /** Či sa profil zapísal (bez tém sa nezapisuje nič). */
  written: boolean;
  chars: number;
  topics: number;
}

/**
 * Prečíta témy, zostaví profil a uloží ho. Vlastný profil sa zo vstupu vylučuje (inak by sa
 * skladal sám zo seba). Chyba čítania témy vyhodí: lepšie ponechať starý profil než ticho
 * zostaviť nový bez jednej témy.
 *
 * Skracovanie nerezá celé témy: najprv sa rezervuje jednoriadkový obsah všetkých tém, potom sa
 * rozpočet na tvrdenia plní po kolách (v každom kole ďalšie najistejšie tvrdenie každej témy),
 * takže slabiny majú zastúpenie rovnako ako prednosti. Poradie tém (kto je v kole prvý): najmenšie
 * témy prvé (najmenej tvrdení), potom viac [isté], potom názov súboru; deterministické. Dôvod:
 * pri nasýtení rozpočtu v nultom kole sa nedostane na tých, čo sú na konci; malé témy (typicky
 * slabiny, limity) majú preto prednosť pred veľkými, ktoré už aj tak nesú veľa riadkov.
 * Pri úplnom nasýtení (desiatky tém) sa na niektoré veľké témy nedostane: pomenuje ich
 * omittedTopics a v obsahu ostávajú.
 */
export async function refreshProfile(store: KbStore): Promise<ProfileRefresh> {
  const paths = (await store.list()).filter((p) => p !== PROFILE_PATH).sort();
  const all: Compact[] = [];
  for (const path of paths) {
    const md = await store.get(path);
    if (md !== null) all.push(compactTopic(path, md));
  }
  all.sort((a, b) => a.claims.length - b.claims.length || b.certain - a.certain || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const withClaims = all.filter((t) => t.claims.length > 0);
  if (withClaims.length === 0) return { truncated: false, omittedTopics: [], cutClaims: 0, written: false, chars: 0, topics: 0 };

  const index = [...all].sort((a, b) => (a.path < b.path ? -1 : 1)).map((t) => `- ${t.title} (${t.path})`).join("\n");
  // Pevná réžia: hlavička, obsah ako sekcia, rezerva na vetu o skrátení.
  let used = HEADER.length + 2 + renderSection({ topic: OBSAH, markdown: index }).length + NOTE_RESERVE;
  const taken = new Map<Compact, string[]>();
  const next = new Map<Compact, number>(); // ukazovateľ na ďalšie tvrdenie témy, ktoré ešte neskúšame
  for (;;) {
    let progressed = false;
    for (const t of withClaims) {
      let i = next.get(t) ?? 0;
      // Tvrdenie, ktoré sa nezmestí, sa preskočí; kratšie nasledujúce sa ešte môže zmestiť.
      for (; i < t.claims.length; i++) {
        const got = taken.get(t);
        const claim = t.claims[i].text;
        // Prvé tvrdenie témy platí aj za jej nadpis a oddeľovač.
        const cost = (got ? 0 : renderSection({ topic: t.title, markdown: "" }).length + 2) + claim.length + 1;
        if (used + cost > PROFILE_MAX_CHARS) continue;
        used += cost;
        if (got) got.push(claim);
        else taken.set(t, [claim]);
        progressed = true;
        i++;
        break;
      }
      next.set(t, i);
    }
    if (!progressed) break;
  }
  const sections: ProfileSection[] = [{ topic: OBSAH, markdown: index }];
  let cutClaims = 0;
  const omittedTopics: string[] = [];
  for (const t of withClaims) {
    const got = taken.get(t);
    if (!got) omittedTopics.push(t.title);
    else sections.push({ topic: t.title, markdown: got.join("\n") });
    cutClaims += t.claims.length - (got?.length ?? 0);
  }
  let { text, truncated } = buildProfile(sections);
  if (!truncated && cutClaims > 0) {
    text = `${text}\n\n${TRUNCATION_NOTE}`;
    truncated = true;
  }
  await store.put(PROFILE_PATH, text);
  return { truncated, omittedTopics, cutClaims, written: true, chars: text.length, topics: all.length };
}
