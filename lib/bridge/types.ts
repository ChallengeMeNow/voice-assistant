export type Job = { id: string; context: string; text: string };
export type JobResult = { id: string; reply: string };

/**
 * Front úloh medzi cloudovým relé a démonom na Macu.
 *
 * Dve implementácie (pozri queue.ts): `restBridge` pre relé (krátke funkcie na
 * Verceli, REST) a `tcpBridge` pre démona (blokujúci BRPOP cez ioredis).
 * Metóda, ktorú daný transport nevie obslúžiť, vyhodí chybu.
 *
 * Doručenie je at-most-once: `claim` úlohu z frontu odstráni skôr, než sa
 * spracuje, takže pád démona po vybratí úlohu stratí.
 */
export interface BridgeStore {
  enqueue(job: Job): Promise<void>;
  claim(timeoutMs: number): Promise<Job | null>; // vyberie úlohu z frontu, at-most-once
  putResult(r: JobResult): Promise<void>;
  takeResult(id: string, timeoutMs: number): Promise<JobResult | null>;
  /**
   * true = úlohu sme atomicky vybrali z frontu A nikto ju neprevzal, takže ju Mac nikdy
   * nevykoná; iba vtedy smie relé pustiť cloud (R29 + R33). false = nechaj Mac dorobiť.
   */
  dropIfUnclaimed(id: string): Promise<boolean>;
  /**
   * R35: ukazovateľ na úlohu, ktorej odpoveď relé nestihlo prečítať, per kontext rozhovoru.
   * Ďalšia požiadavka v tom istom kontexte podľa neho odpoveď dopovie, aby práca Macu
   * neskončila nikým neprečítaná (a aby používateľ povel nezopakoval a nevykonal ho druhý raz).
   */
  putPending(context: string, id: string): Promise<void>;
  pendingId(context: string): Promise<string | null>; // bez mazania; maže sa až po spotrebovaní
  clearPending(context: string): Promise<void>;
  beat(now: number): Promise<void>;
  isMacAlive(now: number): Promise<boolean>; // true ak heartbeat mladší ako 90 s
}

export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_MAX_AGE_MS = 90_000;
