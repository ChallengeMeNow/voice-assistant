import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeWidgetServer, type WidgetDeps } from "../../mac/widget/server.js";
import type { KbStore } from "../../lib/kb/store/drive.js";

const T0 = Date.parse("2026-12-08T15:00:00.000Z");

const store: KbStore = { list: async () => ["dane.md"], get: async () => null, put: async () => {} };

let stop: (() => Promise<void>) | null = null;
afterEach(async () => {
  if (stop) await stop();
  stop = null;
});

function reposRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "widget-srv-"));
  mkdirSync(join(d, "a", ".git"), { recursive: true });
  return d;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function start(over: Partial<WidgetDeps> = {}) {
  const deps: WidgetDeps = {
    localDir: mkdtempSync(join(tmpdir(), "widget-srv-stav-")),
    store,
    reposRoot: reposRoot(),
    now: () => T0,
    ...over,
  };
  const srv = makeWidgetServer(deps);
  const port = await srv.listen(0);
  stop = () => srv.close();
  return { port, deps };
}

describe("widget server", () => {
  it("GET /stav vráti JSON so stavom, témami a repozitármi", async () => {
    const { port } = await start({ run: async (_c, args) => (args.includes("log") ? "2026-12-08T10:00:00+01:00" : "") });
    const res = await fetch(`http://127.0.0.1:${port}/stav`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(((await res.json()) as { state?: string }).state).toBe("pokoj");

    // Témy a sken sa merajú na pozadí — stránka sa pýta každé 2 s, tu stačí jedno obnovenie.
    await sleep(50);
    const body = (await (await fetch(`http://127.0.0.1:${port}/stav`)).json()) as Record<string, unknown>;
    expect(body.topics).toEqual(["dane.md"]);
    expect(Array.isArray(body.repos)).toBe(true);
    expect(body.topicsAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.reposAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("odpoveď nesie localDir, z ktorého stav čítala", async () => {
    const { port, deps } = await start();
    const body = (await (await fetch(`http://127.0.0.1:${port}/stav`)).json()) as { localDir?: string };
    expect(body.localDir).toBe(deps.localDir);
  });

  it("sken repozitárov sa nerobí pri každej požiadavke", async () => {
    let calls = 0;
    const { port } = await start({
      run: async (_c, args) => {
        if (args.includes("log")) calls++;
        return args.includes("log") ? "2026-12-08T10:00:00+01:00" : "";
      },
    });
    await fetch(`http://127.0.0.1:${port}/stav`);
    const after = calls;
    await fetch(`http://127.0.0.1:${port}/stav`);
    expect(calls).toBe(after);
  });

  it("stav hovori sa dá v sonde zapnúť ručne", async () => {
    const { port } = await start();
    const body = (await (await fetch(`http://127.0.0.1:${port}/stav?hovori=1`)).json()) as { state?: string };
    expect(body.state).toBe("hovori");
  });

  it("GET / vráti HTML stránku", async () => {
    const { port } = await start();
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(await res.text()).toContain("<canvas");
  });

  it("neznáma cesta vráti 404 a nič neprezradí", async () => {
    const { port } = await start();
    const res = await fetch(`http://127.0.0.1:${port}/../../etc/passwd`);
    expect(res.status).toBe(404);
    expect((await res.text()).length).toBe(0);
  });

  // I4 z finálnej recenzie: sken všetkých repozitárov stojí sekundy a s visiacim gitom až 10 s.
  // Odpoveď na to nesmie čakať — inak guľa zamrzne presne vtedy, keď je čo ukázať.
  it("prvá požiadavka nečaká na sken repozitárov, dôvod povie", async () => {
    const { port } = await start({
      run: async (_c, args) => {
        await sleep(400);
        return args.includes("log") ? "2026-12-08T10:00:00+01:00" : "";
      },
    });
    const t0 = Date.now();
    const body = (await (await fetch(`http://127.0.0.1:${port}/stav`)).json()) as Record<string, unknown>;
    expect(Date.now() - t0).toBeLessThan(300);
    expect(body.repos).toBeUndefined();
    expect(body.reposError).toBeTruthy();
  });

  it("dve súčasné požiadavky nespustia dva skeny", async () => {
    let logs = 0;
    const { port } = await start({
      run: async (_c, args) => {
        if (args.includes("log")) logs++;
        await sleep(200);
        return args.includes("log") ? "2026-12-08T10:00:00+01:00" : "";
      },
    });
    await Promise.all([fetch(`http://127.0.0.1:${port}/stav`), fetch(`http://127.0.0.1:${port}/stav`)]);
    await sleep(500);
    expect(logs).toBe(1); // jeden repozitár v koreni, teda presne jeden `git log`
  });

  // I5: timeout prestane čakať, ale beh list() nezruší. Bez tejto deduplikácie by každé
  // 2-sekundové obnovenie stránky začalo nový dopyt na Drive a tie by sa kopili.
  it("kým visí dopyt na Drive, ďalšie požiadavky nezačnú nový", async () => {
    let lists = 0;
    const visi: KbStore = {
      list: () => {
        lists++;
        return new Promise<string[]>(() => {});
      },
      get: async () => null,
      put: async () => {},
    };
    const { port } = await start({ store: visi });
    const first = (await (await fetch(`http://127.0.0.1:${port}/stav`)).json()) as { topicsError?: string };
    expect(first.topicsError).toMatch(/neodpovedal/);
    await fetch(`http://127.0.0.1:${port}/stav`);
    await fetch(`http://127.0.0.1:${port}/stav`);
    expect(lists).toBe(1);
  });

  it("bez znalostnej bázy vráti 200 a dôvod, nie chybu servera", async () => {
    const { port } = await start({ store: null });
    const res = await fetch(`http://127.0.0.1:${port}/stav`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { state?: string }).state).toBe("pokoj"); // zvyšok odpovede dorazí
    await sleep(50);
    const body = (await (await fetch(`http://127.0.0.1:${port}/stav`)).json()) as Record<string, unknown>;
    expect(body.topics).toBeUndefined();
    expect(body.topicsError).toMatch(/KB_SUBJECT/);
  });

  it("po vypršaní cache sa sken zopakuje", async () => {
    let logs = 0;
    let t = T0;
    const { port } = await start({
      now: () => t,
      reposCacheMs: 10_000,
      run: async (_c, args) => {
        if (args.includes("log")) logs++;
        return args.includes("log") ? "2026-12-08T10:00:00+01:00" : "";
      },
    });
    await fetch(`http://127.0.0.1:${port}/stav`);
    await sleep(50);
    expect(logs).toBe(1);
    await fetch(`http://127.0.0.1:${port}/stav`);
    await sleep(50);
    expect(logs).toBe(1); // v rámci cache
    t = T0 + 11_000;
    await fetch(`http://127.0.0.1:${port}/stav`);
    await sleep(50);
    expect(logs).toBe(2);
  });
});
