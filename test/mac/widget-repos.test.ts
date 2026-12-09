import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reposTouchedToday, type Runner } from "../../mac/widget/repos.js";

const T0 = Date.parse("2026-12-08T15:00:00.000Z");
const now = () => T0;
const dnes = "2026-12-08T09:30:00+01:00";
const vcera = "2026-12-07T09:30:00+01:00";

function root(names: string[]): string {
  const d = mkdtempSync(join(tmpdir(), "widget-repos-"));
  for (const n of names) mkdirSync(join(d, n, ".git"), { recursive: true });
  return d;
}

/** Falošný `git`: podľa repozitára vráti dátum posledného commitu a výpis status. */
function runner(by: Record<string, { commit: string; status: string }>): Runner {
  return async (_cmd, args, cwd) => {
    const name = cwd.split("/").pop() ?? "";
    const r = by[name];
    if (!r) throw new Error(`neznámy repozitár ${name}`);
    return args.includes("log") ? r.commit : r.status;
  };
}

describe("reposTouchedToday", () => {
  it("vráti iba repozitáre s dnešným commitom, zoradené od najnovšieho", async () => {
    const d = root(["stary", "rano", "poobede"]);
    const r = await reposTouchedToday(
      d,
      now,
      runner({
        stary: { commit: vcera, status: "" },
        rano: { commit: "2026-12-08T08:00:00+01:00", status: "" },
        poobede: { commit: "2026-12-08T14:00:00+01:00", status: "" },
      }),
    );
    expect(r.repos?.map((x) => x.name)).toEqual(["poobede", "rano"]);
    expect(r.error).toBeUndefined();
    rmSync(d, { recursive: true, force: true });
  });

  it("počíta nescommitnuté súbory, ahead/behind nerieši", async () => {
    const d = root(["a"]);
    const r = await reposTouchedToday(
      d,
      now,
      runner({ a: { commit: dnes, status: "## main...origin/main [ahead 2]\n M x\n M y\n?? z\n" } }),
    );
    expect(r.repos?.[0].dirty).toBe(3);
    expect(JSON.stringify(r.repos)).not.toMatch(/ahead|behind/);
    rmSync(d, { recursive: true, force: true });
  });

  // C1 z finálnej recenzie: `git status` bez tohto prepínača obnovuje index, teda ZAPISUJE
  // do .git/index a berie .git/index.lock — v desiatkach repozitárov, každých 10 sekúnd.
  // Používateľov vlastný commit v tom čase môže padnúť na "Unable to create '.git/index.lock'".
  it("každý git príkaz beží s --no-optional-locks, takže do repozitára nič nezapíše", async () => {
    const d = root(["a"]);
    const seen: string[][] = [];
    await reposTouchedToday(d, now, async (_cmd, args) => {
      seen.push(args);
      return args.includes("log") ? dnes : "";
    });
    expect(seen.length).toBeGreaterThan(1);
    for (const args of seen) expect(args[0]).toBe("--no-optional-locks");
    rmSync(d, { recursive: true, force: true });
  });

  it("keď sa priečinok nedá prečítať, vráti dôvod a nie prázdny zoznam", async () => {
    const r = await reposTouchedToday(join(tmpdir(), "nic-tu-nie-je-widget"), now, runner({}));
    expect(r.repos).toBeUndefined();
    expect(r.error).toMatch(/nic-tu-nie-je-widget/);
  });

  it("repozitár, ktorý zlyhá, preskočí, ostatné vráti a zlyhanie priloží k odpovedi", async () => {
    const d = root(["dobry", "zly"]);
    const r = await reposTouchedToday(
      d,
      now,
      runner({ dobry: { commit: dnes, status: " M a\n" } }), // "zly" nie je v mape → throw
    );
    expect(r.repos?.map((x) => x.name)).toEqual(["dobry"]);
    expect(r.error).toMatch(/zly/);
    rmSync(d, { recursive: true, force: true });
  });

  it("priečinok bez .git sa nepovažuje za repozitár", async () => {
    const d = mkdtempSync(join(tmpdir(), "widget-repos-"));
    mkdirSync(join(d, "len-priecinok"), { recursive: true });
    const r = await reposTouchedToday(d, now, runner({}));
    expect(r.repos).toEqual([]);
    expect(r.error).toBeUndefined();
    rmSync(d, { recursive: true, force: true });
  });
});
