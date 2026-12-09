import { randomUUID } from "node:crypto";
import { isAuthorized } from "./auth.js";
import type { BridgeStore } from "./bridge/types.js";

// Vždy JSON odpoveď. Pri voice:true obsahuje aj audio_b64 (mp3 v base64) — ak TTS zlyhá,
// audio_b64 chýba a klient (skratka) spadne na čítanie reply Apple hlasom.
export type Result = { status: number; body?: unknown; audio?: Uint8Array; contentType?: string };

interface Input {
  authorization?: string;
  rawBody: string;
}
interface Deps {
  secret: string;
  brain: (context: string, text: string) => Promise<string>;
  // Voliteľné: prevod textu na reč. Ak chýba, "voice" požiadavka spadne späť na JSON text.
  tts?: (text: string) => Promise<Uint8Array>;
  // Voliteľné: prepis reči (Scribe). Používa sa keď klient pošle audio_b64 namiesto text.
  stt?: (audioB64: string) => Promise<string>;
  // Voliteľné: mostík na Mac. BEZ neho sa handleMessage správa presne ako pred úlohou 7 —
  // je to bezpečnostná vlastnosť, nie detail: keď sa mostík pokazí alebo nie je nakonfigurovaný,
  // živý asistent musí fungovať nezmenene (pozri testy 'bez mostíka = dnešné chovanie').
  bridge?: BridgeStore;
  now?: () => number;
  /** Generátor id úlohy; v testoch sa dá prepísať. */
  newId?: () => string;
  /** Strop čakania na odpoveď z Macu; default MAC_WAIT_MS. */
  macWaitMs?: number;
  /** Kedy sa spustí skorá sonda; default MAC_PROBE_MS. */
  macProbeMs?: number;
  log?: (line: string) => void;
}

/** maxDuration funkcie api/message.ts vo vercel.json. */
export const VERCEL_MAX_DURATION_MS = 300_000;

/**
 * Ako dlho relé čaká na odpoveď z Macu, než povie, že sa to ešte spracúva.
 *
 * Dve tvrdé hranice:
 *  (a) Vercel zabije funkciu po VERCEL_MAX_DURATION_MS (300 s). Keby nás zabil, používateľ
 *      dostane tvrdú chybu namiesto zrozumiteľnej vety, preto musí ostať rezerva na dobehnutie
 *      (arbitráž dropIfUnclaimed + prípadný cloudový mozog s nástrojmi + TTS). Minimum je 60 s;
 *      90 s čakania necháva 210 s, teda vyše trojnásobok.
 *  (b) Runner na Macu sa sám zabije po 240 s (mac/claude-runner.ts DEFAULT_TIMEOUT_MS),
 *      takže čakať dlhšie než 240 s nemá zmysel.
 *
 * Prečo práve 90 s a nie maximum: používateľ sedí v aute a aj 2–4 s mu pripadá dlho. Démon
 * blokuje v BRPOP, takže prevzatie je takmer okamžité a hlasový povel v Claude Code zvykne
 * skončiť v jednotkách až desiatkach sekúnd. Pri dlhšej úlohe je lepšie odpovedať, že sa na tom
 * ešte pracuje, než ticho čakať ďalšie minúty.
 */
export const MAC_WAIT_MS = 90_000;

/**
 * Skorá sonda (R36): po tomto čase sa relé raz spýta arbitráže, či úloha ešte LEŽÍ vo fronte.
 * Keď áno, Mac síce tepe, ale nemá na ňu kapacitu (robí na predchádzajúcej úlohe, alebo mu
 * tick odpísal watchdog, kým heartbeat ďalej tepe) — vtedy sa prepne na cloud HNEĎ, nie po
 * 90 sekundách ticha. Prepnutie má byť okamžité: ďalšie
 * desiatky sekúnd ticha sú pre používateľa za jazdy neprijateľné.
 *
 * Prečo 6 s: `runLoop` v mac/daemon.ts medzi úspešnými tickmi nespí, takže voľný démon visí
 * v BRPOP a úlohu preberie do jedného sieťového kola (milisekundy). 6 s je rádovo stonásobok
 * tej latencie, takže 'ešte vo fronte' po 6 s spoľahlivo znamená 'Mac na to nemá kapacitu',
 * nie 'ešte nestihol'. Zároveň je to asi najdlhšie ticho, ktoré je v aute ešte snesiteľné.
 *
 * R29 to neoslabuje: rozhoduje tá istá atomická dvojica BRPOP <-> LREM (plus stráž značky
 * podľa R33), nie čas ani heartbeat.
 */
export const MAC_PROBE_MS = 6_000;

/** Značky miesta: používateľ má vždy vedieť, či ho obsluhoval Mac alebo cloud (§7.6 návrhu). */
export const TAG_MAC = "Na Macu: ";
export const TAG_CLOUD = "Z cloudu: ";

/**
 * R37b: tento text NESMIE tvrdiť fakt, ktorý kód nevie. `pending` znamená iba 'nedokázal som
 * potvrdiť, že úlohu nikto neprevzal' — zliepa tri stavy (Mac na nej robí / nedostala sa do
 * frontu / odstránená bez potvrdenia značky). Podľa tejto vety sa v aute rozhoduje, či povel
 * zopakovať, takže neistotu musí priznať.
 */
export const MAC_BUSY_REPLY =
  "Z Macu mi odpoveď nedorazila a povel som nezopakoval, aby sa nevykonal dvakrát. " +
  "Pravdepodobne ho Mac ešte spracúva — spýtaj sa o chvíľu, ako to skončilo.";

/** Dopovedanie predchádzajúceho povelu (R35); vždy hovorí, že ide o starší povel. */
export const RESUMED_PREFIX = "Dopovedám predchádzajúci povel, na Macu: ";
/**
 * R40: keď je Mac pri dopovedaní mŕtvy, nový povel sa NEZAHADZUJE — nič nebolo zaradené, takže
 * cloud je bezpečný a vybaví ho. Pôvodné 'povedz mi ho ešte raz' išlo proti zámeru R35, ktorá
 * mala práve odstrániť nutnosť hovoriť povel druhý raz (používateľ je v aute).
 */
export const RESUMED_MAC_DEAD = "Mac je medzitým vypnutý.";

/**
 * R41: cloud po dopovedaní zlyhal. Dopovedanú odpoveď z Macu už `GETDEL` vybral a ukazovateľ je
 * zmazaný, takže ju nemá kto vyzdvihnúť — 500 by ju zahodilo navždy. Preto radšej 200 s tým,
 * čo Mac dorobil, a priznaním, že nový povel neprešiel.
 */
export const CLOUD_UNAVAILABLE = "Nový povel som v cloude vybaviť nedokázal, povedz mi ho prosím znova.";

/**
 * Zlepenec dvoch viet pre hlas: odpoveď z Macu je voľný text a nemusí končiť interpunkciou.
 * Bez tohto by sa veta zliala s nasledujúcou (`… tri maily Mac je medzitým vypnutý`) a TTS by
 * ich prečítalo ako jednu. Preto sa bodka dopĺňa, ale nikdy nezdvojuje.
 */
export function endSentence(s: string): string {
  const t = s.trimEnd();
  return /[.!?:]$/.test(t) ? `${t} ` : `${t}. `;
}

type Venue = "mac" | "cloud";

/**
 * `prefix` nesie dopovedanú odpoveď na PREDCHÁDZAJÚCI povel (R35/R40), ak sa nejaká vyzdvihla.
 * Je súčasťou KAŽDÉHO výsledku vrátane `pending` a `fallback`: odpoveď už `GETDEL` vybral, takže
 * kdekoľvek by sa zahodila, zmizla by navždy — a môže byť o nevratnej akcii (odoslaný mail).
 */
type MacOutcome =
  | { kind: "reply"; reply: string; prefix: string }
  // Úloha sa na Mac nedostala alebo ju nikdy neprevzal -> cloud je bezpečný.
  | { kind: "fallback"; prefix: string }
  | { kind: "pending"; prefix: string }; // nevieme potvrdiť, že ju nikto neprevzal -> cloud NESPÚŠŤAŤ

/**
 * Pokus vybaviť povel na Macu. Relé sa NEPOZERÁ na obsah povelu (§7.6) — smeruje výhradne
 * podľa heartbeatu.
 *
 * Kľúčové (R29): o prepnutí na cloud rozhoduje VÝHRADNE `dropIfUnclaimed`, nikdy `isMacAlive`.
 * `isMacAlive` smie rozhodnúť len o tom, či sa úloha vôbec zaradí do frontu. Medzi vekom
 * heartbeatu 90 s (relé vyhlási Mac za mŕtvy) a vekom úlohy 120 s (claim ju ešte vydá) je
 * 30-sekundové okno: keby sme po 'Mac je mŕtvy' spustili cloud bez arbitráže, nástroj by mohol
 * odoslať mail alebo zmergovať PR dvakrát. Arbitráž je atomická dvojica BRPOP <-> LREM.
 */
async function askMac(bridge: BridgeStore, context: string, text: string, deps: Deps): Promise<MacOutcome> {
  const now = deps.now ?? Date.now;
  const id = (deps.newId ?? randomUUID)();
  // True od chvíle, kedy sa úloha MOHLA dostať do frontu (aj keď enqueue vyhodí chybu:
  // LPUSH mohol prejsť a odpoveď sa stratiť). Od tej chvíle sa už nesmie hádať (R37a).
  let maybeQueued = false;
  // Dopovedaná odpoveď na predchádzajúci povel; viditeľná aj pre `catch` (F2).
  let resumedPrefix = "";
  try {
    // R35: dopovedanie. Keď predchádzajúci povel skončil ako `pending`, jeho `id` ostalo v
    // `bridge:pending:<context>`; výsledok medzitým mohol doraziť. Bez tohto by ho nikto nikdy
    // neprečítal a povel by sa zopakoval, čiže vykonal DRUHÝ RAZ.
    //
    // Dopovedanie nie je samostatný ťah (F1): nový povel ide ďalej NORMÁLNOU cestou nižšie vrátane
    // čakania a až ak vyprší aj on, zapíše sa ukazovateľ na NEHO. Keby sa ukazovateľ zapisoval
    // hneď po zaradení, nikdy by sa nespotreboval a asistent by odpovedal o povel pozadu.
    // timeoutMs 0 = jediný GETDEL, bez čakania. Ak odpoveď ešte nie je, ukazovateľ NEMAŽEME.
    const prevId = await bridge.pendingId(context);
    if (prevId !== null) {
      const prev = await bridge.takeResult(prevId, 0);
      if (prev !== null) {
        resumedPrefix = RESUMED_PREFIX + endSentence(prev.reply);
        await bridge.clearPending(context);
      }
    }
    if (!(await bridge.isMacAlive(now()))) {
      // R40: nič sa nezaradilo, takže cloud je bezpečný a nový povel vybaví; dopovedaná odpoveď
      // z Macu ide pred ňu.
      return { kind: "fallback", prefix: resumedPrefix && resumedPrefix + endSentence(RESUMED_MAC_DEAD) };
    }
    maybeQueued = true;
    await bridge.enqueue({ id, context, text });
    const waitMs = deps.macWaitMs ?? MAC_WAIT_MS;
    const probeMs = Math.min(deps.macProbeMs ?? MAC_PROBE_MS, waitMs);
    const early = await bridge.takeResult(id, probeMs);
    if (early) return { kind: "reply", reply: early.reply, prefix: resumedPrefix };
    // R36 sonda: ešte leží vo fronte -> Mac na ňu nemá kapacitu -> cloud hneď.
    if (await bridge.dropIfUnclaimed(id)) return { kind: "fallback", prefix: resumedPrefix };
    const res = await bridge.takeResult(id, waitMs - probeMs);
    if (res) return { kind: "reply", reply: res.reply, prefix: resumedPrefix };
    if (await bridge.dropIfUnclaimed(id)) return { kind: "fallback", prefix: resumedPrefix };
    // R35: odpoveď môže doraziť po nás; nech ju vyzdvihne ďalšia požiadavka.
    await bridge.putPending(context, id);
    return { kind: "pending", prefix: resumedPrefix };
  } catch (e) {
    deps.log?.(`[bridge] úloha ${id}: mostík zlyhal: ${e instanceof Error ? e.message : String(e)}`);
    // Pred zaradením sa nič vykonať nemohlo -> cloud je bezpečný (a živý asistent funguje ďalej).
    if (!maybeQueued) return { kind: "fallback", prefix: resumedPrefix };
    // Po zaradení platí R29 bez výnimky: cloud až keď arbitráž potvrdí, že úlohu nikto nevzal.
    try {
      if (await bridge.dropIfUnclaimed(id)) return { kind: "fallback", prefix: resumedPrefix };
    } catch (e2) {
      deps.log?.(`[bridge] úloha ${id}: arbitráž zlyhala: ${e2 instanceof Error ? e2.message : String(e2)}`);
    }
    // R35 platí aj tu: ak Mac na úlohe robí, jej odpoveď má kto vyzdvihnúť. Keď sa úloha do
    // frontu nikdy nedostala, ukazovateľ len ukazuje na prázdno a do 10 min vyprší.
    try {
      await bridge.putPending(context, id);
    } catch {
      /* mostík je evidentne mimo; pending hláška je aj tak pravdivá */
    }
    return { kind: "pending", prefix: resumedPrefix };
  }
}

// Normalizácia na detekciu stop-slova: malé písmená, bez diakritiky a interpunkcie.
function normSpeech(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .trim();
}

export async function handleMessage(input: Input, deps: Deps): Promise<Result> {
  if (!isAuthorized(input.authorization, deps.secret)) {
    return { status: 401, body: { error: "unauthorized" } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.rawBody);
  } catch {
    return { status: 400, body: { error: "invalid_json" } };
  }
  const p = parsed as { text?: unknown; context?: unknown; voice?: unknown; audio_b64?: unknown };
  let text: string;
  if (typeof p.audio_b64 === "string" && p.audio_b64) {
    // Hlasový vstup — prepíš Scribom; koniec rozhovoru sa deteguje TU (skratka len číta flag `end`).
    if (!deps.stt) return { status: 400, body: { error: "stt_unavailable" } };
    let transcript: string;
    try {
      transcript = await deps.stt(p.audio_b64);
    } catch (sttErr) {
      // Prepis zlyhal — vráť text, Apple fallback vetva ho prečíta nahlas.
      return { status: 200, body: { reply: `Chyba prepisu reči: ${String(sttErr)}` } };
    }
    const norm = normSpeech(transcript);
    if (norm.length < 2 || norm.includes("koniec")) {
      return { status: 200, body: { end: 1 } };
    }
    text = transcript;
  } else {
    if (typeof p.text !== "string" || p.text.trim() === "") {
      return { status: 400, body: { error: "missing_text" } };
    }
    text = p.text;
  }
  const context = typeof p.context === "string" && p.context ? p.context : "auto";
  const wantAudio = p.voice === true || p.voice === "1" || p.voice === 1;

  // Smerovanie: Mac je východiskový, kým žije (prácu platí predplatné); cloud je poistka.
  // Bez `deps.bridge` sa tento blok celý preskočí a `venue` ostane undefined -> telo odpovede
  // je bajt na bajt dnešné.
  let venue: Venue | undefined;
  let reply: string | null = null;
  let cloudPrefix = ""; // dopovedaná odpoveď z Macu, ktorá ide pred cloudovou (R40)
  if (deps.bridge) {
    const mac = await askMac(deps.bridge, context, text, deps);
    venue = mac.kind === "fallback" ? "cloud" : "mac";
    if (mac.kind === "reply") reply = mac.prefix + TAG_MAC + mac.reply;
    if (mac.kind === "pending") reply = mac.prefix + MAC_BUSY_REPLY;
    if (mac.kind === "fallback") cloudPrefix = mac.prefix;
  }
  if (reply === null) {
    try {
      const out = await deps.brain(context, text);
      reply = venue === "cloud" ? cloudPrefix + TAG_CLOUD + out : out;
    } catch (err) {
      // R41: bez dopovedanej odpovede je 500 správne (dnešné chovanie). S ňou nie — tá odpoveď
      // už nikde inde neexistuje, takže ju treba doručiť aj keď cloud spadol.
      if (!cloudPrefix) return { status: 500, body: { error: "brain_failed", detail: String(err) } };
      deps.log?.(`[bridge] cloud po dopovedaní zlyhal: ${err instanceof Error ? err.message : String(err)}`);
      reply = cloudPrefix + CLOUD_UNAVAILABLE;
    }
  }

  const withVenue = <T extends object>(body: T) => (venue ? { ...body, venue } : body);
  if (wantAudio && deps.tts) {
    try {
      const audio = await deps.tts(reply);
      // Audio v base64 vnútri JSON — skratka ho dekóduje a prehrá; pri chýbajúcom
      // audio_b64 prečíta reply Apple hlasom (fallback, nikdy nezostane ticho).
      // Úspech TTS -> BEZ reply (len audio). Skratka testuje 'reply má hodnotu' -> Apple fallback;
      // inak dekóduje audio. reply je v odpovedi IBA pri zlyhaní TTS -> vetvy sa nikdy nepomiešajú.
      return { status: 200, body: withVenue({ audio_b64: Buffer.from(audio).toString("base64") }) };
    } catch (ttsErr) {
      // TTS zlyhalo — nezhoď požiadavku, vráť aspoň text.
      return { status: 200, body: withVenue({ reply, tts_error: String(ttsErr) }) };
    }
  }
  return { status: 200, body: withVenue({ reply }) };
}
