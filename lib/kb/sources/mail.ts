import { google } from "googleapis";
import type { MailAccount } from "../../mail/accounts.js";
import { buildGoogleAuth, type GoogleSecrets } from "../../google-auth.js";
import { headerValue } from "../../mail/parse.js";
import { isSafe } from "../redact.js";
import type { Item, Source } from "./types.js";

// Najužší scope, ktorý dovolí čítať telo správy (format=full). gmail.metadata telo nedáva,
// gmail.modify a plný prístup sú širšie. Zapisovať ani mazať tento zdroj nevie.
const SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];
const PAGE_SIZE = 100;

export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string };
  parts?: GmailPart[];
}
export interface GmailMessage {
  id: string;
  internalDate?: string;
  payload?: GmailPart;
}
/** Úzke rozhranie iba na dve volania, ktoré zdroj robí; testy podávajú falošnú implementáciu. */
export interface GmailLike {
  list(p: { q: string; labelIds: string[]; pageToken?: string; maxResults: number }): Promise<{ ids: string[]; nextPageToken?: string }>;
  get(id: string): Promise<GmailMessage>;
}

// Čiastočná odpoveď nepodporuje rekurziu, preto sa vnorenie rozpíše do pevnej hĺbky.
function partFields(depth: number): string {
  const base = "mimeType,filename,body(data)";
  return depth === 0 ? base : `${base},parts(${partFields(depth - 1)})`;
}
const GET_FIELDS = `id,internalDate,payload(${partFields(6)},headers(name,value))`;

function realClient(account: MailAccount, secrets: GoogleSecrets): GmailLike {
  const auth = buildGoogleAuth(account, secrets, SCOPES);
  const gmail = google.gmail({ version: "v1", auth: auth as never });
  return {
    async list(p) {
      const r = await gmail.users.messages.list({
        userId: "me",
        q: p.q,
        labelIds: p.labelIds,
        pageToken: p.pageToken,
        maxResults: p.maxResults,
        fields: "messages/id,nextPageToken",
      });
      return { ids: (r.data.messages ?? []).map((m) => m.id!), nextPageToken: r.data.nextPageToken ?? undefined };
    },
    async get(id) {
      const r = await gmail.users.messages.get({ userId: "me", id, format: "full", fields: GET_FIELDS });
      return r.data as GmailMessage;
    },
  };
}

// ---------- telo správy ----------

const decode = (data: string) => Buffer.from(data, "base64url").toString("utf8");

/** Text jednej časti, ak je to vôbec text a má obsah. */
function textOf(p: GmailPart): { mime: string; text: string } | undefined {
  const mime = p.mimeType ?? "";
  if (mime !== "text/plain" && mime !== "text/html") return undefined;
  const t = p.body?.data ? decode(p.body.data) : "";
  return t ? { mime, text: t } : undefined;
}

/**
 * Hlavné telo správy. Rozhoduje VETVA stromu, nie typ: v multipart/mixed je hlavné telo prvá
 * vetva, ďalšie vetvy sú prílohy a pripísané pätičky (napr. „Tato zprava byla zkontrolovana
 * antivirem."). Hľadanie prvého text/plain naprieč celým stromom tie pätičky uprednostnilo pred
 * používateľovým HTML textom a položka sa tak zmenila na pätičku antivíru. V multipart/alternative sú
 * verzie toho istého textu, tam vyhráva text/plain pred text/html.
 */
function mainBody(p: GmailPart | undefined): { mime: string; text: string } | undefined {
  // Príloha (aj preposlaný .eml) ani nič v nej nie je používateľov text: nezostupovať do detí.
  if (!p || p.filename || p.mimeType?.startsWith("message/")) return undefined;
  const own = textOf(p);
  if (own) return own;
  const kids = p.parts ?? [];
  if (p.mimeType === "multipart/alternative") {
    for (const want of ["text/plain", "text/html"]) {
      for (const c of kids) {
        const r = mainBody(c);
        if (r?.mime === want) return r;
      }
    }
  }
  for (const c of kids) {
    const r = mainBody(c);
    if (r) return r;
  }
  return undefined;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function htmlToText(h: string): string {
  let s = h.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, "");
  // Citované bloky: vnorené blockquote od najvnútornejšieho, potom gmail_quote/Outlook odpoveď až do konca.
  const inner = /<blockquote\b[^>]*>(?:(?!<blockquote\b)[\s\S])*?<\/blockquote>/gi;
  for (let prev = ""; prev !== s; ) {
    prev = s;
    s = s.replace(inner, "");
  }
  const cut = s.search(/<div[^>]+(?:class="[^"]*gmail_(?:quote|attr)|id="divRplyFwdMsg")/i);
  if (cut >= 0) s = s.slice(0, cut);
  s = s.replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n").replace(/<[^>]*>/g, "");
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

// ---------- citácie a podpisy ----------

// Hlavička citátu: "On … wrote:", "Dňa … napísal(a):", "Dne/V … napsal(a):", "Am … schrieb … :"
const ATTRIBUTION = /^(on|dňa|dna|dne|v|am)\s.{0,300}?\b(wrote|napísal|napísala|napísal\(a\)|napisal|napsal|napsala|napsal\(a\)|schrieb)\s*:\s*$/i;
// Všetko pod týmto riadkom je cudzí text. Iba tvar značky: pomlčky okolo, alebo riadok končiaci dvojbodkou;
// obyčajná veta začínajúca "Pôvodná správa …" sa nerežie.
// „begin forwarded message" je samostatná položka: HARD_CUT kotví na začiatok riadku, takže
// Apple Mail hlavičku „Begin forwarded message:" by samotné „forwarded message" nechytilo a celý
// cudzí mail (vrátane hlavičky From:, ktorá sama o sebe HEADER_FOLLOW nemá) by prešiel ako používateľov text.
const MARKER =
  "(?:original message|forwarded message|begin forwarded message|pôvodná správa|povodna sprava|původní zpráva|puvodni zprava|preposlaná správa|preposlana sprava|přeposlaná zpráva|preposlana zprava|začiatok preposlanej správy|zaciatok preposlanej spravy|začátek přeposlané zprávy|zacatek preposlane zpravy)";
// Pomlčkový tvar („-----Original Message-----", „---------- Forwarded message ---------") píše
// výhradne klient, nie človek: reže bez podmienky.
const HARD_CUT_DASHED = new RegExp(`^-{2,}\\s*${MARKER}\\s*-{2,}\\s*$`, "i");
// Dvojbodkový tvar („Pôvodná správa:", „Begin forwarded message:") napíše aj človek na samostatný
// riadok, keď len uvádza, čo posiela znova. Doteraz sa pod ním zahodilo všetko — teda používateľov
// vlastný text, a natrvalo (postup si pamätá iba id). Reže sa preto až vtedy, keď pod značkou
// naozaj začína cudzia správa; každý skutočný klient tam dá hlavičky alebo riadky s „>".
const HARD_CUT_COLON = new RegExp(`^${MARKER}\\s*:\\s*$`, "i");
// Hlavička citátu bez úvodného slova (Gmail SK/CZ: "st 5. 12. 2026 v 10:00 Jan <j@x> napsal:"):
// stačí tvar "… sloveso:" a hneď pod ním riadok s ">".
const VERB_END = /\b(wrote|napísal|napísala|napísal\(a\)|napisal|napsal|napsala|napsal\(a\)|schrieb)\s*:\s*$/i;
const HEADER_FROM = /^(from|od|von)\s*:/i;
const HEADER_FOLLOW = /^(sent|date|to|subject|odoslané|odoslane|odesláno|odeslano|dátum|datum|komu|predmet|předmět|an|gesendet)\s*:/i;
// Pätičky mobilných klientov.
const MOBILE_FOOTER = /^(sent from my |sent from outlook|odoslané z |odoslané z môjho|odesláno z |odesláno z mého|získať outlook|get outlook for)/i;
// Hlavička citátu vždy nesie deň s mesiacom alebo čas. Je to kotva na jej PRVÝ riadok: bez nej by
// sa do zalomenej hlavičky dala vtiahnuť používateľova veta, ktorá nad ňou stojí. Samotný rok sa za
// dátum NEPOVAŽUJE: veta „Verzia 2026 pre <klienta>" by potom hlavičke pripadla.
const HEADER_DATE = /\d{1,2}:\d{2}|\d{1,2}\s*[.\/]\s*\d{1,2}\s*[.\/]\s*\d{2,4}/;

/**
 * Dĺžka zalomenej hlavičky citátu bez úvodného slova (Gmail zalomí dlhé meno a adresu), alebo 0.
 * Spája sa len vtedy, keď celok končí slovesom s dvojbodkou, pod ním nasleduje riadok s „>",
 * v celku je „@" alebo „<" a prvý riadok nesie deň s mesiacom alebo čas. Bez spojenia ostal
 * riadok „št 4. 12. 2026 o 10:00 Obchod XY s. r. o. / cez portal.example <" v texte: meno a adresa
 * cudzieho človeka v znalostnej báze.
 *
 * Prázdny riadok VNÚTRI záberu je zlom odseku, nie zalomenie (to je kotva proti zožratiu používateľovej
 * vety). Prázdny riadok MEDZI hlavičkou a citátom je naopak bežný — Gmail ho tam dáva vždy —, preto
 * sa pri hľadaní riadku s „>" preskakuje, rovnako ako v oboch susedných vetvách (ATTRIBUTION aj
 * jednoriadkový VERB_END).
 */
function wrappedAttrLines(lines: string[], i: number): number {
  if (!HEADER_DATE.test(lines[i] ?? "")) return 0;
  for (let n = 2; n <= 3; n++) {
    const span = lines.slice(i, i + n);
    if (span.length < n || span.some((l) => l.trim() === "")) return 0;
    const joined = span.map((l) => l.trim()).join(" ");
    if (joined.length > 300) return 0;
    if (!VERB_END.test(joined) || !/[@<]/.test(joined)) continue;
    let j = i + n;
    while (j < lines.length && lines[j].trim() === "") j++;
    if (j < lines.length && lines[j].trim().startsWith(">")) return n;
  }
  return 0;
}

/**
 * Je pod riadkom `i` naozaj začiatok cudzej správy? Dôkazom je riadok s „>", hlavička (From:/Od:,
 * Sent:/Odoslané: …) alebo hlavička citátu so slovesom. Hľadá sa v najbližších piatich neprázdnych
 * riadkoch: Apple Mail dáva pod značku prázdny riadok a potom From:, Gmail rovno „>".
 *
 * Cena tohto zmiernenia: ak používateľ pod „Pôvodná správa:" prilepí cudzí text BEZ hlavičiek a bez
 * „>", prejde ako jeho. Žiadny klient taký tvar nerobí, kým cena druhej strany je istá a
 * nenávratná (zahodený vlastný text, id už v postupe).
 */
function quotedBlockFollows(lines: string[], i: number): boolean {
  let seen = 0;
  for (let j = i + 1; j < lines.length && seen < 5; j++) {
    const t = lines[j].trim();
    if (t === "") continue;
    seen++;
    if (t.startsWith(">") || HEADER_FROM.test(t) || HEADER_FOLLOW.test(t)) return true;
    if (ATTRIBUTION.test(t) || (t.length <= 300 && VERB_END.test(t))) return true;
  }
  return false;
}

/**
 * Oddeľovač podpisu. „-- " s medzerou na konci je tvar z RFC 3676, ktorý píše klient: reže vždy.
 * Samotné „--" píšu aj ľudia ako oddeľovač odseku, preto sa za podpis berie len vtedy, keď je pod
 * ním niečo podpisu podobné: pár krátkych riadkov do konca správy.
 */
const SIGNATURE_MAX_LINES = 8;
const SIGNATURE_MAX_LINE_CHARS = 80;
function isSignatureDelimiter(lines: string[], i: number): boolean {
  const raw = lines[i];
  if (!/^\s*--\s*$/.test(raw)) return false;
  if (/^-- +$/.test(raw.replace(/\r/g, ""))) return true;
  const rest = lines.slice(i + 1).map((l) => l.trim()).filter((l) => l !== "");
  return rest.length <= SIGNATURE_MAX_LINES && rest.every((l) => l.length <= SIGNATURE_MAX_LINE_CHARS);
}

function stripQuotes(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (isSignatureDelimiter(lines, i)) break; // delimiter podpisu
    if (MOBILE_FOOTER.test(t) || HARD_CUT_DASHED.test(t)) break;
    if (HARD_CUT_COLON.test(t) && quotedBlockFollows(lines, i)) break;
    if (HEADER_FROM.test(t) && lines.slice(i + 1, i + 5).some((l) => HEADER_FOLLOW.test(l.trim()))) break;
    if (t.startsWith(">")) continue;
    // Hlavička citátu môže byť zalomená na 2-3 riadky.
    let isAttr = false;
    for (let n = 1; n <= 3 && i + n <= lines.length && !isAttr; n++) {
      const joined = lines.slice(i, i + n).map((l) => l.trim()).join(" ");
      if (ATTRIBUTION.test(joined)) {
        isAttr = true;
        // Hlavička bez > pod sebou (citát bez prefixov) je začiatok cudzieho textu: odrezať.
        let j = i + n;
        while (j < lines.length && lines[j].trim() === "") j++;
        if (j < lines.length && !lines[j].trim().startsWith(">")) return finish(out);
        i += n - 1;
      }
    }
    if (isAttr) continue;
    const wrapped = wrappedAttrLines(lines, i);
    if (wrapped > 0) {
      i += wrapped - 1;
      continue;
    }
    if (t.length <= 300 && VERB_END.test(t)) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      if (j < lines.length && lines[j].trim().startsWith(">")) continue;
    }
    out.push(lines[i]);
  }
  return finish(out);
}

/**
 * Zostatok po odrezanom bloku: Outlook dáva nad hlavičku „Od:" linku z podčiarkovníkov a iní
 * klienti pomlčkovú linku nad citát. Odrezanie zaberie na hlavičke, takže linka ostala posledným
 * riadkom položky. Maže sa IBA z konca — tá istá linka v strede používateľovho textu je jeho členenie.
 */
const SEPARATOR_LINE = /^[\s_\-=*~–—]{3,}$/;

/**
 * Z konca sa odstrihnú aj prázdne riadky, linky a visiaca značka preposlania. Značka reže až keď
 * je pod ňou citát, takže keď pod ňou nie je nič (klient citát nepriložil, alebo ho odrezalo
 * pravidlo o podpise), ostala by na konci ako ohryzok, ktorý sám o sebe nehovorí nič. S textom
 * pod sebou značka ostáva: tam je to používateľov úvod k tomu, čo posiela znova.
 */
function finish(lines: string[]): string {
  const kept = [...lines];
  while (kept.length > 0) {
    const last = kept[kept.length - 1].trim();
    if (last !== "" && !SEPARATOR_LINE.test(last) && !HARD_CUT_COLON.test(last)) break;
    kept.pop();
  }
  return kept.join("\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

function buildBody(payload: GmailPart | undefined): string {
  const body = mainBody(payload);
  if (!body) return "";
  return stripQuotes(body.mime === "text/html" ? htmlToText(body.text) : body.text);
}

function whenOf(m: GmailMessage): string {
  const ms = Number(m.internalDate);
  if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  const d = new Date(headerValue(m.payload as never, "Date"));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

const isNotFound = (e: unknown) => {
  const x = e as { code?: unknown; status?: unknown } | null;
  return x?.code === 404 || x?.status === 404;
};

// ---------- opakovanie pri 429/5xx ----------

/** Stavy, pri ktorých má zmysel počkať a skúsiť znova. 404 medzi nimi nie je: tú rieši isNotFound. */
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRY_ATTEMPTS = 5;
const RETRY_BASE_MS = 1_000;

export interface RetryOptions {
  /** Počet pokusov vrátane prvého. */
  attempts?: number;
  baseDelayMs?: number;
  /** Čakanie medzi pokusmi; testy podávajú vlastné, aby nespali. */
  sleep?: (ms: number) => Promise<void>;
}

function statusOf(e: unknown): number | undefined {
  const x = e as { code?: unknown; status?: unknown; response?: { status?: unknown } } | null;
  for (const v of [x?.code, x?.status, x?.response?.status]) if (typeof v === "number") return v;
  return undefined;
}

/**
 * Jeden beh je zhruba 790 dávok pošty a stovky volaní list: 429 nie je možnosť, ale istota.
 * Bez opakovania zhodí celý beh a ten sa musí spustiť ručne (postup sa síce nestratí, ale stojí).
 * Exponenciálne čakanie 1, 2, 4, 8 s; iné chyby (aj 404) idú von hneď a nezmenené.
 */
export function withRetry(client: GmailLike, o: RetryOptions = {}): GmailLike {
  const attempts = o.attempts ?? RETRY_ATTEMPTS;
  const base = o.baseDelayMs ?? RETRY_BASE_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        const s = statusOf(e);
        if (attempt >= attempts || s === undefined || !RETRY_STATUS.has(s)) throw e;
        await sleep(base * 2 ** (attempt - 1));
      }
    }
  }
  return { list: (p) => run(() => client.list(p)), get: (id) => run(() => client.get(id)) };
}

export function sentMailSource(account: MailAccount, secrets: GoogleSecrets, client?: GmailLike, retry: RetryOptions = {}): Source {
  const name = "mail";
  return {
    name,
    async *list(skip?: (id: string) => boolean): AsyncIterable<Item> {
      const gmail = withRetry(client ?? realClient(account, secrets), retry);
      let pageToken: string | undefined;
      do {
        const page = await gmail.list({ q: "in:sent", labelIds: ["SENT"], pageToken, maxResults: PAGE_SIZE });
        for (const id of page.ids) {
          // Optimalizácia pred drahým get. Ak skip vyhodí, chyba prejde k volajúcemu (beh nepokračuje potichu).
          if (skip?.(id)) continue;
          let m: GmailMessage;
          try {
            m = await gmail.get(id);
          } catch (e) {
            if (isNotFound(e)) continue; // zmazaná medzi listom a getom
            throw e;
          }
          const body = buildBody(m.payload);
          if (!body) continue; // nič, čo používateľ napísal
          const subject = headerValue(m.payload as never, "Subject").trim();
          const text = subject ? `${subject}\n\n${body}` : body;
          if (!isSafe(text)) continue;
          yield { id: m.id, source: name, when: whenOf(m), text };
        }
        pageToken = page.nextPageToken || undefined;
      } while (pageToken);
    },
  };
}
