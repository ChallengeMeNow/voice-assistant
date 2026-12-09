import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";

// Čo sa dá o balení otestovať bez toho, aby sa balilo: konfigurácia v package.json a to, čo bundle
// za behu skutočne importuje z node_modules. Samotné `.app` (že nabehne, nájde .env) sa testom
// overiť nedá — to sa overuje spustením (pozri docs/jarvis-app.md).
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as {
  packages: Record<string, { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }>;
};

/** Tranzitívna obálka balíkov z package-lock.json: kľúče typu "node_modules/a/node_modules/b". */
function closure(roots: string[]): string[] {
  const seen = new Set<string>();
  const resolve = (name: string, from: string): string | null => {
    for (let base = from; ; base = base.slice(0, base.lastIndexOf("/node_modules/"))) {
      const key = `${base ? base + "/" : ""}node_modules/${name}`;
      if (lock.packages[key]) return key;
      if (!base) return null;
    }
  };
  const visit = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const e = lock.packages[key];
    for (const n of Object.keys({ ...e.dependencies, ...e.optionalDependencies })) {
      const k = resolve(n, key);
      if (k) visit(k);
    }
  };
  for (const r of roots) {
    const k = resolve(r, "");
    if (k) visit(k);
  }
  return [...seen];
}
const globToRegex = (g: string) =>
  new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*") + "$");

describe("konfigurácia balenia (package.json)", () => {
  // Bez účtu Apple, ale s platnou ad-hoc pečaťou: s `identity: null` ostane v .app rozbitá pečať
  // (codesign --verify zlyhá) a macOS na inom Macu hlási „poškodená" namiesto „neoverený vývojár".
  it("ad-hoc podpis (bez účtu Apple): mac.identity === \"-\", bez hardened runtime", () => {
    expect(pkg.build.mac.identity).toBe("-");
    expect(pkg.build.mac.hardenedRuntime).toBe(false);
  });
  it("cieľ je iba priečinok .app pre arm64", () => {
    expect(pkg.build.mac.target).toEqual([{ target: "dir", arch: ["arm64"] }]);
  });
  it("vstupný bod zabalenej appky je dist-app/main.mjs a skript app:build ho vyrába", () => {
    expect(pkg.build.extraMetadata.main).toBe("dist-app/main.mjs");
    expect(pkg.scripts["app:build"]).toContain("--outfile=dist-app/main.mjs");
  });
  it("do balíka ide dist-app a node_modules", () => {
    expect(pkg.build.files).toEqual(expect.arrayContaining(["dist-app/**", "node_modules/**"]));
  });
  // Testy bundla si volby esbuildu opakuju rucne; tu sa vyzaduje, aby ich skutocny skript `app:build` nezmenil.
  it("skript app:build bundluje mac/app/main.ts ako ESM pre node s --packages=external (na tom stoja testy bundla)", () => {
    const s: string = pkg.scripts["app:build"];
    expect(s).toMatch(/esbuild mac\/app\/main\.ts\b/);
    for (const f of ["--bundle", "--platform=node", "--format=esm", "--packages=external"]) expect(s).toContain(f);
  });
  // `app:build` vyrába TRI výstupy. Test stráži main.mjs; bez týchto kontrol by výpadok druhého kroku
  // (guľa zamrzne a panel ostane na „Načítavam“, lebo chýba JarvisLabels) nechal sadu zelenú.
  it("app:build vyrába aj dist-app/labels.js (iife, globál JarvisLabels) a kopíruje preload.cjs + renderer.html", () => {
    const s: string = pkg.scripts["app:build"];
    expect(s).toMatch(/esbuild mac\/app\/labels\.ts\b/);
    expect(s).toContain("--outfile=dist-app/labels.js");
    expect(s).toContain("--global-name=JarvisLabels");
    expect(s).toContain("--format=iife");
    expect(s).toMatch(/cp mac\/app\/preload\.cjs mac\/app\/renderer\.html dist-app\/?(\s|$)/);
  });
  it("app:build najprv zmaže dist-app (starý výstup by zakryl výpadok kroku)", () => {
    expect(pkg.scripts["app:build"]).toMatch(/^rm -rf dist-app && /);
  });
  // 10 MB, a je to jediná anthropic knižnica v appke s pravidlom „žiadny ANTHROPIC kľúč“.
  it("@anthropic-ai/sdk nejde do balíka (rovnako ako claude-agent-sdk) a bundle ho nepotrebuje", () => {
    expect(pkg.build.files).toContain("!node_modules/@anthropic-ai/sdk/**");
    expect(pkg.build.files).toContain("!node_modules/@anthropic-ai/claude-agent-sdk*/**");
  });
  it("app:dist najprv postaví bundle a až potom balí", () => {
    expect(pkg.scripts["app:dist"]).toMatch(/^npm run app:build && electron-builder --mac --arm64$/);
  });
  it("spúšťanie pri prihlásení v appke nie je (bez podpisu by openAtLogin potichu nezabral)", async () => {
    const r = await build({
      entryPoints: ["mac/app/main.ts"], bundle: true, platform: "node", format: "esm",
      packages: "external", write: false, outdir: "/tmp/jarvis-package-test", logLevel: "silent",
    });
    const code = r.outputFiles[0].text;
    expect(code).not.toMatch(/setLoginItemSettings|openAtLogin/);
  });
});

describe("balík obsahuje všetko, čo bundle za behu importuje", () => {
  let externals: string[] = [];
  beforeAll(async () => {
    const r = await build({
      entryPoints: ["mac/app/main.ts"], bundle: true, platform: "node", format: "esm",
      packages: "external", write: false, metafile: true, outdir: "/tmp/jarvis-package-test", logLevel: "silent",
    });
    const names = new Set<string>();
    for (const out of Object.values(r.metafile.outputs))
      for (const imp of out.imports) {
        if (!imp.external || imp.path.startsWith("node:") || builtinModules.includes(imp.path)) continue;
        // "@scope/pkg/sub" -> "@scope/pkg", "pkg/sub" -> "pkg"
        const parts = imp.path.split("/");
        names.add(imp.path.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
      }
    externals = [...names].sort();
  });
  it("bundle naozaj importuje aspoň googleapis (inak by test nič nestrážil)", () => {
    expect(externals).toContain("googleapis");
  });
  it("bundle neimportuje @anthropic-ai/sdk (inak by jeho vylúčenie z balíka rozbilo štart)", () => {
    expect(externals.filter((n) => n.startsWith("@anthropic-ai/"))).toEqual([]);
  });
  // electron-builder balí iba `dependencies`; balík z devDependencies by v .app chýbal -> pád pri štarte.
  it("každý importovaný balík (okrem electron) je v dependencies, nie v devDependencies", () => {
    const missing = externals.filter((n) => n !== "electron" && !(n in pkg.dependencies));
    expect(missing).toEqual([]);
  });
  it("žiadny importovaný balík nie je vylúčený negatívnym vzorom v build.files", () => {
    const excluded = (pkg.build.files as string[])
      .filter((f) => f.startsWith("!node_modules/"))
      .map((f) => f.slice("!node_modules/".length).replace(/\/\*\*$/, "").replace(/\*$/, ""));
    const hit = externals.filter((n) => excluded.some((e) => n === e || n.startsWith(e)));
    expect(hit).toEqual([]);
  });
  // Vylúčenie „gaxios" (patrí pod googleapis) by priame porovnanie nechytilo; preto celá obálka závislostí z lock-u.
  it("žiadna tranzitívna závislosť importovaných balíkov nie je vylúčená v build.files", () => {
    const patterns = (pkg.build.files as string[])
      .filter((f) => f.startsWith("!"))
      .map((f) => globToRegex(f.slice(1)));
    const env = closure(externals.filter((n) => n !== "electron"));
    expect(env.length).toBeGreaterThan(externals.length); // obálka je naozaj tranzitívna
    const hit = env.filter((k) => patterns.some((re) => re.test(`${k}/index.js`)));
    expect(hit).toEqual([]);
  });
});
