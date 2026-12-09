// Na čom sa dnes pracuje. Zámerne BEZ ahead/behind: `git status` nefetchuje a mnohé
// lokálne repozitáre sa nefetchujú pravidelne (alebo nikdy), takže by to tvrdilo niečo, čo nikto nezmeral.
// Nescommitnuté zmeny sú lokálne pravdivé — tie ukazujeme.
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type Runner = (cmd: string, args: string[], cwd: string) => Promise<string>;

export interface ReposView {
  /** Chýba, keď sa sken nepodaril — prázdny zoznam znamená zmeranú nulu, nie "nepozrel som sa". */
  repos?: RepoToday[];
  error?: string;
}

export interface RepoToday {
  name: string;
  /** Počet riadkov `git status --porcelain`, teda zmenených a nesledovaných súborov. */
  dirty: number;
  lastCommitAt: string;
}

const PARALLEL = 12;

const execRunner: Runner = (cmd, args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: 10_000 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });

/** Polnoc miestneho času pre deň, v ktorom sa `nowMs` nachádza. */
function midnight(nowMs: number): number {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// `--no-optional-locks` je pri `status` povinné: inak git obnoví index, teda ZAPÍŠE do .git/index
// a vezme si .git/index.lock. Pri desiatkach repozitárov každých 10 sekúnd by to používateľovi rozbíjalo
// vlastné commity hláškou "Unable to create '.git/index.lock'". Pri `log` je to zbytočné, ale
// držíme jedno pravidlo: zo sondy nejde do repozitára ani jeden zápis.
const GIT = ["--no-optional-locks"];

async function one(dir: string, name: string, since: number, run: Runner): Promise<RepoToday | null> {
  const iso = (await run("git", [...GIT, "log", "-1", "--format=%cI"], dir)).trim();
  const at = Date.parse(iso);
  if (!Number.isFinite(at) || at < since) return null;
  const status = await run("git", [...GIT, "status", "--porcelain"], dir);
  // `##` je hlavička vetvy z `--porcelain -b`. Dnes ju nepýtame, ale keby ju sem niekto
  // doplnil, bez tejto podmienky by sa ticho počítala ako zmenený súbor.
  const dirty = status.split("\n").filter((l) => l.trim() !== "" && !l.startsWith("##")).length;
  return { name, dirty, lastCommitAt: iso };
}

export async function reposTouchedToday(
  root: string,
  now: () => number,
  run: Runner = execRunner,
): Promise<ReposView> {
  let names: string[];
  try {
    names = readdirSync(root).filter((n) => existsSync(join(root, n, ".git")));
  } catch (e) {
    // Neprečítaný priečinok NIE JE prázdny zoznam: "dnes sa nikde necommitovalo" by bolo tvrdenie,
    // ktoré nikto nezmeral. Vraciame dôvod.
    return { error: `Priečinok ${root} sa nedá prečítať: ${e instanceof Error ? e.message : String(e)}` };
  }

  const since = midnight(now());
  const out: RepoToday[] = [];
  const failed: string[] = [];
  for (let i = 0; i < names.length; i += PARALLEL) {
    const chunk = names.slice(i, i + PARALLEL);
    const done = await Promise.all(
      // jeden pokazený repozitár nesmie zhodiť celý sken, ale ani zmiznúť bez slova
      chunk.map((n) =>
        one(join(root, n), n, since, run).catch(() => {
          failed.push(n);
          return null;
        }),
      ),
    );
    for (const r of done) if (r) out.push(r);
  }
  return {
    repos: out.sort((a, b) => Date.parse(b.lastCommitAt) - Date.parse(a.lastCommitAt)),
    ...(failed.length > 0
      ? { error: `git zlyhal v ${failed.length} repozitároch: ${failed.sort().join(", ")}` }
      : {}),
  };
}
