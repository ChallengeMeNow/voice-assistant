import {
  HEARTBEAT_MAX_AGE_MS,
  type BridgeStore,
  type Job,
  type JobResult,
} from "./types.js";

export const KEY_JOBS = "bridge:jobs";
export const KEY_BEAT = "bridge:beat";
export const keyClaimed = (id: string) => `bridge:claimed:${id}`;
export const keyResult = (id: string) => `bridge:result:${id}`;
export const keyQueued = (id: string) => `bridge:queued:${id}`;
export const keyPending = (context: string) => `bridge:pending:${context}`;
const TTL_SEC = 600; // 10 min pre queued, claimed aj result
/**
 * Spodná hranica blokovania `claim`. Rozpočet free plánu (500 000 príkazov/mes,
 * podľa interného merania transportu) stojí na
 * BRPOP s 60 s: kratší timeout by príkazy násobil (5 s = ~518 000/mes samotný BRPOP).
 */
export const CLAIM_MIN_TIMEOUT_MS = 60_000;
/**
 * Najvyšší vek úlohy, pri ktorom ju `claim` ešte vydá. 120 s = heartbeat
 * (stale po 90 s) + rezerva na jeden cyklus; relé na výsledok čaká rádovo
 * sekundy, takže staršia úloha už nemá komu odpovedať a hlavne by sa vykonala
 * (napr. odoslal mail) dávno po tom, čo ju používateľ nadiktoval. Musí byť
 * výrazne kratší než TTL_SEC, inak by znova prešla duplicita po expirácii značky.
 */
export const MAX_JOB_AGE_MS = 120_000;
const BEAT_TTL_SEC = 600;

/**
 * Odstupňované dopytovanie výsledku (R38). REST nevie blokovať, takže `takeResult` sa pýta
 * `GETDEL`-om v intervale — a ten interval je druhá najväčšia položka rozpočtu príkazov
 * (500 000/mes free plán).
 *
 * `POLL_MS` (500 ms) platí prvých `POLL_FAST_WINDOW_MS`. Toto okno je TVRDÁ podmienka, nie
 * ladiaci parameter: bežný povel (mail, kalendár, úloha) je hotový do niekoľkých sekúnd a
 * používateľ v aute vníma ako dlhé už 2–4 s. Rýchlu odpoveď v bežnom prípade sa nesmie
 * zaplatiť úsporou na okrajovom, preto úvodné okno nikdy neskracuj.
 *
 * Po ňom sa prepne na `POLL_SLOW_MS` (2 s). Prečo 2 s: úloha, ktorá beží vyše 10 s, beží
 * takmer vždy ešte desiatky sekúnd (Claude Code s nástrojmi), takže presnosť dodania pod 2 s
 * tam už nikto nepocíti — ale na 90-sekundovom čakaní to ušetrí vyše 60 % príkazov. Kratší
 * odstup (1 s) ušetrí polovicu menej, dlhší (5 s) pridá na konci citeľné ticho navyše.
 */
export const POLL_MS = 500;
export const POLL_FAST_WINDOW_MS = 10_000;
export const POLL_SLOW_MS = 2_000;

/** Najmenšia množina príkazov, ktorú oba transporty vedia (všetko ako reťazce). */
export interface Ops {
  lpush(key: string, val: string): Promise<void>;
  brpop?(key: string, timeoutSec: number): Promise<string | null>; // len TCP
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  /**
   * Vždy LREM key 0 val, teda VŠETKY kópie toho reťazca. Nie 1: @upstash/redis opakuje POST
   * pri sieťovej chybe, takže vo fronte môžu byť dve identické kópie tej istej úlohy a nechať
   * jednu z nich znamená, že ju démon ešte vydá (do MAX_JOB_AGE_MS) a povel sa vykoná aj po
   * tom, čo relé už odpovedalo z cloudu.
   */
  lrem(key: string, val: string): Promise<number>;
  set(key: string, val: string, exSec: number): Promise<void>;
  setnx(key: string, val: string, exSec: number): Promise<boolean>; // SET NX EX: true = zapísané
  get(key: string): Promise<string | null>;
  getdel(key: string): Promise<string | null>;
  exists(key: string): Promise<boolean>;
  del(key: string): Promise<void>;
}

export type Role = "relay" | "daemon";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

function wrongRole(method: string, role: Role): Error {
  const other = role === "relay" ? "démon (tcpBridge)" : "relé (restBridge)";
  return new Error(`Metóda ${method} nie je dostupná v tomto transporte; patrí na stranu: ${other}.`);
}

/** Úloha, ktorú `claim` zahodil namiesto vydania (pozorovateľné pre démona; inak by to vyzeralo ako prázdny front). */
export type DropInfo =
  | { reason: "stale"; id: string; ageMs: number } // ageMs < 0 = hodiny zapisovateľa idú pred našimi
  | { reason: "no-timestamp"; id: string }
  | { reason: "duplicate"; id: string }
  | { reason: "malformed" };

export function makeBridge(
  ops: Ops,
  role: Role,
  clock: Clock = realClock,
  onDrop?: (info: DropInfo) => void,
): BridgeStore {
  const relayOnly = (m: string) => {
    if (role !== "relay") throw wrongRole(m, role);
  };
  const daemonOnly = (m: string) => {
    if (role !== "daemon") throw wrongRole(m, role);
  };

  return {
    async enqueue(job) {
      relayOnly("enqueue");
      // Idempotentné podľa id: rovnaká úloha sa do frontu dostane najviac raz.
      if (!(await ops.setnx(keyQueued(job.id), "1", TTL_SEC))) return;
      await ops.lpush(KEY_JOBS, JSON.stringify({ ...job, at: clock.now() }));
    },

    async claim(timeoutMs) {
      daemonOnly("claim");
      if (!ops.brpop) throw new Error("Transport nepodporuje blokujúce čítanie.");
      const deadline = clock.now() + Math.max(timeoutMs, CLAIM_MIN_TIMEOUT_MS);
      for (;;) {
        const timeoutSec = Math.max(1, Math.ceil((deadline - clock.now()) / 1000));
        // Atomické: BRPOP vydá úlohu práve jednému volajúcemu (FIFO s LPUSH).
        const raw = await ops.brpop(KEY_JOBS, timeoutSec);
        if (raw === null) return null;
        let item: Job & { at?: number };
        try {
          item = JSON.parse(raw);
        } catch {
          onDrop?.({ reason: "malformed" });
          continue; // poškodená položka je už zo frontu preč; nezasekneme slučku
        }
        // Stará úloha sa zahodí, nevykoná sa.
        if (typeof item.at !== "number") {
          onDrop?.({ reason: "no-timestamp", id: String(item.id) });
          continue;
        }
        const ageMs = clock.now() - item.at;
        if (ageMs > MAX_JOB_AGE_MS) {
          onDrop?.({ reason: "stale", id: item.id, ageMs });
          continue;
        }
        // SET NX: značku zapíše len prvý. Ak už existuje, toto je duplikát úlohy
        // (id sa už raz prevzalo) a zahodí sa; nikdy sa nevykoná dvakrát.
        if (!(await ops.setnx(keyClaimed(item.id), "1", TTL_SEC))) {
          onDrop?.({ reason: "duplicate", id: item.id });
          continue;
        }
        return { id: item.id, context: item.context, text: item.text };
      }
    },

    async putResult(r) {
      daemonOnly("putResult");
      await ops.set(keyResult(r.id), JSON.stringify(r), TTL_SEC);
    },

    async takeResult(id, timeoutMs) {
      relayOnly("takeResult");
      // REST nevie blokovať, takže sa pýtame v intervale. GETDEL je atomické:
      // výsledok si vezme práve jeden volajúci.
      const start = clock.now();
      const deadline = start + timeoutMs;
      for (;;) {
        const raw = await ops.getdel(keyResult(id));
        if (raw !== null) return JSON.parse(raw) as JobResult;
        const left = deadline - clock.now();
        if (left <= 0) return null;
        // R38: husto len v úvodnom okne, potom redšie. Okno sa počíta od ZAČIATKU TOHTO
        // volania, nie od začiatku požiadavky — relé čakanie láme na skorej sonde, takže po
        // sonde (ktorá potvrdila, že démon úlohu prevzal) beží okno druhý raz. Je to zámer:
        // od prevzatia sa krátka úloha vybaví v jednotkách sekúnd, takže práve tam sa hustý
        // dopyt vyplatí. Cena je ROZDIEL 9 príkazov proti spoločnému oknu na povel, ktorý ide
        // až do vypršania (absolútne je taký povel 78 príkazov, so spoločným oknom 69): druhá
        // časť čakania (84 s) spraví 58 GETDEL s vlastným oknom a 49 so spoločným (odmerané).
        const fast = clock.now() - start < POLL_FAST_WINDOW_MS;
        await clock.sleep(Math.min(fast ? POLL_MS : POLL_SLOW_MS, left));
      }
    },

    async dropIfUnclaimed(id) {
      relayOnly("dropIfUnclaimed");
      // LREM je atomický voči BRPOP: ak položku zo frontu odstránime my, démon ju nikdy
      // nedostane; ak ju už vzal, LREM nenájde nič a vrátime false.
      //
      // R33: samotné odstránenie NESTAČÍ. @upstash/redis pri sieťovej chybe pošle ten istý POST
      // znova (retries 5, bez idempotencie), takže vykonaný LPUSH, ktorého odpoveď sa stratila,
      // nechá vo fronte DVE kópie s tým istým id — `SET NX keyQueued` je v tom istom `enqueue`,
      // tomu nezabráni. Démon by vykonal kópiu 1 (mail odišiel), my by sme odstránili kópiu 2
      // a usúdili 'neprevzatá' -> cloud by povel vykonal druhý raz. Preto sa po odstránení
      // pozrieme aj na značku 'prevzaté' a true vrátime len vtedy, keď úlohu nikto neprevzal.
      const items = await ops.lrange(KEY_JOBS, 0, -1);
      const done = new Set<string>();
      let removed = 0;
      for (const raw of items) {
        let parsed: Job;
        try {
          parsed = JSON.parse(raw) as Job;
        } catch {
          continue;
        }
        // Kópie môžu mať rôzny reťazec (iné `at`), preto LREM na každý odlišný raz.
        if (parsed.id !== id || done.has(raw)) continue;
        done.add(raw);
        removed += await ops.lrem(KEY_JOBS, raw);
      }
      if (removed === 0) return false;
      // Zostáva úzke okno: BRPOP kópie 1 prebehol, ale SET NX značky ešte nie. Je rádovo
      // milisekundové a navyše vyžaduje duplikát vo fronte; zavrie ho až atomický claim na
      // strane Redisu (Lua skript), čo je samostatná úloha.
      return !(await ops.exists(keyClaimed(id)));
    },

    async putPending(context, id) {
      relayOnly("putPending");
      // Rovnaké TTL ako výsledok: po jeho expirácii nemá ukazovateľ na čo ukazovať.
      await ops.set(keyPending(context), id, TTL_SEC);
    },

    async pendingId(context) {
      relayOnly("pendingId");
      const v = await ops.get(keyPending(context));
      return v === null || v === "" ? null : v;
    },

    async clearPending(context) {
      relayOnly("clearPending");
      await ops.del(keyPending(context));
    },

    async beat(now) {
      daemonOnly("beat");
      await ops.set(KEY_BEAT, String(now), BEAT_TTL_SEC);
    },

    async isMacAlive(now) {
      relayOnly("isMacAlive");
      const raw = await ops.get(KEY_BEAT);
      if (raw === null) return false;
      const t = Number(raw);
      if (!Number.isFinite(t)) return false;
      return now - t < HEARTBEAT_MAX_AGE_MS;
    },
  };
}
