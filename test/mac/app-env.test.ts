import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEnv, envCesty, nacitajEnv, prepareEnv, prepareEnvForApp, scrubProcessEnv, vsetkyCesty } from "../../mac/app/env.js";

describe("buildEnv — ANTHROPIC_* sa na Macu nikdy nečíta", () => {
  it("kľúč z .env sa do výsledku nedostane, ostatné premenné áno", () => {
    const e = buildEnv("KB_SUBJECT=a@b.sk\nANTHROPIC_API_KEY=sk-ant-x\nANTHROPIC_BASE_URL=https://x\nOTHER=1\n", {});
    expect(e.KB_SUBJECT).toBe("a@b.sk");
    expect(e.OTHER).toBe("1");
    expect(Object.keys(e).filter((k) => k.startsWith("ANTHROPIC_"))).toEqual([]);
  });
  it("kľúč zo základného prostredia (shell) sa tiež odfiltruje", () => {
    const e = buildEnv("", { ANTHROPIC_API_KEY: "sk-ant-y", HOME: "/h" });
    expect(e.ANTHROPIC_API_KEY).toBeUndefined();
    expect(e.HOME).toBe("/h");
  });
  it("názov bez ohľadu na veľkosť písmen", () => {
    expect(buildEnv("anthropic_api_key=z\n", {}).anthropic_api_key).toBeUndefined();
  });
  it("už nastavené premenné z base majú prednosť pred .env (ako loadEnvFile)", () => {
    expect(buildEnv("A=file\n", { A: "shell" }).A).toBe("shell");
  });
  it("null (chýbajúci súbor) = iba base", () => {
    expect(buildEnv(null, { X: "1" })).toEqual({ X: "1" });
  });
});

describe("scrubProcessEnv — kľúč, ktorý nesie samotné spustenie", () => {
  it("zmaže ANTHROPIC_* (aj malými) z daného objektu, ostatné nechá", () => {
    const e: Record<string, string | undefined> = { ANTHROPIC_API_KEY: "k", anthropic_base_url: "u", HOME: "/h", PATH: "/p" };
    const removed = scrubProcessEnv(e);
    expect(e).toEqual({ HOME: "/h", PATH: "/p" });
    expect(removed.sort()).toEqual(["ANTHROPIC_API_KEY", "anthropic_base_url"]);
  });
  it("bez ANTHROPIC_* nič nemení", () => {
    const e: Record<string, string | undefined> = { A: "1" };
    expect(scrubProcessEnv(e)).toEqual([]);
    expect(e).toEqual({ A: "1" });
  });
});

describe("prepareEnv — skutočná cesta, ktorú používa main.ts", () => {
  const tmpEnv = (text: string) => {
    const d = mkdtempSync(join(tmpdir(), "jarvis-env-"));
    const p = join(d, ".env");
    writeFileSync(p, text);
    return p;
  };
  it("ANTHROPIC_* nie je ani v processEnv, ani vo výsledku; z .env sa do processEnv nedostane nič", () => {
    const path = tmpEnv("ANTHROPIC_API_KEY=tajne123\nKB_SUBJECT=a@b.sk\nanthropic_base_url=u\nINE_Z_SUBORU=x\n");
    const processEnv: Record<string, string | undefined> = { ANTHROPIC_API_KEY: "ineTajne", HOME: "/h" };
    const { env, error } = prepareEnv([path], processEnv);
    expect(error).toBeUndefined();
    // processEnv: bez ANTHROPIC_* a bez ÚPLNE ŽIADNEJ hodnoty z .env
    expect(Object.keys(processEnv).filter((k) => /^anthropic/i.test(k))).toEqual([]);
    expect(processEnv).toEqual({ HOME: "/h" });
    // výsledok: bežné kľúče z .env sú, ANTHROPIC_* nie
    expect(env.KB_SUBJECT).toBe("a@b.sk");
    expect(env.INE_Z_SUBORU).toBe("x");
    expect(env.HOME).toBe("/h");
    expect(Object.keys(env).filter((k) => /^anthropic/i.test(k))).toEqual([]);
    expect(JSON.stringify([env, processEnv])).not.toMatch(/tajne123|ineTajne/i);
  });
  it("chýbajúci .env: dôvod, appka nespadne", () => {
    const { env, error } = prepareEnv(["/neexistuje/.env"], { HOME: "/h" });
    expect(error).toMatch(/Chýba súbor \.env/);
    expect(env).toEqual({ HOME: "/h" });
  });
});

const tmpDir = () => mkdtempSync(join(tmpdir(), "jarvis-env7-"));

describe("envCesty — poradie hľadania", () => {
  it("userData je prvé, repozitár druhý (vo vývoji)", () => {
    expect(envCesty("/u", "/r")).toEqual(["/u/.env", "/r/.env"]);
  });
  it("zabalená appka (repoRoot null) hľadá iba v userData", () => {
    expect(envCesty("/u", null)).toEqual(["/u/.env"]);
  });
});

describe("nacitajEnv — výber súboru", () => {
  it("žiadny .env: nacitane null a dôvod menuje obe cesty", () => {
    const u = tmpDir(), r = tmpDir();
    const res = nacitajEnv([join(u, ".env"), join(r, ".env")]);
    expect(res.nacitane).toBeNull();
    expect(res.dovod).toContain(join(u, ".env"));
    expect(res.dovod).toContain(join(r, ".env"));
  });
  it("userData/.env má prednosť pred repozitárom (berie sa iba prvý nájdený, nezlučujú sa)", () => {
    const u = tmpDir(), r = tmpDir();
    writeFileSync(join(u, ".env"), "A=z_userdata\nLEN_USERDATA=1\n");
    writeFileSync(join(r, ".env"), "A=z_repa\nLEN_REPO=1\n");
    const res = nacitajEnv([join(u, ".env"), join(r, ".env")]);
    expect(res.nacitane).toBe(join(u, ".env"));
    expect(res.text).toContain("z_userdata");
    expect(res.text).not.toContain("LEN_REPO");
  });
  it("keď userData/.env chýba, berie sa repozitár", () => {
    const u = tmpDir(), r = tmpDir();
    writeFileSync(join(r, ".env"), "A=z_repa\n");
    const res = nacitajEnv([join(u, ".env"), join(r, ".env")]);
    expect(res.nacitane).toBe(join(r, ".env"));
    expect(res.dovod).toBeUndefined();
  });
  it("nečitateľný .env (je to priečinok) nespadne; ide sa na ďalšiu cestu a dôvod to povie", () => {
    const u = tmpDir(), r = tmpDir();
    mkdirSync(join(u, ".env"));
    writeFileSync(join(r, ".env"), "A=z_repa\n");
    const res = nacitajEnv([join(u, ".env"), join(r, ".env")]);
    expect(res.nacitane).toBe(join(r, ".env"));
    expect(res.dovod).toContain(join(u, ".env"));
  });
  it("nečitateľný .env a žiadny iný: nacitane null, dôvod menuje cestu", () => {
    const u = tmpDir();
    mkdirSync(join(u, ".env"));
    const res = nacitajEnv([join(u, ".env")]);
    expect(res.nacitane).toBeNull();
    expect(res.dovod).toContain(join(u, ".env"));
  });
});

describe("prepareEnv s viacerými cestami — ochrana ANTHROPIC_* platí na každej", () => {
  it("kľúč v .env z druhej cesty (repozitár) sa tiež nedostane ani do výsledku, ani do processEnv", () => {
    const u = tmpDir(), r = tmpDir();
    writeFileSync(join(r, ".env"), "ANTHROPIC_API_KEY=tajneRepo\nKB_SUBJECT=r@b.sk\n");
    const processEnv: Record<string, string | undefined> = { ANTHROPIC_API_KEY: "shellTajne", HOME: "/h" };
    const { env, error } = prepareEnv([join(u, ".env"), join(r, ".env")], processEnv);
    expect(error).toBeUndefined();
    expect(env.KB_SUBJECT).toBe("r@b.sk");
    expect(processEnv).toEqual({ HOME: "/h" });
    expect(JSON.stringify([env, processEnv])).not.toMatch(/tajneRepo|shellTajne/);
  });
  it("kľúč v .env z userData sa tiež nedostane nikam", () => {
    const u = tmpDir();
    writeFileSync(join(u, ".env"), "anthropic_api_key=tajneU\nKB_SUBJECT=u@b.sk\n");
    const processEnv: Record<string, string | undefined> = {};
    const { env } = prepareEnv([join(u, ".env")], processEnv);
    expect(env.KB_SUBJECT).toBe("u@b.sk");
    expect(JSON.stringify([env, processEnv])).not.toMatch(/tajneU/);
  });
  it("žiadny .env: env je len základ, error menuje všetky hľadané cesty", () => {
    const u = tmpDir(), r = tmpDir();
    const { env, error } = prepareEnv([join(u, ".env"), join(r, ".env")], { HOME: "/h" });
    expect(env).toEqual({ HOME: "/h" });
    expect(error).toContain(join(u, ".env"));
    expect(error).toContain(join(r, ".env"));
  });
});

describe("vsetkyCesty — odkiaľ sa berú poverenia (čistá funkcia, ktorú volá main.ts)", () => {
  it("JARVIS_ENV je prvé, potom userData, potom repo (appDir/..)", () => {
    expect(vsetkyCesty({ jarvisEnv: "/j/.env", userData: "/u", packaged: false, appDir: "/r/dist-app" })).toEqual([
      "/j/.env",
      "/u/.env",
      "/r/.env",
    ]);
  });
  it("bez JARVIS_ENV: userData, repo", () => {
    expect(vsetkyCesty({ userData: "/u", packaged: false, appDir: "/r/dist-app" })).toEqual(["/u/.env", "/r/.env"]);
  });
  it("prázdny JARVIS_ENV sa berie ako nenastavený", () => {
    expect(vsetkyCesty({ jarvisEnv: "", userData: "/u", packaged: true, appDir: "/x" })).toEqual(["/u/.env"]);
  });
  it("packaged: true — žiadna repo cesta", () => {
    expect(vsetkyCesty({ userData: "/u", packaged: true, appDir: "/r/dist-app" })).toEqual(["/u/.env"]);
  });
  it("packaged: true s JARVIS_ENV — iba JARVIS_ENV a userData", () => {
    expect(vsetkyCesty({ jarvisEnv: "/j/.env", userData: "/u", packaged: true, appDir: "/r/dist-app" })).toEqual(["/j/.env", "/u/.env"]);
  });
  it("packaged: false — repo cesta je tam", () => {
    expect(vsetkyCesty({ userData: "/u", packaged: false, appDir: "/r/dist-app" })).toContain("/r/.env");
  });
});

describe("výslovne zadaná cesta (JARVIS_ENV) zlyhá nahlas", () => {
  it("neexistujúci súbor: nacitane null, dôvod menuje JARVIS_ENV a cestu, na ďalšie cesty sa NEpadá", () => {
    const u = tmpDir();
    writeFileSync(join(u, ".env"), "A=z_userdata\n");
    const res = nacitajEnv([join(u, ".env")], "/preklep/.env");
    expect(res.nacitane).toBeNull();
    expect(res.text).toBeUndefined();
    expect(res.dovod).toContain("JARVIS_ENV");
    expect(res.dovod).toContain("/preklep/.env");
  });
  it("výslovná cesta existuje, ale je nečitateľná (priečinok): dôvod menuje JARVIS_ENV a cestu, nepadá sa na ďalšie cesty", () => {
    const u = tmpDir(), j = tmpDir();
    writeFileSync(join(u, ".env"), "A=z_userdata\n");
    mkdirSync(join(j, "je-priecinok.env"));
    const res = nacitajEnv([join(j, "je-priecinok.env"), join(u, ".env")], join(j, "je-priecinok.env"));
    expect(res.nacitane).toBeNull();
    expect(res.text).toBeUndefined();
    expect(res.dovod).toContain("JARVIS_ENV");
    expect(res.dovod).toContain(join(j, "je-priecinok.env"));
  });
  it("prázdny reťazec ako výslovná cesta = žiadna výslovná cesta (nacitajEnv priamo)", () => {
    const u = tmpDir();
    writeFileSync(join(u, ".env"), "A=z_userdata\n");
    const res = nacitajEnv([join(u, ".env")], "");
    expect(res.nacitane).toBe(join(u, ".env"));
    expect(res.dovod).toBeUndefined();
  });
  it("existujúci súbor sa načíta bežne", () => {
    const j = tmpDir();
    writeFileSync(join(j, "x.env"), "A=1\n");
    const res = nacitajEnv([join(j, "x.env")], join(j, "x.env"));
    expect(res.nacitane).toBe(join(j, "x.env"));
  });
  it("prepareEnv: error s JARVIS_ENV, env je len základ (ani userData .env sa nepoužije)", () => {
    const u = tmpDir();
    writeFileSync(join(u, ".env"), "A=z_userdata\n");
    const { env, error } = prepareEnv(["/preklep/.env", join(u, ".env")], { HOME: "/h" }, "/preklep/.env");
    expect(error).toContain("JARVIS_ENV");
    expect(env).toEqual({ HOME: "/h" });
  });
  it("bez výslovnej cesty sa chýbajúca prvá cesta preskakuje ako doteraz", () => {
    const u = tmpDir(), r = tmpDir();
    writeFileSync(join(r, ".env"), "A=1\n");
    expect(nacitajEnv([join(u, ".env"), join(r, ".env")]).nacitane).toBe(join(r, ".env"));
  });
});

describe("prepareEnvForApp — celé zapojenie, ktoré main.ts iba volá (skutočné súbory)", () => {
  const mk = () => {
    const userData = tmpDir(), repo = tmpDir();
    const appDir = join(repo, "dist-app");
    mkdirSync(appDir);
    return { userData, repo, appDir };
  };
  it("nezabalená appka berie repo .env, keď userData nemá", () => {
    const d = mk();
    writeFileSync(join(d.repo, ".env"), "ZO=repa\n");
    const { env, error } = prepareEnvForApp({ processEnv: {}, userData: d.userData, packaged: false, appDir: d.appDir });
    expect(error).toBeUndefined();
    expect(env.ZO).toBe("repa");
  });
  it("zabalená appka repo .env NEČÍTA, aj keď existuje; error menuje iba userData cestu", () => {
    const d = mk();
    writeFileSync(join(d.repo, ".env"), "ZO=repa\n");
    const { env, error } = prepareEnvForApp({ processEnv: {}, userData: d.userData, packaged: true, appDir: d.appDir });
    expect(env.ZO).toBeUndefined();
    expect(error).toContain(join(d.userData, ".env"));
    expect(error).not.toContain(join(d.repo, ".env"));
  });
  it("JARVIS_ENV z processEnv má prednosť pred userData", () => {
    const d = mk();
    writeFileSync(join(d.userData, ".env"), "ZO=userdata\n");
    const j = join(tmpDir(), "iny.env");
    writeFileSync(j, "ZO=jarvis_env\n");
    const { env } = prepareEnvForApp({ processEnv: { JARVIS_ENV: j }, userData: d.userData, packaged: true, appDir: d.appDir });
    expect(env.ZO).toBe("jarvis_env");
  });
  it("JARVIS_ENV s preklepom: nahlas zlyhá, userData .env sa nepoužije", () => {
    const d = mk();
    writeFileSync(join(d.userData, ".env"), "ZO=userdata\n");
    const { env, error } = prepareEnvForApp({ processEnv: { JARVIS_ENV: "/preklep/.env" }, userData: d.userData, packaged: true, appDir: d.appDir });
    expect(error).toContain("JARVIS_ENV");
    expect(env.ZO).toBeUndefined();
  });
  it("prázdny JARVIS_ENV = nenastavený (nezlyhá)", () => {
    const d = mk();
    writeFileSync(join(d.userData, ".env"), "ZO=userdata\n");
    const { env, error } = prepareEnvForApp({ processEnv: { JARVIS_ENV: "" }, userData: d.userData, packaged: true, appDir: d.appDir });
    expect(error).toBeUndefined();
    expect(env.ZO).toBe("userdata");
  });
  it("ANTHROPIC_* sa zmaže z processEnv a nedostane sa do výsledku", () => {
    const d = mk();
    writeFileSync(join(d.userData, ".env"), "ANTHROPIC_API_KEY=tajneF\nZO=1\n");
    const processEnv: Record<string, string | undefined> = { ANTHROPIC_API_KEY: "tajneS" };
    const { env } = prepareEnvForApp({ processEnv, userData: d.userData, packaged: true, appDir: d.appDir });
    expect(processEnv).toEqual({});
    expect(JSON.stringify(env)).not.toMatch(/tajne/);
  });
});
