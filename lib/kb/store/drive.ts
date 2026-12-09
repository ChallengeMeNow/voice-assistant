import { google } from "googleapis";
import { buildGoogleAuth, type GoogleSecrets } from "../../google-auth.js";

/**
 * Úložisko znalostnej bázy: jeden priečinok na Google Drive, v ňom ploché .md súbory.
 *
 * Scope drive.file je zámerná bezpečnostná hranica: appka vidí iba súbory, ktoré sama vytvorila,
 * takže chyba alebo prompt injection v destilácii nedočíta ostatný Drive. Nikdy ho nerozširovať
 * ani pri zlyhaní volania nepridávať záložnú cestu so širším scope.
 */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const KB_FOLDER_NAME = "Znalostná báza";

export interface KbStore {
  put(path: string, markdown: string): Promise<void>;
  get(path: string): Promise<string | null>;
  list(): Promise<string[]>;
}

export interface DriveFile {
  id: string;
  name: string;
  createdTime?: string;
}

/** Úzke rozhranie iba na volania, ktoré úložisko robí; testy podávajú falošnú implementáciu. */
export interface DriveLike {
  /** Priečinky daného názvu priamo v koreni Disku (nezmazané). Názvy sa na Drive môžu opakovať. */
  listFolders(name: string): Promise<DriveFile[]>;
  createFolder(name: string): Promise<DriveFile>;
  /** Súbory (nie priečinky) priamo v priečinku, voliteľne iba s presným názvom. Vráti všetky strany. */
  listFiles(folderId: string, name?: string): Promise<DriveFile[]>;
  createFile(folderId: string, name: string, content: string): Promise<string>;
  updateFile(fileId: string, content: string): Promise<void>;
  readFile(fileId: string): Promise<string>;
}

// ---------- cesta: povolený je iba tento tvar ----------

// Allowlist, nie denylist: jeden plochý názov, malé písmená ASCII, číslice, - a _, prípona .md.
// Bez lomítok, bodiek v názve, medzier, diakritiky a Unicode (tak odpadajú ../, absolútne cesty,
// \, %2e, NUL a riadiace znaky, lookalike znaky aj skryté súbory). Podpriečinky úložisko nemá.
//
// MCP server (mac/kb-mcp-server.ts) má ZÁMERNE vlastnú kópiu tohto vzoru: kontrola pred volaním
// úložiska nesmie závisieť od toho, že ju úložisko urobí tiež (obrana do hĺbky). Export je tu
// preto, aby sa zhoda oboch kópií dala pripnúť testom — NIE preto, aby si ju server importoval.
// Keby ju importoval, obrana do hĺbky zmizne.
export const PATH_RE = /^[a-z0-9][a-z0-9_-]{0,63}\.md$/;

/**
 * Jediná cesta, ako z názvu témy spraviť názov súboru (kmeň bez .md). Tasky 6, 8 a 9 ju majú použiť,
 * nie písať vlastnú. Rôzne názvy môžu skolabovať na ten istý kmeň (daň a dan), preto skutočný názov
 * témy musí zostať v H1 súboru.
 */
export function slugify(title: string): string {
  return title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

function checkPath(path: unknown): string {
  if (typeof path === "string" && PATH_RE.test(path)) return path;
  const shown = typeof path === "string" ? JSON.stringify(path.slice(0, 60)) : `(${typeof path})`;
  throw new Error(
    `Cesta ${shown} je mimo priečinka znalostnej bázy. Povolený je iba plochý názov súboru: ` +
      "malé písmená a-z, číslice, - a _, s príponou .md (najviac 64 znakov pred príponou).",
  );
}

// ---------- preklad chýb ----------

function errorText(e: unknown): string {
  const x = e as {
    message?: unknown;
    code?: unknown;
    errors?: { reason?: unknown; message?: unknown }[];
    response?: { data?: { error?: unknown; error_description?: unknown } };
  } | null;
  const err = x?.response?.data?.error;
  const parts: unknown[] = [
    x?.message,
    x?.code,
    typeof err === "string" ? err : (err as { message?: unknown; status?: unknown; errors?: { reason?: unknown }[] } | undefined)?.message,
    (err as { status?: unknown } | undefined)?.status,
    ...((err as { errors?: { reason?: unknown }[] } | undefined)?.errors ?? []).map((o) => o.reason),
    x?.response?.data?.error_description,
    ...(x?.errors ?? []).flatMap((o) => [o.reason, o.message]),
  ];
  return parts.filter((p) => typeof p === "string").join(" | ");
}

function clientIdOf(secrets: GoogleSecrets): string {
  try {
    const id = (JSON.parse(secrets.saKey) as { client_id?: unknown }).client_id;
    return typeof id === "string" && /^[0-9]+$/.test(id) ? id : "";
  } catch {
    return "";
  }
}

/** Zrozumiteľná chyba pre dva známe prípady; všetko ostatné prejde nezmenené. */
function translate(e: unknown, secrets: GoogleSecrets): unknown {
  const t = errorText(e);
  if (/unauthorized_client/i.test(t)) {
    const id = clientIdOf(secrets);
    return new Error(
      "Google odmietol prístup k Drive (unauthorized_client): klient s delegovaním v rámci domény nemá povolený scope " +
        `${DRIVE_SCOPE}. Oprava: Admin Console, Zabezpečenie, Prístup a ovládanie údajov, Ovládacie prvky rozhrania API, ` +
        `Správa delegovania v rámci domény, upraviť klienta ${id ? `s ID ${id}` : "(ID klienta je v kľúči servisného účtu)"} ` +
        "a pridať scope drive.file (nie plný drive). Zmena sa môže prejaviť až po pár minútach.",
      { cause: e },
    );
  }
  if (/accessNotConfigured|SERVICE_DISABLED|has not been used in project|API has not been enabled/i.test(t)) {
    return new Error(
      "Google Drive API nie je zapnuté v Cloud projekte servisného účtu (nejde o chýbajúci scope). " +
        "Oprava: Google Cloud Console, APIs & Services, Library, Google Drive API, Enable, a skúsiť znova o minútu. Pôvodná chyba Google (číslo projektu, odkaz na zapnutie) je v cause.",
      { cause: e },
    );
  }
  return e;
}

// ---------- skutočný klient ----------

const FOLDER_MIME = "application/vnd.google-apps.folder";
const MD_MIME = "text/markdown";
const FILE_FIELDS = "nextPageToken,files(id,name,createdTime)";
// Hodnota v dotaze Drive: zdvojiť spätné lomítko a apostrof (názvy sú už allowlistované, toto je pás navyše).
const q = (v: string) => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

function realClient(subject: string, secrets: GoogleSecrets): DriveLike {
  // KB je viazaná na identitu: subjekt prichádza ako argument. buildGoogleAuth berie MailAccount,
  // preto sa zloží minimálny DWD účet; kontrakt google-auth sa nemení. Per-user OAuth refresh token
  // patrí jednému konkrétnemu účtu a scope sa v ňom nedá zúžiť, preto sa tu nepoužíva.
  const auth = buildGoogleAuth({ key: "kb", email: subject, auth: "dwd" }, secrets, [DRIVE_SCOPE]);
  const drive = google.drive({ version: "v3", auth: auth as never });

  async function all(query: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const r = await drive.files.list({ q: query, fields: FILE_FIELDS, pageSize: 1000, pageToken, spaces: "drive" });
      for (const f of r.data.files ?? []) out.push({ id: f.id!, name: f.name!, createdTime: f.createdTime ?? undefined });
      pageToken = r.data.nextPageToken ?? undefined;
    } while (pageToken);
    return out;
  }

  return {
    listFolders: (name) => all(`name = ${q(name)} and mimeType = '${FOLDER_MIME}' and 'root' in parents and trashed = false`),
    async createFolder(name) {
      const r = await drive.files.create({ requestBody: { name, mimeType: FOLDER_MIME }, fields: "id,name,createdTime" });
      return { id: r.data.id!, name: r.data.name!, createdTime: r.data.createdTime ?? undefined };
    },
    listFiles: (folderId, name) =>
      all(`${q(folderId)} in parents and mimeType != '${FOLDER_MIME}' and trashed = false${name === undefined ? "" : ` and name = ${q(name)}`}`),
    async createFile(folderId, name, content) {
      const r = await drive.files.create({
        requestBody: { name, parents: [folderId], mimeType: MD_MIME },
        media: { mimeType: MD_MIME, body: content },
        fields: "id",
      });
      return r.data.id!;
    },
    async updateFile(fileId, content) {
      await drive.files.update({ fileId, media: { mimeType: MD_MIME, body: content } });
    },
    async readFile(fileId) {
      const r = await drive.files.get({ fileId, alt: "media" }, { responseType: "text" });
      return String(r.data);
    },
  };
}

// ---------- úložisko ----------

/** Najstarší záznam vyhráva; pri rovnakom čase rozhodne id. Tak sa duplicity riešia vždy rovnako. */
function oldest(files: DriveFile[]): DriveFile | undefined {
  return [...files].sort((a, b) => (a.createdTime ?? "￿").localeCompare(b.createdTime ?? "￿") || a.id.localeCompare(b.id))[0];
}

const isNotFound = (e: unknown) => {
  const x = e as { code?: unknown; status?: unknown } | null;
  return x?.code === 404 || x?.status === 404;
};

export function driveStore(subject: string, secrets: GoogleSecrets, api?: DriveLike): KbStore {
  // Prázdny alebo neplatný subjekt by dal JWT bez sub a Drive by ticho použil vlastný disk servisného účtu.
  if (typeof subject !== "string" || !/^[^\s@]+@[^\s@]+$/.test(subject)) {
    throw new Error("Neplatný subjekt úložiska: očakáva sa e-mailová adresa používateľa Workspace, ktorého Drive sa má použiť. Bez nej by Google použil disk servisného účtu.");
  }
  const folderName = KB_FOLDER_NAME;
  let client: DriveLike | undefined = api;
  const drive = () => (client ??= realClient(subject, secrets));

  let folderId: string | undefined;
  let creating: Promise<string> | undefined;
  // path -> id súboru. Index Drive zaostáva za zápisom, preto sa po create/nájdení id pamätá a put/get ho berú odtiaľto.
  const ids = new Map<string, string>();
  // path -> reťaz zápisov: put-y tej istej cesty bežia jeden po druhom.
  const chains = new Map<string, Promise<unknown>>();

  async function findFolder(): Promise<string | undefined> {
    if (folderId) return folderId;
    const found = oldest(await drive().listFolders(folderName));
    if (found) folderId = found.id;
    return found?.id;
  }

  // Drive nemá atomické "vytvor, ak neexistuje". V rámci procesu súbeh zlučuje jediný sľub; medzi
  // procesmi sa po vytvorení hľadá znova a vyhráva najstarší priečinok, takže obaja skončia v tom istom.
  async function ensureFolder(): Promise<string> {
    const existing = await findFolder();
    if (existing) return existing;
    if (folderId) return folderId; // medzitým ho založil súbežný put v tomto procese
    creating ??= (async () => {
      try {
        const made = await drive().createFolder(folderName);
        const winner = oldest(await drive().listFolders(folderName)) ?? made;
        folderId = winner.id;
        return winner.id;
      } finally {
        creating = undefined;
      }
    })();
    return creating;
  }

  /**
   * Priečinok alebo súbor zmizol (napr. v koši): zabudnúť cache a skúsiť raz znova.
   *
   * `name` je cesta, ktorej sa 404 týkala — zabudne sa IBA jej id. Doteraz sa mazala cache
   * všetkých ciest, takže 404 na jednej ceste prinútil ďalší zápis inej cesty spoľahnúť sa na
   * výpis Drive; ten je eventually consistent a nový súbor nemusí vidieť, čím vznikne DRUHÝ súbor
   * s tým istým názvom (čítanie potom berie najstarší, takže zápis sa „stratí"). Pri `list` cesta
   * neexistuje a 404 znamená zmiznutý priečinok — tam je zahodenie celej cache správne.
   */
  async function retryOnGone<T>(name: string | undefined, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!isNotFound(e)) throw e;
      folderId = undefined;
      if (name === undefined) ids.clear();
      else ids.delete(name);
      return fn();
    }
  }

  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      throw translate(e, secrets);
    }
  };

  async function putOnce(name: string, markdown: string): Promise<void> {
    const cached = ids.get(name);
    if (cached) {
      await drive().updateFile(cached, markdown);
      return;
    }
    const folder = await ensureFolder();
    const target = oldest(await drive().listFiles(folder, name));
    if (target) {
      ids.set(name, target.id);
      await drive().updateFile(target.id, markdown);
    } else {
      ids.set(name, await drive().createFile(folder, name, markdown));
    }
  }

  return {
    put: (path, markdown) =>
      guard(async () => {
        const name = checkPath(path);
        const run = (chains.get(name) ?? Promise.resolve()).catch(() => undefined).then(() => retryOnGone(name, () => putOnce(name, markdown)));
        chains.set(name, run);
        try {
          await run;
        } finally {
          if (chains.get(name) === run) chains.delete(name);
        }
      }),

    get: (path) =>
      guard(async () => {
        const name = checkPath(path);
        await chains.get(name)?.catch(() => undefined); // čítať až po dobehnutí zápisu
        const read = async (id: string): Promise<string | null> => {
          try {
            return await drive().readFile(id);
          } catch (e) {
            if (isNotFound(e)) return null; // zmazaný medzi hľadaním a čítaním
            throw e;
          }
        };
        const cached = ids.get(name);
        if (cached) {
          const text = await read(cached);
          if (text !== null) return text;
          ids.delete(name);
        }
        const target = await retryOnGone(name, async () => {
          const folder = await findFolder();
          return folder ? oldest(await drive().listFiles(folder, name)) : undefined;
        });
        if (!target) return null;
        ids.set(name, target.id);
        return read(target.id);
      }),

    list: () =>
      guard(async () => {
        const names = await retryOnGone(undefined, async () => {
          const folder = await findFolder();
          return folder ? (await drive().listFiles(folder)).map((f) => f.name) : [];
        });
        return [...new Set(names.filter((n) => PATH_RE.test(n)))].sort();
      }),
  };
}
