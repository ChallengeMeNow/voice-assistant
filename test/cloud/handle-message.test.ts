import { describe, it, expect } from "vitest";
import { handleMessage, MAC_WAIT_MS, MAC_BUSY_REPLY, MAC_PROBE_MS, VERCEL_MAX_DURATION_MS } from "../../lib/handle-message.js";
import type { BridgeStore, Job, JobResult } from "../../lib/bridge/types.js";

const secret = "s".repeat(16);
const ok = { authorization: `Bearer ${secret}` };

describe("handleMessage", () => {
  it("401 bez tokenu", async () => {
    const r = await handleMessage({ rawBody: "{}" }, { secret, brain: async () => "x" });
    expect(r.status).toBe(401);
  });
  it("400 nevalidný JSON", async () => {
    const r = await handleMessage({ ...ok, rawBody: "{" }, { secret, brain: async () => "x" });
    expect(r.status).toBe(400);
  });
  it("400 prázdny text", async () => {
    const r = await handleMessage({ ...ok, rawBody: JSON.stringify({ text: "  " }) }, { secret, brain: async () => "x" });
    expect(r.status).toBe(400);
  });
  it("200 + reply, default kontext auto", async () => {
    let seen: [string, string] | null = null;
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async (c, t) => { seen = [c, t]; return "čau"; } },
    );
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ reply: "čau" });
    expect(seen).toEqual(["auto", "ahoj"]);
  });
  it("použije zadaný kontext", async () => {
    let ctx = "";
    await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t", context: "praca" }) },
      { secret, brain: async (c) => { ctx = c; return "x"; } },
    );
    expect(ctx).toBe("praca");
  });
  it("500 keď brain hodí", async () => {
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t" }) },
      { secret, brain: async () => { throw new Error("boom"); } },
    );
    expect(r.status).toBe(500);
  });
  it("voice:true pri úspechu TTS vráti LEN audio_b64 (bez reply)", async () => {
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj", voice: true }) },
      { secret, brain: async () => "čau", tts: async () => new Uint8Array([9, 9]) },
    );
    expect(r.status).toBe(200);
    const body = r.body as { reply?: string; audio_b64: string };
    expect(body.reply).toBeUndefined(); // reply len pri zlyhaní TTS — vetvy v skratke sa nepomiešajú
    expect(Buffer.from(body.audio_b64, "base64")).toEqual(Buffer.from([9, 9]));
  });
  it("voice:true bez TTS spadne späť na text", async () => {
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj", voice: true }) },
      { secret, brain: async () => "čau" },
    );
    expect(r.status).toBe(200);
    expect(r.audio).toBeUndefined();
    expect(r.body).toEqual({ reply: "čau" });
  });
  it("audio_b64: prepíše cez STT a text pošle mozgu", async () => {
    let brainGot = "";
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ audio_b64: "QUJD", voice: true }) },
      {
        secret,
        brain: async (_c, t) => { brainGot = t; return "čau"; },
        stt: async () => "Koľko mám dnes stretnutí?",
        tts: async () => new Uint8Array([1]),
      },
    );
    expect(brainGot).toBe("Koľko mám dnes stretnutí?");
    expect(r.status).toBe(200);
    expect((r.body as { audio_b64?: string }).audio_b64).toBeDefined();
  });

  it("audio_b64: prepis 'koniec' -> end flag, mozog sa nevolá", async () => {
    let brainCalled = false;
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ audio_b64: "QUJD" }) },
      { secret, brain: async () => { brainCalled = true; return "x"; }, stt: async () => "Koniec." },
    );
    expect(brainCalled).toBe(false);
    expect(r.body).toEqual({ end: 1 });
  });

  it("audio_b64: prázdny prepis (ticho/šum) -> end flag", async () => {
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ audio_b64: "QUJD" }) },
      { secret, brain: async () => "x", stt: async () => " . " },
    );
    expect(r.body).toEqual({ end: 1 });
  });

  it("audio_b64: chyba STT -> reply s hláškou (Apple fallback ju prečíta)", async () => {
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ audio_b64: "QUJD", voice: true }) },
      { secret, brain: async () => "x", stt: async () => { throw new Error("kaput"); } },
    );
    expect(r.status).toBe(200);
    expect(String((r.body as { reply: string }).reply)).toContain("Chyba prepisu");
  });

  it("audio_b64 bez STT deps -> 400", async () => {
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ audio_b64: "QUJD" }) },
      { secret, brain: async () => "x" },
    );
    expect(r.status).toBe(400);
  });

  it("keď TTS zlyhá, vráti text + tts_error", async () => {
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj", voice: true }) },
      { secret, brain: async () => "čau", tts: async () => { throw new Error("nope"); } },
    );
    expect(r.status).toBe(200);
    expect(r.audio).toBeUndefined();
    expect((r.body as { reply: string }).reply).toBe("čau");
  });
});

// ---------------------------------------------------------------------------
// Mostík na Mac (úloha 7): smerovanie podľa heartbeatu, fallback podľa dropIfUnclaimed.
// ---------------------------------------------------------------------------

type FakeCalls = {
  enqueued: Job[];
  takeResultArgs: Array<[string, number]>;
  dropCalls: string[];
  isMacAliveCalls: number;
  pendingReads: string[];
  putPending: Array<[string, string]>;
  clearPending: string[];
};

function fakeBridge(
  opts: {
    alive?: boolean | (() => boolean);
    result?: JobResult | null | ((id: string) => JobResult | null);
    /** Hotové výsledky podľa id; GETDEL semantika (každý sa dá prečítať raz). */
    results?: Record<string, string>;
    unclaimed?: boolean | ((call: number) => boolean);
    throwOn?: "isMacAlive" | "enqueue" | "takeResult";
    dropThrows?: boolean;
    putPendingThrows?: boolean;
    /** Predvyplnený ukazovateľ na čakajúcu úlohu (bridge:pending:<context>). */
    pending?: string;
  } = {},
): { store: BridgeStore; calls: FakeCalls } {
  const calls: FakeCalls = {
    enqueued: [],
    takeResultArgs: [],
    dropCalls: [],
    isMacAliveCalls: 0,
    pendingReads: [],
    putPending: [],
    clearPending: [],
  };
  const results = new Map(Object.entries(opts.results ?? {}));
  const pending = new Map<string, string>(opts.pending ? [["auto", opts.pending]] : []);
  const boom = (m: string) => {
    throw new Error(`fake ${m} zlyhal`);
  };
  const store: BridgeStore = {
    async isMacAlive() {
      calls.isMacAliveCalls += 1;
      if (opts.throwOn === "isMacAlive") boom("isMacAlive");
      const a = opts.alive ?? true;
      return typeof a === "function" ? a() : a;
    },
    async enqueue(job) {
      if (opts.throwOn === "enqueue") boom("enqueue");
      calls.enqueued.push(job);
    },
    async takeResult(id, timeoutMs) {
      calls.takeResultArgs.push([id, timeoutMs]);
      if (results.has(id)) {
        const reply = results.get(id)!;
        results.delete(id);
        return { id, reply };
      }
      if (opts.throwOn === "takeResult") boom("takeResult");
      const r = opts.result ?? null;
      return typeof r === "function" ? r(id) : r;
    },
    async dropIfUnclaimed(id) {
      calls.dropCalls.push(id);
      if (opts.dropThrows) boom("dropIfUnclaimed");
      const u = opts.unclaimed ?? false;
      return typeof u === "function" ? u(calls.dropCalls.length) : u;
    },
    async putPending(context, id) {
      calls.putPending.push([context, id]);
      if (opts.putPendingThrows) boom("putPending");
      pending.set(context, id);
    },
    async pendingId(context) {
      calls.pendingReads.push(context);
      return pending.get(context) ?? null;
    },
    async clearPending(context) {
      calls.clearPending.push(context);
      pending.delete(context);
    },
    async claim() {
      throw new Error("claim patrí démonovi");
    },
    async putResult() {
      throw new Error("putResult patrí démonovi");
    },
    async beat() {
      throw new Error("beat patrí démonovi");
    },
  };
  return { store, calls };
}

/**
 * Sekvenčné id (NOVA-1, NOVA-2, …): každé volanie askMac si pýta jedno id, takže v teste s
 * viacerými povelmi za sebou majú povely rozlíšiteľné id. Invariant arbitráže tým nestojí —
 * dopovedanie už žiadne vlastné id nevyrába.
 */
function seqId(): () => string {
  let n = 0;
  return () => `NOVA-${++n}`;
}

describe("handleMessage — mostík na Mac", () => {
  it("keď Mac žije, povel ide do frontu a cloudový mozog sa nezavolá", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({ alive: true, result: (id) => ({ id, reply: "hotovo" }) });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "pozri stav", context: "praca" }) },
      { secret, brain: async () => { brainCalled = true; return "cloud"; }, bridge: store },
    );
    expect(brainCalled).toBe(false);
    expect(calls.enqueued).toHaveLength(1);
    expect(calls.enqueued[0]).toMatchObject({ context: "praca", text: "pozri stav" });
    expect(calls.enqueued[0].id).toBeTruthy();
    expect(r.status).toBe(200);
    expect(String((r.body as { reply: string }).reply)).toContain("hotovo");
  });

  it("keď Mac nežije, ide dnešná cloudová cesta", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({ alive: false });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async () => { brainCalled = true; return "čau"; }, bridge: store },
    );
    expect(brainCalled).toBe(true);
    expect(calls.enqueued).toHaveLength(0);
    expect(r.status).toBe(200);
    expect((r.body as { venue: string }).venue).toBe("cloud");
  });

  it("keď Mac úlohu ani neprevzal, zahodí sa a odpovie cloud", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({ alive: true, result: null, unclaimed: true });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async () => { brainCalled = true; return "odpoveď"; }, bridge: store },
    );
    expect(brainCalled).toBe(true);
    expect(calls.dropCalls).toEqual([calls.enqueued[0].id]);
    expect(String((r.body as { reply: string }).reply)).toContain("cloud");
  });

  it("keď Mac úlohu prevzal ale nestihol, cloud ju NEzopakuje", async () => {
    let brainCalled = false;
    const { store } = fakeBridge({ alive: true, result: null, unclaimed: false });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "pošli mail Petrovi" }) },
      { secret, brain: async () => { brainCalled = true; return "poslané"; }, bridge: store },
    );
    expect(brainCalled).toBe(false);
    expect(r.status).toBe(200);
    const reply = String((r.body as { reply: string }).reply);
    expect(reply).toContain("spracúva");
    expect(reply).toContain("chvíľu");
  });

  it("odpoveď z Macu je označená, odkiaľ je", async () => {
    const { store } = fakeBridge({ alive: true, result: (id) => ({ id, reply: "tri maily" }) });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "čo mám v maile" }) },
      { secret, brain: async () => "x", bridge: store },
    );
    const body = r.body as { reply: string; venue: string };
    expect(body.venue).toBe("mac");
    expect(body.reply).toContain("Macu");
    expect(body.reply).toContain("tri maily");
  });

  // R29: o fallbacku rozhoduje VÝHRADNE dropIfUnclaimed, nikdy isMacAlive.
  // 30-sekundové okno: relé Mac vyhlási za mŕtvy pri 90 s, ale claim ho vydá do 120 s.
  it("Mac medzitým vyhlásený za mŕtveho, ale úlohu prevzal — cloud sa NEspustí", async () => {
    let brainCalled = false;
    let aliveNow = true;
    const { store, calls } = fakeBridge({
      alive: () => aliveNow,
      result: () => {
        aliveNow = false; // heartbeat vypršal počas čakania (vek > 90 s)
        return null;
      },
      unclaimed: false, // ale démon ju už má (BRPOP prebehol do 120 s)
    });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "zmerguj PR" }) },
      { secret, brain: async () => { brainCalled = true; return "zmergované"; }, bridge: store },
    );
    expect(brainCalled).toBe(false);
    // dve volania arbitráže: skorá sonda (R36) a po vypršaní čakania — obe false
    expect(calls.dropCalls).toEqual([calls.enqueued[0].id, calls.enqueued[0].id]);
    expect(String((r.body as { reply: string }).reply)).toContain("spracúva");
  });

  it("čakanie na Mac je pod stropom Vercelu aj s rezervou a rozdelí sa sondou", async () => {
    expect(MAC_WAIT_MS).toBeLessThanOrEqual(240_000); // runner na Macu má vlastný strop 240 s
    expect(VERCEL_MAX_DURATION_MS - MAC_WAIT_MS).toBeGreaterThanOrEqual(60_000); // rezerva na odpoveď
    expect(MAC_PROBE_MS).toBeGreaterThanOrEqual(5_000); // nad latenciou prevzatia (BRPOP, ms)
    expect(MAC_PROBE_MS).toBeLessThanOrEqual(10_000); // a stále snesiteľné ticho v aute
    expect(MAC_PROBE_MS).toBeLessThan(MAC_WAIT_MS);
    // sonda povie 'robí na tom' (false), po vypršaní tiež -> prejdú obe čakania
    const { store, calls } = fakeBridge({ alive: true, result: null, unclaimed: false });
    await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t" }) },
      { secret, brain: async () => "x", bridge: store },
    );
    const waits = calls.takeResultArgs.map(([, ms]) => ms);
    expect(waits).toEqual([MAC_PROBE_MS, MAC_WAIT_MS - MAC_PROBE_MS]);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(MAC_WAIT_MS); // dohromady nikdy viac
  });

  it("relé nerozhoduje podľa obsahu povelu — programovanie aj mail idú rovnako na Mac", async () => {
    for (const text of ["uprav funkciu v repe", "pošli mail Petrovi", "koľko mám stretnutí"]) {
      const { store, calls } = fakeBridge({ alive: true, result: (id) => ({ id, reply: "ok" }) });
      await handleMessage(
        { ...ok, rawBody: JSON.stringify({ text }) },
        { secret, brain: async () => { throw new Error("cloud sa nemal volať"); }, bridge: store },
      );
      expect(calls.enqueued.map((j) => j.text)).toEqual([text]);
    }
  });

  it("zlyhanie mostíka pred zaradením (isMacAlive) nechá odpovedať cloud", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({ throwOn: "isMacAlive" });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async () => { brainCalled = true; return "čau"; }, bridge: store },
    );
    expect(brainCalled).toBe(true);
    expect(calls.enqueued).toHaveLength(0);
    expect(r.status).toBe(200);
  });

  it("zlyhanie mostíka PO zaradení cloud nespustí, kým arbitráž nepovie, že úloha je zahodená", async () => {
    let brainCalled = false;
    const { store } = fakeBridge({ alive: true, throwOn: "takeResult", unclaimed: false });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "pošli mail" }) },
      { secret, brain: async () => { brainCalled = true; return "poslané"; }, bridge: store },
    );
    expect(brainCalled).toBe(false);
    expect(String((r.body as { reply: string }).reply)).toContain("spracúva");
  });

  it("zlyhanie mostíka PO zaradení + arbitráž potvrdí zahodenie -> cloud odpovie", async () => {
    let brainCalled = false;
    const { store } = fakeBridge({ alive: true, throwOn: "takeResult", unclaimed: true });
    await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async () => { brainCalled = true; return "čau"; }, bridge: store },
    );
    expect(brainCalled).toBe(true);
  });

  it("voice: odpoveď z Macu ide cez TTS a nesie značku miesta", async () => {
    let spoken = "";
    const { store } = fakeBridge({ alive: true, result: (id) => ({ id, reply: "hotovo" }) });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t", voice: true }) },
      {
        secret,
        brain: async () => "x",
        bridge: store,
        tts: async (t) => { spoken = t; return new Uint8Array([7]); },
      },
    );
    expect(spoken).toContain("Macu");
    expect(spoken).toContain("hotovo");
    const body = r.body as { audio_b64: string; venue: string; reply?: string };
    expect(body.venue).toBe("mac");
    expect(body.reply).toBeUndefined(); // vetvy v skratke sa nesmú pomiešať
    expect(Buffer.from(body.audio_b64, "base64")).toEqual(Buffer.from([7]));
  });

  it("audio_b64 'koniec' skončí rozhovor skôr, než sa mostík vôbec dotkne frontu", async () => {
    const { store, calls } = fakeBridge({ alive: true });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ audio_b64: "QUJD" }) },
      { secret, brain: async () => "x", stt: async () => "Koniec.", bridge: store },
    );
    expect(r.body).toEqual({ end: 1 });
    expect(calls.isMacAliveCalls).toBe(0);
    expect(calls.pendingReads).toHaveLength(0); // stop-slovo nestojí ani jeden príkaz Upstash
    expect(calls.enqueued).toHaveLength(0);
  });

  // Bezpečnostná vlastnosť: bez `bridge` sa handleMessage správa PRESNE ako dnes.
  describe("bez mostíka = dnešné chovanie, bit po bite", () => {
    it("text: telo je presne { reply } bez venue", async () => {
      const r = await handleMessage(
        { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
        { secret, brain: async () => "čau" },
      );
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ reply: "čau" }); // žiadne venue, žiadna značka v texte
      expect(Object.keys(r.body as object)).toEqual(["reply"]);
    });
    it("voice: telo je presne { audio_b64 } a TTS dostane nezmenený text mozgu", async () => {
      let spoken = "";
      const r = await handleMessage(
        { ...ok, rawBody: JSON.stringify({ text: "ahoj", voice: true }) },
        { secret, brain: async () => "čau", tts: async (t) => { spoken = t; return new Uint8Array([1]); } },
      );
      expect(spoken).toBe("čau");
      expect(Object.keys(r.body as object)).toEqual(["audio_b64"]);
    });
    it("500 z mozgu ostáva 500 s rovnakým telom", async () => {
      const r = await handleMessage(
        { ...ok, rawBody: JSON.stringify({ text: "t" }) },
        { secret, brain: async () => { throw new Error("boom"); } },
      );
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ error: "brain_failed", detail: "Error: boom" });
    });
  });

  // ---- R36: skorá sonda ----
  it("zaneprázdnený Mac: sonda po 6 s prepne na cloud, nečaká sa 90 s", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({ alive: true, result: null, unclaimed: true });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async () => { brainCalled = true; return "odpoveď"; }, bridge: store },
    );
    expect(brainCalled).toBe(true);
    // jediné čakanie bolo to krátke; na 90 s sa vôbec nedošlo
    expect(calls.takeResultArgs.map(([, ms]) => ms)).toEqual([MAC_PROBE_MS]);
    expect(calls.dropCalls).toHaveLength(1);
    expect((r.body as { venue: string }).venue).toBe("cloud");
  });

  it("Mac na úlohe naozaj robí: sonda čakanie nezhodí a odpoveď z Macu dorazí", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({
      alive: true,
      // prvé (krátke) čakanie nič, druhé už prinesie odpoveď
      result: (id) => (calls.takeResultArgs.length >= 2 ? { id, reply: "hotovo" } : null),
      unclaimed: false,
    });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "dokonči to" }) },
      { secret, brain: async () => { brainCalled = true; return "cloud"; }, bridge: store },
    );
    expect(brainCalled).toBe(false);
    expect(calls.takeResultArgs.map(([, ms]) => ms)).toEqual([MAC_PROBE_MS, MAC_WAIT_MS - MAC_PROBE_MS]);
    const body = r.body as { reply: string; venue: string };
    expect(body.venue).toBe("mac");
    expect(body.reply).toContain("hotovo");
  });

  // ---- R35: dopovedanie predchádzajúceho povelu ----
  it("odpoveď na predchádzajúci povel sa dopovie ako prefix a nový povel ide normálnym čakaním", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({
      alive: true,
      pending: "STARA",
      results: { STARA: "tri nové maily" },
      result: null,
    });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "a čo kalendár" }) },
      { secret, brain: async () => { brainCalled = true; return "cloud"; }, bridge: store, newId: seqId() },
    );
    expect(brainCalled).toBe(false);
    const body = r.body as { reply: string; venue: string };
    expect(body.reply).toContain("predchádzajúci povel");
    expect(body.reply).toContain("tri nové maily");
    expect(body.venue).toBe("mac");
    // nový povel je vo fronte, čaká sa naň normálne (sonda + zvyšok) a ukazovateľ sa zapíše
    // až keď vyprší aj on (F1)
    expect(calls.enqueued.map((j) => [j.id, j.text])).toEqual([["NOVA-1", "a čo kalendár"]]);
    expect(calls.takeResultArgs.map(([id]) => id)).toEqual(["STARA", "NOVA-1", "NOVA-1"]);
    expect(calls.putPending).toEqual([["auto", "NOVA-1"]]);
  });

  it("čakajúca úloha ešte nemá výsledok: ukazovateľ sa nezmaže a povel ide normálne na Mac", async () => {
    const { store, calls } = fakeBridge({
      alive: true,
      pending: "STARA", // výsledok ešte nedorazil (results prázdne)
      result: (id) => (id === "NOVA" ? { id, reply: "hotovo" } : null),
    });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "nový povel" }) },
      { secret, brain: async () => "cloud", bridge: store, newId: () => "NOVA" },
    );
    expect(calls.clearPending).toEqual([]); // ukazovateľ ostáva, odpoveď môže ešte doraziť
    expect(calls.putPending).toEqual([]);
    expect(String((r.body as { reply: string }).reply)).toContain("hotovo");
  });

  // R40: nič nebolo zaradené, takže cloud je bezpečný a povel sa nesmie zahodiť —
  // používateľ v aute ho nemá hovoriť druhý raz.
  it("dopovedanie keď Mac medzitým umrel: starú odpoveď dopovie a NOVÝ povel vybaví cloud", async () => {
    let brainGot: [string, string] | null = null;
    const { store, calls } = fakeBridge({ alive: false, pending: "STARA", results: { STARA: "tri maily" } });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "a čo kalendár" }) },
      { secret, brain: async (c, t) => { brainGot = [c, t]; return "dve stretnutia"; }, bridge: store },
    );
    expect(brainGot).toEqual(["auto", "a čo kalendár"]); // nový povel sa nezahodil
    expect(calls.enqueued).toEqual([]);
    expect(calls.clearPending).toEqual(["auto"]);
    const body = r.body as { reply: string; venue: string };
    expect(body.venue).toBe("cloud");
    expect(body.reply).toContain("tri maily"); // dopovedaná odpoveď z Macu ide prvá
    expect(body.reply).toContain("Z cloudu");
    expect(body.reply).toContain("dve stretnutia");
    expect(body.reply.indexOf("tri maily")).toBeLessThan(body.reply.indexOf("dve stretnutia"));
  });

  it("po vypršaní čakania sa zapíše ukazovateľ s id tej úlohy (inak by odpoveď nikto neprečítal)", async () => {
    const { store, calls } = fakeBridge({ alive: true, result: null, unclaimed: false });
    await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "dlhá úloha", context: "praca" }) },
      { secret, brain: async () => "x", bridge: store },
    );
    expect(calls.putPending).toEqual([["praca", calls.enqueued[0].id]]);
  });

  it("ukazovateľ sa NEzapíše, keď úlohu nikto neprevzal (odpovedal cloud)", async () => {
    const { store, calls } = fakeBridge({ alive: true, result: null, unclaimed: true });
    await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t" }) },
      { secret, brain: async () => "x", bridge: store },
    );
    expect(calls.putPending).toEqual([]);
  });

  // ---- R41: dopovedaná odpoveď sa nesmie stratiť, ani keď cloud spadne ----
  it("cloud po dopovedaní zlyhá: vráti 200 s odpoveďou Macu, nie 500 bez nej", async () => {
    const { store, calls } = fakeBridge({ alive: false, pending: "STARA", results: { STARA: "tri maily" } });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "a čo kalendár" }) },
      { secret, brain: async () => { throw new Error("boom"); }, bridge: store },
    );
    expect(r.status).toBe(200); // 500 by tú odpoveď zahodilo navždy (GETDEL ju už vybral)
    const reply = String((r.body as { reply: string }).reply);
    expect(reply).toContain("tri maily");
    expect(reply).toContain("povedz mi ho prosím znova");
    expect(calls.clearPending).toEqual(["auto"]); // ukazovateľ je zmazaný, nemá kto vyzdvihnúť
  });

  it("voice: aj po zlyhaní cloudu po dopovedaní ide odpoveď Macu do TTS", async () => {
    let spoken = "";
    const { store } = fakeBridge({ alive: false, pending: "STARA", results: { STARA: "tri maily" } });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t", voice: true }) },
      {
        secret,
        brain: async () => { throw new Error("boom"); },
        bridge: store,
        tts: async (t) => { spoken = t; return new Uint8Array([3]); },
      },
    );
    expect(spoken).toContain("tri maily");
    expect((r.body as { audio_b64?: string }).audio_b64).toBeDefined();
  });

  // ---- oddeľovač viet (text ide do hlasu) ----
  it("vety sa pri dopovedaní nezlejú a bodka sa nezdvojí", async () => {
    const bezBodky = fakeBridge({ alive: false, pending: "STARA", results: { STARA: "tri maily" } });
    const r1 = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t" }) },
      { secret, brain: async () => "dve stretnutia", bridge: bezBodky.store },
    );
    expect(String((r1.body as { reply: string }).reply)).toBe(
      "Dopovedám predchádzajúci povel, na Macu: tri maily. Mac je medzitým vypnutý. Z cloudu: dve stretnutia",
    );
    const sBodkou = fakeBridge({ alive: false, pending: "STARA", results: { STARA: "Hotovo." } });
    const r2 = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t" }) },
      { secret, brain: async () => "x", bridge: sBodkou.store },
    );
    expect(String((r2.body as { reply: string }).reply)).toContain("Hotovo. Mac je medzitým vypnutý.");
    expect(String((r2.body as { reply: string }).reply)).not.toContain("..");
  });

  it("dopovedanie + nový povel vyprší: stará odpoveď ide pred hlásením, vety sú oddelené", async () => {
    const { store } = fakeBridge({
      alive: true,
      pending: "STARA",
      results: { STARA: "tri maily" },
      result: null,
      unclaimed: false,
    });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t" }) },
      { secret, brain: async () => "x", bridge: store, newId: seqId() },
    );
    expect(String((r.body as { reply: string }).reply)).toBe(
      `Dopovedám predchádzajúci povel, na Macu: tri maily. ${MAC_BUSY_REPLY}`,
    );
  });

  // ---- R39: aj cesta dopovedania musí prejsť arbitrážou ----
  // Príznak 'mohlo sa zaradiť' sa nastavuje PRED enqueue v askMac (dopovedanie ide tou istou
  // cestou ako každý povel). Bez toho by chyba obišla arbitráž úplne a cloud by vykonal povel, ktorý
  // už môže ležať vo fronte na Macu -> mail dvakrát.
  it("výnimka z enqueue pri dopovedaní: cloud sa nespustí, arbitruje sa nový povel A stará odpoveď NEZMIZNE (F2)", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({
      alive: true,
      pending: "STARA",
      results: { STARA: "Odoslané Petrovi" },
      throwOn: "enqueue",
      unclaimed: false,
    });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "pošli mail Petrovi" }) },
      { secret, brain: async () => { brainCalled = true; return "mail poslaný"; }, bridge: store, newId: seqId() },
    );
    expect(brainCalled).toBe(false);
    expect(calls.dropCalls).toEqual(["NOVA-1"]);
    expect(calls.putPending.map(([, id]) => id)).toEqual(["NOVA-1"]);
    const reply = String((r.body as { reply: string }).reply);
    expect(reply).toContain("nezopakoval");
    // Dopovedaná odpoveď je už GETDEL-om vybratá a nikde inde neexistuje: ak by tu chýbala,
    // používateľ by sa nikdy nedozvedel, že mail odišiel (nevratná akcia by bola zatajená).
    expect(reply).toContain("Odoslané Petrovi");
    expect(reply.indexOf("Odoslané Petrovi")).toBeLessThan(reply.indexOf("nezopakoval"));
  });

  it("výnimka z isMacAlive po vyzdvihnutí starej odpovede: cloud ju predradí (F2, fallback vetva)", async () => {
    const { store } = fakeBridge({
      alive: true,
      pending: "STARA",
      results: { STARA: "Odoslané Petrovi" },
      throwOn: "isMacAlive",
    });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async () => "čau", bridge: store },
    );
    const reply = String((r.body as { reply: string }).reply);
    expect(reply).toContain("Odoslané Petrovi");
    expect(reply).toContain("Z cloudu: čau");
  });

  // ---- F1: dopovedanie nesmie natrvalo posúvať ukazovateľ ----
  it("tri povely za sebou po jednom vypršaní: dopovedanie je iba raz, nie nekonečná séria (F1)", async () => {
    const { store, calls } = fakeBridge({
      alive: true,
      pending: "ID1",
      results: { ID1: "odpoveď na prvý" },
      result: null, // nový povel ani jeden raz nedostane odpoveď včas
      unclaimed: false,
    });
    const run = async (t: string) =>
      String(
        ((await handleMessage(
          { ...ok, rawBody: JSON.stringify({ text: t }) },
          { secret, brain: async () => "cloud", bridge: store, newId: seqId() },
        )).body as { reply: string }).reply,
      );
    const r1 = await run("povel 2");
    const r2 = await run("povel 3");
    const r3 = await run("povel 4");
    expect(r1).toContain("Dopovedám predchádzajúci povel");
    expect(r1).toContain("odpoveď na prvý");
    // Ďalšie dva nemajú čo dopovedať: ukazovateľ ukazuje na povel, ktorý ešte nemá výsledok.
    expect(r2).not.toContain("Dopovedám");
    expect(r3).not.toContain("Dopovedám");
    // Každý povel šiel do frontu sám za seba a nikdy nie na cloud.
    expect(calls.enqueued.map((j) => j.text)).toEqual(["povel 2", "povel 3", "povel 4"]);
    expect(r2).toBe(MAC_BUSY_REPLY);
    expect(r3).toBe(MAC_BUSY_REPLY);
  });

  it("dopovedanie nezapíše ukazovateľ naslepo: kým nový povel nevyprší, ukazovateľ je zmazaný (F1)", async () => {
    const { store, calls } = fakeBridge({
      alive: true,
      pending: "STARA",
      results: { STARA: "x" },
      result: (id) => ({ id, reply: "hotovo" }),
    });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t" }) },
      { secret, brain: async () => "cloud", bridge: store, newId: seqId() },
    );
    expect(calls.putPending).toEqual([]);
    expect(calls.clearPending).toEqual(["auto"]);
    const reply = String((r.body as { reply: string }).reply);
    expect(reply).toContain("Dopovedám predchádzajúci povel");
    expect(reply).toContain("Na Macu: hotovo");
  });

  it("výnimka z putPending po dopovedaní a vypršaní: cloud sa tiež nespustí", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({
      alive: true,
      pending: "STARA",
      results: { STARA: "stará odpoveď" },
      putPendingThrows: true,
      unclaimed: false,
    });
    await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "pošli mail Petrovi" }) },
      { secret, brain: async () => { brainCalled = true; return "mail poslaný"; }, bridge: store, newId: seqId() },
    );
    expect(calls.enqueued.map((j) => j.id)).toEqual(["NOVA-1"]); // zaradené bolo
    expect(brainCalled).toBe(false);
    expect([...new Set(calls.dropCalls)]).toEqual(["NOVA-1"]);
    expect([...new Set(calls.putPending.map(([, id]) => id))]).toEqual(["NOVA-1"]);
  });

  it("výnimka pri dopovedaní + arbitráž potvrdí zahodenie -> cloud odpovie", async () => {
    let brainCalled = false;
    const { store } = fakeBridge({
      alive: true,
      pending: "STARA",
      results: { STARA: "stará odpoveď" },
      throwOn: "enqueue",
      unclaimed: true,
    });
    await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async () => { brainCalled = true; return "čau"; }, bridge: store },
    );
    expect(brainCalled).toBe(true);
  });

  // ---- R37a: maybeQueued musí byť nastavené PRED enqueue ----
  it("výnimka z enqueue: cloud sa nespustí, kým arbitráž nepotvrdí zahodenie", async () => {
    let brainCalled = false;
    const { store, calls } = fakeBridge({ alive: true, throwOn: "enqueue", unclaimed: false });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "pošli mail" }) },
      { secret, brain: async () => { brainCalled = true; return "poslané"; }, bridge: store },
    );
    // LPUSH mohol prejsť a odpoveď sa stratiť -> arbitráž sa MUSÍ spýtať
    expect(calls.dropCalls).toHaveLength(1);
    expect(brainCalled).toBe(false);
    // aj tu platí R35: ak Mac na úlohe robí, jej odpoveď má kto vyzdvihnúť
    expect(calls.putPending).toEqual([["auto", calls.dropCalls[0]]]);
    expect(String((r.body as { reply: string }).reply)).toContain("nezopakoval");
  });

  it("výnimka z enqueue + arbitráž potvrdí zahodenie -> cloud odpovie", async () => {
    let brainCalled = false;
    const { store } = fakeBridge({ alive: true, throwOn: "enqueue", unclaimed: true });
    await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "ahoj" }) },
      { secret, brain: async () => { brainCalled = true; return "čau"; }, bridge: store },
    );
    expect(brainCalled).toBe(true);
  });

  it("výnimka aj z arbitráže: cloud sa nespustí (neistotu priznáme textom)", async () => {
    let brainCalled = false;
    const { store } = fakeBridge({ alive: true, throwOn: "takeResult", dropThrows: true });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "zmerguj PR" }) },
      { secret, brain: async () => { brainCalled = true; return "zmergované"; }, bridge: store },
    );
    expect(brainCalled).toBe(false);
    const reply = String((r.body as { reply: string }).reply);
    expect(reply).toContain("Pravdepodobne"); // netvrdíme fakt, ktorý nevieme (R37b)
    expect(reply).toContain("nezopakoval");
  });

  it("aj v cloudovej vetve s mostíkom zostáva 500 pri zlyhaní mozgu", async () => {
    const { store } = fakeBridge({ alive: false });
    const r = await handleMessage(
      { ...ok, rawBody: JSON.stringify({ text: "t" }) },
      { secret, brain: async () => { throw new Error("boom"); }, bridge: store },
    );
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: "brain_failed", detail: "Error: boom" });
  });
});
