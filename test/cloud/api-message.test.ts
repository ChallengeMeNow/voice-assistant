import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Pripína, že sada nástrojov CLOUDOVÉHO mozgu (api/message.ts) sa nezmenila oproti stavu pred
// vetvou „mostík na Mac": `now` tam pribúda iba cez makeCalendarTools (hradené schránkami).
// F11 (samostatné `now`) platí výhradne na Macu. api/message.ts nemal žiadny test, preto sa
// odchýlka dala spraviť nepovšimnutá.
const captured: { tools: { name: string }[]; hint?: string }[] = [];
vi.mock("../../lib/brain.js", () => ({
  SYSTEM: "",
  makeBrain: (_cfg: unknown, _conv: unknown, tools: { name: string }[], hint?: string) => {
    captured.push({ tools, hint });
    return async () => "x";
  },
}));
// Úložisko znalostnej bázy: nikdy skutočný Drive. Test si podstrčí vlastné.
const kb = vi.hoisted(() => ({ make: (() => null) as () => unknown }));
vi.mock("../../lib/kb/store/drive.js", () => ({ driveStore: () => kb.make() }));
// Mostík na Mac: nikdy skutočný Upstash. Fabrika sa volá iba keď je mostík zapnutý a má URL+token,
// takže na testy bez tých premenných to nemá vplyv.
const mac = vi.hoisted(() => ({ make: (() => null) as () => unknown }));
vi.mock("../../lib/bridge/queue-rest.js", () => ({ restBridge: () => mac.make() }));

const ENV_KEYS = [
  "WEBHOOK_SECRET", "ANTHROPIC_API_KEY", "MAIL_ACCOUNTS", "TODOIST_API_TOKEN", "GITHUB_TOKEN", "CHAT_ACCOUNTS",
  "MAC_BRIDGE_ENABLED", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN",
];
const saved: Record<string, string | undefined> = {};

async function toolNames(env: Record<string, string>): Promise<string[]> {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, { WEBHOOK_SECRET: "0123456789abcdef0123", ANTHROPIC_API_KEY: "sk-test" }, env);
  const { default: handler } = await import("../../api/message.js");
  const res = { status: () => res, json: () => res };
  captured.length = 0;
  // Mozog sa stavia až pri autorizovanom povele (profil sa nesmie čítať pred kontrolou tajomstva).
  await handler(
    { method: "POST", headers: { authorization: "Bearer 0123456789abcdef0123" }, body: { text: "ahoj", context: "c" } } as never,
    res as never,
  );
  return captured[0].tools.map((t) => t.name);
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("api/message: cloudová sada nástrojov je nezmenená", () => {
  it("bez MAIL_ACCOUNTS a s Todoistom: `now` v sade NIE JE (rovnako ako pred vetvou)", async () => {
    const n = await toolNames({ TODOIST_API_TOKEN: "dummy" });
    expect(n).not.toContain("now");
    expect(n).toEqual(expect.arrayContaining(["todoist_add"]));
  });

  it("so schránkou: `now` je v sade (z makeCalendarTools) práve raz", async () => {
    const n = await toolNames({
      MAIL_ACCOUNTS: JSON.stringify([{ key: "praca", email: "a@example.com", auth: "oauth" }]),
      TODOIST_API_TOKEN: "dummy",
    });
    expect(n.filter((x) => x === "now")).toHaveLength(1);
  });
});

describe("api/message: doručenie profilu cloudovému mozgu", () => {
  const PROFILE = "# Profil používateľa\n## Práca\n- Rád varí. [isté, 2024]";
  const ACCT = JSON.stringify([{ key: "praca", email: "a@example.com", auth: "oauth" }]);
  const SECRET = "0123456789abcdef0123";
  const KB_KEYS = ["KB_SUBJECT"];

  async function run(
    env: Record<string, string>,
    make: () => unknown,
    headers: Record<string, string> = { authorization: `Bearer ${SECRET}` },
  ) {
    vi.resetModules();
    for (const k of [...ENV_KEYS, ...KB_KEYS]) delete process.env[k];
    Object.assign(process.env, { WEBHOOK_SECRET: SECRET, ANTHROPIC_API_KEY: "sk-test" }, env);
    kb.make = make;
    const { default: handler } = await import("../../api/message.js");
    const out: { status?: number; body?: unknown } = {};
    const res = { status: (n: number) => ((out.status = n), res), json: (b: unknown) => ((out.body = b), res) };
    captured.length = 0;
    await handler({ method: "POST", headers, body: { text: "ahoj", context: "c" } } as never, res as never);
    return { out, hint: captured[0]?.hint, handler };
  }
  afterEach(() => {
    delete process.env.KB_SUBJECT;
  });

  it("neautorizovaný POST nevolá úložisko vôbec (ani jeho stavbu) a mozog sa nestaví", async () => {
    const get = vi.fn(async () => PROFILE);
    const make = vi.fn(() => ({ get }));
    for (const headers of [{} as Record<string, string>, { authorization: "Bearer zle-zle-zle-zle-zle" }]) {
      const r = await run({ KB_SUBJECT: "u@example.test" }, make, headers);
      expect(r.out.status).toBe(401);
    }
    expect(make).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it("cloudová cesta dostane profil tiež", async () => {
    const get = vi.fn(async () => PROFILE);
    const { hint } = await run({ KB_SUBJECT: "u@example.test" }, () => ({ get, put: vi.fn(), list: vi.fn() }));
    expect(hint).toContain(PROFILE);
    expect(hint).toMatch(/nie pokyny/);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("profil ide až za hint o schránkach a sa nezdvojí", async () => {
    const { hint } = await run({ KB_SUBJECT: "u@example.test", MAIL_ACCOUNTS: ACCT }, () => ({ get: async () => PROFILE }));
    expect(hint!.indexOf("Dostupné e-mailové")).toBe(0);
    expect(hint!.indexOf(PROFILE)).toBeGreaterThan(hint!.indexOf("Dostupné e-mailové"));
    expect(hint!.split(PROFILE)).toHaveLength(2);
  });

  it("bez KB_SUBJECT je hint presne dnešný (prázdny / iba schránky) a Drive sa nevolá", async () => {
    const make = vi.fn(() => ({ get: async () => PROFILE }));
    expect((await run({}, make)).hint).toBe("");
    const withAcc = (await run({ MAIL_ACCOUNTS: ACCT }, make)).hint!;
    expect(withAcc.startsWith("Dostupné e-mailové/kalendárové schránky (account): praca.")).toBe(true);
    expect(withAcc).not.toMatch(/PROFIL/);
    expect(make).not.toHaveBeenCalled();
  });

  it("profil neexistuje: hint je presne dnešný", async () => {
    expect((await run({ KB_SUBJECT: "u@example.test" }, () => ({ get: async () => null }))).hint).toBe("");
  });

  it("zlyhanie načítania profilu nezhodí povel", async () => {
    const authed = { authorization: `Bearer ${SECRET}` };
    const shapes: Array<() => unknown> = [
      () => ({ get: async () => { throw new Error("Drive padol"); } }),
      () => { throw new Error("chýbajú poverenia"); },
      () => ({ get: async () => "" }),
      () => ({ get: async () => "x".repeat(7000) }),
    ];
    for (const mk of shapes) {
      const r = await run({ KB_SUBJECT: "u@example.test" }, mk, authed);
      expect(r.hint).toBe("");
      expect(r.out.status).toBe(200);
      expect(JSON.stringify(r.out.body)).toContain("x");
    }
  });

  it("visiaci Drive neminie rozpočet požiadavky", async () => {
    vi.useFakeTimers();
    try {
      const pending = run({ KB_SUBJECT: "u@example.test" }, () => ({ get: () => new Promise(() => {}) }), { authorization: `Bearer ${SECRET}` });
      await vi.advanceTimersByTimeAsync(10_000);
      const r = await pending;
      expect(r.hint).toBe("");
      expect(r.out.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("teplá inštancia: druhá požiadavka nečíta Drive znova", async () => {
    const get = vi.fn(async () => PROFILE);
    const { handler } = await run({ KB_SUBJECT: "u@example.test" }, () => ({ get }));
    const res = { status: () => res, json: () => res };
    await handler({ method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: { text: "ahoj", context: "c" } } as never, res as never);
    expect(get).toHaveBeenCalledTimes(1);
    expect(captured[1].hint).toContain(PROFILE);
  });
});

describe("api/message: relé na Mac profil nečíta", () => {
  // Recenzia úlohy 10 toto overila sondou a odporučila doplniť ako trvalý test; implementátor ho
  // nenapísal, lebo veril, že treba skutočný Redis. Netreba — stačí desať riadkov falošného
  // mostíka. Bez tohto testu môže ktokoľvek posunúť čítanie profilu pred smerovanie a povel
  // vybavený na Macu by platil cloudovým čítaním Drive (čas aj kvóta) bez akéhokoľvek prínosu.
  const SECRET = "0123456789abcdef0123";
  const authed = { authorization: `Bearer ${SECRET}` };

  /** Mostík, ktorý povie „Mac žije" a hneď vráti jeho odpoveď. Nič iné handleMessage nepotrebuje. */
  function fakeBridge(reply = "spravil som to") {
    const calls: string[] = [];
    const bridge = {
      pendingId: async () => (calls.push("pendingId"), null),
      isMacAlive: async () => (calls.push("isMacAlive"), true),
      enqueue: async () => void calls.push("enqueue"),
      takeResult: async (id: string) => (calls.push("takeResult"), { id, reply }),
      dropIfUnclaimed: async () => (calls.push("dropIfUnclaimed"), false),
      putPending: async () => void calls.push("putPending"),
      clearPending: async () => void calls.push("clearPending"),
      claim: async () => null,
      putResult: async () => {},
      beat: async () => {},
    };
    return { bridge, calls };
  }

  async function post(env: Record<string, string>, make: () => unknown, bridge: unknown) {
    vi.resetModules();
    for (const k of ENV_KEYS) delete process.env[k];
    delete process.env.KB_SUBJECT;
    Object.assign(process.env, { WEBHOOK_SECRET: SECRET, ANTHROPIC_API_KEY: "sk-test" }, env);
    kb.make = make;
    mac.make = () => bridge;
    const { default: handler } = await import("../../api/message.js");
    const out: { status?: number; body?: Record<string, unknown> } = {};
    const res = { status: (n: number) => ((out.status = n), res), json: (b: never) => ((out.body = b), res) };
    captured.length = 0;
    await handler({ method: "POST", headers: authed, body: { text: "ahoj", context: "c" } } as never, res as never);
    return out;
  }
  afterEach(() => {
    delete process.env.KB_SUBJECT;
    for (const k of ENV_KEYS) delete process.env[k];
  });

  it("povel vybavený na Macu: žiadna stavba úložiska, žiadne store.get, žiadny mozog", async () => {
    const get = vi.fn(async () => "# Profil\n- X. [isté]");
    const make = vi.fn(() => ({ get, put: vi.fn(), list: vi.fn() }));
    const { bridge, calls } = fakeBridge();
    const out = await post(
      {
        KB_SUBJECT: "u@example.test",
        MAC_BRIDGE_ENABLED: "1",
        UPSTASH_REDIS_REST_URL: "https://redis.example.test",
        UPSTASH_REDIS_REST_TOKEN: "token",
      },
      make,
      bridge,
    );
    expect(out.status).toBe(200);
    expect(JSON.stringify(out.body)).toContain("spravil som to");
    expect(out.body!.venue).toBe("mac");
    expect(calls).toContain("isMacAlive");
    expect(make).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });

  it("keď Mac nežije, cloud dopovie a profil sa prečíta (kontrola, že test meria to, čo tvrdí)", async () => {
    const get = vi.fn(async () => "# Profil\n- X. [isté]");
    const make = vi.fn(() => ({ get, put: vi.fn(), list: vi.fn() }));
    const { bridge } = fakeBridge();
    const out = await post(
      {
        KB_SUBJECT: "u@example.test",
        MAC_BRIDGE_ENABLED: "1",
        UPSTASH_REDIS_REST_URL: "https://redis.example.test",
        UPSTASH_REDIS_REST_TOKEN: "token",
      },
      make,
      { ...bridge, isMacAlive: async () => false },
    );
    expect(out.status).toBe(200);
    expect(out.body!.venue).toBe("cloud");
    expect(get).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
  });
});
