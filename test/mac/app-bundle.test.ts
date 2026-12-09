import { beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";

// Zápis do process.env vrátane zložených priradení (=, ??=, ||=, &&=, +=, -=, *=, /=, %=, **=, |=, &=, ^=, <<=, >>=, >>>=); nie ===/!==/>=/<=.
const PROCESS_ENV_WRITE = /process\.env(?:\.\w+|\[[^\]]+\])?\s*(?:\?\?|\|\||&&|\*\*|<<|>>>|>>|[+\-*/%|&^])?=(?!=)/;

describe("regex zápisu do process.env — názov sedí s tým, čo chytá", () => {
  it.each([
    'process.env.X = "y"',
    'process.env.X ??= "y"',
    'process.env.X ||= "y"',
    'process.env.X &&= "y"',
    'process.env.PATH += ":x"',
    "process.env.N -= 1",
    "process.env.N *= 2",
    "process.env.N /= 2",
    "process.env.N %= 2",
    "process.env.N **= 2",
    "process.env.N |= 1",
    "process.env.N &= 1",
    "process.env.N ^= 1",
    "process.env.N <<= 1",
    "process.env.N >>= 1",
    "process.env.N >>>= 1",
    'process.env["X"] = "y"',
    "process.env = {}",
  ])("chytí %s", (src) => expect(src.match(PROCESS_ENV_WRITE)).not.toBeNull());
  it.each([
    'process.env.X === "y"',
    'process.env.X !== "y"',
    "process.env.N >= 1",
    "process.env.N <= 1",
    'const a = process.env.X || "d"',
    "if (process.env.JARVIS_CAPTURE) go()",
    "delete env[k]",
  ])("nechytí (správne, nie je to zápis) %s", (src) => expect(src.match(PROCESS_ENV_WRITE)).toBeNull());
  it.each([
    "const e = process.env; e.X = 1",
    "const { env } = process; env.X = 1",
  ])("ZNÁMA HRANICA: zápis cez alias sa NECHYTÍ (%s)", (src) => expect(src.match(PROCESS_ENV_WRITE)).toBeNull());
});

describe("bundle appky", () => {
  let code = "";
  let inputs: string[] = [];
  beforeAll(async () => {
    const r = await build({
      entryPoints: ["mac/app/main.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      write: false,
      metafile: true,
      outdir: "/tmp/jarvis-bundle-test",
      logLevel: "silent",
    });
    inputs = Object.keys(r.metafile.inputs);
    code = r.outputFiles[0].text;
  });

  it("bundle nie je prázdny (obsahuje snapshot.ts)", () => {
    expect(inputs.some((p) => p.endsWith("mac/widget/snapshot.ts"))).toBe(true);
  });
  // Pasca zmeraná v úlohe 5: moduly s „spusti sa, ak som vstupný súbor“ (import.meta.url === argv[1])
  // sa v bundle vyhodnotia ako vstupné (vstup je main.mjs) a pri štarte appky by sa rozbehli.
  it("neobsahuje moduly so samospúšťacím main()", () => {
    const bad = inputs.filter((p) => /mac\/(kb-batch|kb-mcp-server|mcp-server|daemon|widget\/server)\.ts$/.test(p));
    expect(bad).toEqual([]);
  });
  it("nepoužíva loadEnvFile (.env by sa sypal do process.env a zdedili by ho `git` procesy skenu)", () => {
    expect(code).not.toContain("loadEnvFile");
  });
  // Všetkých päť samospúšťacích modulov používa vzor `import.meta.url === pathToFileURL(process.argv[1])`.
  // Zoznam mien vyššie chytí len ich súbory; toto chytí vzor aj v novom module, ktorý v zozname nie je.
  it("v bundli nie je vzor process.argv[1] (samospúšťací modul by sa pri štarte appky rozbehol)", () => {
    expect(code).not.toContain("process.argv[1]");
  });
  it("main.ts volá prepareEnvForApp s processEnv: process.env (statická kontrola textu bundlu)", () => {
    expect(code).toMatch(/prepareEnvForApp\(\s*\{[^}]*processEnv:\s*process\.env\b/);
  });
  // STATICKÁ kontrola: hodnoty z Electronu, ktoré unit test nevidí (main.ts beží len v Electrone).
  it("main.ts podáva prepareEnvForApp packaged: app.isPackaged a appDir: here (statická kontrola)", () => {
    expect(code).toMatch(/packaged:\s*app\.isPackaged\b/);
    expect(code).toMatch(/appDir:\s*here\b/);
  });
  it("neobsahuje žiadny zápis do process.env (=, ??=, ||=, &&=, +=, …); scrub je `delete` a regex ho nechytá", () => {
    expect(code.match(PROCESS_ENV_WRITE)).toBeNull();
  });
  it("neobsahuje Object.assign(process.env, …)", () => {
    expect(code).not.toMatch(/Object\.assign\(\s*process\.env/);
  });
  // STATICKÁ kontrola textu bundlu, nie beh: scrub musí byť samostatný príkaz na najvyššej úrovni
  // (stĺpec 0, nie vnútri funkcie) a stáť pred app.whenReady(), teda skôr než vznikne okno a pomocné procesy.
  it("scrubProcessEnv(process.env) je príkaz na najvyššej úrovni pred app.whenReady() (statická kontrola)", () => {
    const m = /^scrubProcessEnv\(process\.env\);/m.exec(code);
    expect(m, "chýba top-level scrubProcessEnv(process.env);").not.toBeNull();
    const ready = code.indexOf("app.whenReady()");
    expect(ready).toBeGreaterThan(-1);
    expect(m!.index).toBeLessThan(ready);
  });
  // Pauza (zamknutie/uspatie) musí ísť cez createPauseControl: slučky + hover driver + renderer.
  it("gate je napojený na createPauseControl (pauza zastaví aj animáciu a hover driver; statická kontrola)", () => {
    expect(code).toMatch(/createPauseControl\(\{[^}]*driver,[^}]*loops:\s*\[cursorLoop,\s*senderLoop\]/);
    expect(code).toMatch(/createGate\(\{\s*stop:\s*pauseControl\.stop,\s*start:\s*pauseControl\.start\s*\}\)/);
    expect(code).toMatch(/send\("pauza",\s*paused\)/);
  });
  it("rozbalenie posiela rendereru kvadrant pred zmenou veľkosti (onExpand → send rozlozenie)", () => {
    expect(code).toMatch(/onExpand:\s*\(quadrant\)\s*=>\s*\{[^}]*send\("rozlozenie",\s*quadrant\)/);
  });
});

