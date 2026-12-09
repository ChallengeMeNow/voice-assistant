import { describe, it, expect, vi } from "vitest";
import { driveStore, slugify, DRIVE_SCOPE, type DriveLike, type DriveFile } from "../../../lib/kb/store/drive.js";
import type { GoogleSecrets } from "../../../lib/google-auth.js";

const secrets: GoogleSecrets = { saKey: "", oauthClientId: "", oauthClientSecret: "", oauthRefreshToken: "" };

type Stored = DriveFile & { folderId: string; content: string };

/** Falošný Drive v pamäti: povoľuje duplicitné názvy, ako ten skutočný. */
function fake(opts: { folders?: DriveFile[]; files?: Stored[] } = {}) {
  const folders: DriveFile[] = [...(opts.folders ?? [])];
  const files: Stored[] = [...(opts.files ?? [])];
  let n = 0;
  const api = {
    listFolders: vi.fn(async (name: string) => folders.filter((f) => f.name === name)),
    createFolder: vi.fn(async (name: string) => {
      await Promise.resolve();
      const f = { id: `d${++n}`, name, createdTime: `2026-01-01T00:00:0${n}Z` };
      folders.push(f);
      return f;
    }),
    listFiles: vi.fn(async (folderId: string, name?: string) =>
      files.filter((f) => f.folderId === folderId && (name === undefined || f.name === name)).map(({ id, name, createdTime }) => ({ id, name, createdTime })),
    ),
    createFile: vi.fn(async (folderId: string, name: string, content: string) => {
      const f = { id: `f${++n}`, name, createdTime: `2026-01-02T00:00:0${n}Z`, folderId, content };
      files.push(f);
      return f.id;
    }),
    updateFile: vi.fn(async (id: string, content: string) => {
      files.find((f) => f.id === id)!.content = content;
    }),
    readFile: vi.fn(async (id: string) => {
      const f = files.find((x) => x.id === id);
      if (!f) throw Object.assign(new Error("nenájdené"), { code: 404 });
      return f.content;
    }),
  };
  return { api: api as DriveLike & typeof api, folders, files };
}

describe("driveStore", () => {
  it("put vytvorí súbor v priečinku KB, druhý put ten istý súbor prepíše", async () => {
    const f = fake();
    const s = driveStore("ucet@example.test", secrets, f.api);
    await s.put("profil.md", "jedna");
    await s.put("profil.md", "dva");
    expect(f.api.createFile).toHaveBeenCalledTimes(1);
    expect(f.api.updateFile).toHaveBeenCalledTimes(1);
    expect(f.api.createFolder).toHaveBeenCalledTimes(1);
    expect(f.files).toHaveLength(1);
    expect(await s.get("profil.md")).toBe("dva");
  });

  it("cesta mimo priečinka KB je odmietnutá", async () => {
    const s = driveStore("ucet@example.test", secrets, fake().api);
    await expect(s.put("../inde.md", "x")).rejects.toThrow(/mimo/);
  });

  it("chýbajúci scope dá slovenskú hlášku s návodom, nie stack trace", async () => {
    const f = fake();
    f.api.listFolders.mockRejectedValueOnce({ message: "unauthorized_client" });
    const s = driveStore("ucet@example.test", secrets, f.api);
    const err = await s.put("a.md", "x").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/drive\.file/);
    expect(err.message).toMatch(/Admin Console/);
    expect(err.message).toMatch(/delegovani/i);
    expect(err.message).not.toMatch(/ at /);
  });

  it("nezapnuté Drive API v projekte má inú hlášku ako chýbajúci scope", async () => {
    const f = fake();
    const apiOff = {
      code: 403,
      message: "Google Drive API has not been used in project 123 before or it is disabled.",
      errors: [{ reason: "accessNotConfigured" }],
    };
    f.api.listFolders.mockRejectedValueOnce(apiOff);
    const err = await driveStore("u@example.test", secrets, f.api).put("a.md", "x").catch((e) => e);
    expect(err.message).toMatch(/Google Drive API/);
    expect(err.message).toMatch(/Cloud/);
    expect(err.message).not.toMatch(/Admin Console/);
  });

  it("neznáma chyba prejde nezmenená", async () => {
    const f = fake();
    const boom = new Error("výpadok");
    f.api.listFolders.mockRejectedValueOnce(boom);
    await expect(driveStore("u@example.test", secrets, f.api).put("a.md", "x")).rejects.toBe(boom);
  });
});

describe("driveStore: povolený tvar cesty", () => {
  const ok = ["profil.md", "temy-2026.md", "pracovne_postupy.md"];
  const bad: [string, string][] = [
    ["../inde.md", "relatívna hore"],
    ["..", "holé .."],
    ["a/../../b.md", ".. uprostred"],
    ["/a.md", "úvodné lomítko"],
    ["a\\b.md", "spätné lomítko"],
    ["%2e%2e%2fb.md", "URL-zakódované"],
    ["a%2fb.md", "zakódované lomítko"],
    ["", "prázdna"],
    ["   ", "iba medzery"],
    [".md", "iba prípona"],
    ["..md", "dve bodky"],
    ["a..md", "dve bodky v názve"],
    [".skryty.md", "skrytý súbor"],
    ["a.md ", "medzera na konci"],
    [" a.md", "medzera na začiatku"],
    ["a b.md", "medzera v názve"],
    ["a.md\n", "nový riadok"],
    ["a\u0000.md", "NUL"],
    ["a∕b.md", "lookalike lomítka ∕"],
    ["a／" + "b.md", "lookalike lomítka ／"],
    ["．．.md", "lookalike bodiek"],
    ["a․md", "lookalike bodky"],
    ["A.md", "veľké písmená"],
    ["š.md", "diakritika"],
    ["a.txt", "iná prípona"],
    ["a.md.sh", "dvojitá prípona"],
    ["a", "bez prípony"],
    ["x".repeat(200) + ".md", "veľmi dlhá"],
  ];

  it.each(ok)("prijme %s", async (p) => {
    const s = driveStore("u@example.test", secrets, fake().api);
    await expect(s.put(p, "x")).resolves.toBeUndefined();
  });

  it.each(bad)("odmietne %j (%s) a Drive sa ani nezavolá", async (p) => {
    const f = fake();
    const s = driveStore("u@example.test", secrets, f.api);
    await expect(s.put(p, "x")).rejects.toThrow(/mimo/);
    await expect(s.get(p)).rejects.toThrow(/mimo/);
    for (const fn of Object.values(f.api)) expect(fn).not.toHaveBeenCalled();
  });

  it("nie-reťazec je odmietnutý", async () => {
    const s = driveStore("u@example.test", secrets, fake().api);
    await expect(s.put(undefined as never, "x")).rejects.toThrow(/mimo/);
    await expect(s.get({ toString: () => "a.md" } as never)).rejects.toThrow(/mimo/);
  });

  it("hláška nenesie surové riadiace znaky ani celú dlhú cestu", async () => {
    const s = driveStore("u@example.test", secrets, fake().api);
    const e = await s.put("a\n\u0000" + "x".repeat(500), "x").catch((x) => x);
    expect(e.message).not.toMatch(/[\u0000-\u001f]/);
    expect(e.message.length).toBeLessThan(300);
  });
});

describe("driveStore: duplicity, priečinok, get a list", () => {
  it("duplicitné názvy v priečinku: aktualizuje sa najstarší, nič sa nevytvorí", async () => {
    const folder = { id: "D", name: "Znalostná báza", createdTime: "2026-01-01T00:00:00Z" };
    const mk = (id: string, createdTime: string, content: string): Stored => ({ id, name: "a.md", createdTime, folderId: "D", content });
    const f = fake({ folders: [folder], files: [mk("novy", "2026-03-01T00:00:00Z", "N"), mk("stary", "2026-02-01T00:00:00Z", "S")] });
    const s = driveStore("u@example.test", secrets, f.api);
    expect(await s.get("a.md")).toBe("S");
    await s.put("a.md", "nové");
    expect(f.api.createFile).not.toHaveBeenCalled();
    expect(f.api.updateFile).toHaveBeenCalledWith("stary", "nové");
    expect(await s.list()).toEqual(["a.md"]);
  });

  it("súbor s rovnakým názvom v inom priečinku sa nepoužije", async () => {
    const f = fake({ files: [{ id: "cudzi", name: "a.md", folderId: "INY", content: "cudzie" }] });
    const s = driveStore("u@example.test", secrets, f.api);
    expect(await s.get("a.md")).toBeNull();
    await s.put("a.md", "moje");
    expect(f.files.find((x) => x.id === "cudzi")!.content).toBe("cudzie");
  });

  it("súbežné put-y vytvoria priečinok iba raz", async () => {
    const f = fake();
    const s = driveStore("u@example.test", secrets, f.api);
    await Promise.all([s.put("a.md", "1"), s.put("b.md", "2"), s.put("c.md", "3")]);
    expect(f.api.createFolder).toHaveBeenCalledTimes(1);
    expect(f.folders).toHaveLength(1);
  });

  it("dva priečinky KB (súbeh dvoch procesov): použije sa najstarší", async () => {
    const f = fake({
      folders: [
        { id: "B", name: "Znalostná báza", createdTime: "2026-02-01T00:00:00Z" },
        { id: "A", name: "Znalostná báza", createdTime: "2026-01-01T00:00:00Z" },
      ],
    });
    const s = driveStore("u@example.test", secrets, f.api);
    await s.put("a.md", "x");
    expect(f.files[0].folderId).toBe("A");
    expect(f.api.createFolder).not.toHaveBeenCalled();
  });

  it("po vytvorení sa priečinok overí znova a vyhrá najstarší", async () => {
    const f = fake();
    // Iný proces stihol vytvoriť starší priečinok medzi naším hľadaním a vytvorením.
    f.api.createFolder.mockImplementationOnce(async (name: string) => {
      f.folders.push({ id: "SUPER", name, createdTime: "2025-12-31T00:00:00Z" });
      const mine = { id: "MOJ", name, createdTime: "2026-01-01T00:00:00Z" };
      f.folders.push(mine);
      return mine;
    });
    const s = driveStore("u@example.test", secrets, f.api);
    await s.put("a.md", "x");
    expect(f.files[0].folderId).toBe("SUPER");
  });

  it("zlyhanie pri zakladaní priečinka sa nezapamätá, ďalší pokus skúsi znova", async () => {
    const f = fake();
    f.api.listFolders.mockRejectedValueOnce(new Error("sieť"));
    const s = driveStore("u@example.test", secrets, f.api);
    await expect(s.put("a.md", "x")).rejects.toThrow("sieť");
    await expect(s.put("a.md", "x")).resolves.toBeUndefined();
  });

  it("get chýbajúceho súboru alebo priečinka vráti null a priečinok nezakladá", async () => {
    const f = fake();
    const s = driveStore("u@example.test", secrets, f.api);
    expect(await s.get("nic.md")).toBeNull();
    expect(f.api.createFolder).not.toHaveBeenCalled();
    await s.put("a.md", "x");
    expect(await s.get("nic.md")).toBeNull();
  });

  it("get: súbor zmazaný medzi hľadaním a čítaním (404) je null, iná chyba nie", async () => {
    const folder = { id: "D", name: "Znalostná báza", createdTime: "2026-01-01T00:00:00Z" };
    const f = fake({ folders: [folder], files: [{ id: "1", name: "a.md", folderId: "D", content: "x" }] });
    const s = driveStore("u@example.test", secrets, f.api);
    f.api.readFile.mockRejectedValueOnce(Object.assign(new Error("x"), { code: 404 }));
    expect(await s.get("a.md")).toBeNull();
    f.api.readFile.mockRejectedValueOnce(Object.assign(new Error("x"), { code: 500 }));
    await expect(s.get("a.md")).rejects.toThrow();
  });

  it("list vráti zoradené cesty súborov v priečinku, bez duplicít a cudzích mien", async () => {
    const folder = { id: "D", name: "Znalostná báza", createdTime: "2026-01-01T00:00:00Z" };
    const mk = (id: string, name: string): Stored => ({ id, name, folderId: "D", content: "" });
    const f = fake({ folders: [folder], files: [mk("1", "b.md"), mk("2", "a.md"), mk("3", "a.md"), mk("4", "../x.md"), mk("5", "poznamka.txt")] });
    expect(await driveStore("u@example.test", secrets, f.api).list()).toEqual(["a.md", "b.md"]);
  });

  it("list bez priečinka je prázdny a nič nezakladá", async () => {
    const f = fake();
    expect(await driveStore("u@example.test", secrets, f.api).list()).toEqual([]);
    expect(f.api.createFolder).not.toHaveBeenCalled();
  });
});

describe("driveStore: skutočný klient (bez siete)", () => {
  it("scope je drive.file a subjekt ide z argumentu cez buildGoogleAuth ako DWD", async () => {
    vi.resetModules();
    const buildGoogleAuth = vi.fn(() => ({}));
    const list = vi.fn(async () => {
      throw { message: "unauthorized_client" };
    });
    vi.doMock("../../../lib/google-auth.js", () => ({ buildGoogleAuth }));
    vi.doMock("googleapis", () => ({ google: { drive: () => ({ files: { list } }) } }));
    const mod = await import("../../../lib/kb/store/drive.js");
    expect(mod.DRIVE_SCOPE).toBe("https://www.googleapis.com/auth/drive.file");
    const sec = { ...secrets, saKey: JSON.stringify({ client_id: "1234567890" }) };
    const err = await mod.driveStore("niekto@example.test", sec).get("a.md").catch((e: Error) => e);
    expect(buildGoogleAuth).toHaveBeenCalledWith({ key: "kb", email: "niekto@example.test", auth: "dwd" }, sec, [DRIVE_SCOPE]);
    expect((err as Error).message).toMatch(/drive\.file/);
    expect((err as Error).message).toMatch(/1234567890/);
    vi.doUnmock("../../../lib/google-auth.js");
    vi.doUnmock("googleapis");
  });
});

describe("driveStore: opakovaný put a oneskorený index", () => {
  it("dva súbežné put-y tej istej novej cesty vytvoria jeden súbor a vyhrá posledný zápis", async () => {
    const f = fake();
    const s = driveStore("u@example.test", secrets, f.api);
    await Promise.all([s.put("a.md", "prvý"), s.put("a.md", "druhý")]);
    expect(f.files).toHaveLength(1);
    expect(f.api.createFile).toHaveBeenCalledTimes(1);
    expect(await s.get("a.md")).toBe("druhý");
  });

  it("put po puts, keď listFiles ešte nevidí vytvorený súbor, ho prepíše a nevytvorí duplicitu", async () => {
    const f = fake();
    const s = driveStore("u@example.test", secrets, f.api);
    await s.put("a.md", "jedna");
    // Index Drive zaostáva: list po vytvorení vráti prázdno.
    f.api.listFiles.mockImplementation(async () => []);
    await s.put("a.md", "dva");
    expect(f.api.createFile).toHaveBeenCalledTimes(1);
    expect(f.files).toHaveLength(1);
    expect(f.files[0].content).toBe("dva");
    expect(await s.get("a.md")).toBe("dva");
  });

  it("zmazaný súbor (update 404) sa po zrušení cache vytvorí znova", async () => {
    const f = fake();
    const s = driveStore("u@example.test", secrets, f.api);
    await s.put("a.md", "jedna");
    f.api.updateFile.mockRejectedValueOnce(Object.assign(new Error("x"), { code: 404 }));
    f.files.length = 0;
    await s.put("a.md", "dva");
    expect(f.files.map((x) => x.content)).toEqual(["dva"]);
  });

  it("404 na jednej ceste nezruší cache ostatných ciest (inak vznikne duplikát)", async () => {
    // Drive nemá „vytvor, ak neexistuje" a jeho výpis je eventually consistent: keď po 404 na
    // JEDNEJ ceste zahodíme id VŠETKÝCH ciest, ďalší zápis inej cesty sa musí spoľahnúť na výpis —
    // a ten práve nemusí nový súbor vidieť. Vtedy vznikne druhý súbor s tým istým názvom a téma sa
    // rozdvojí (čítanie potom vracia najstarší, teda zápis sa „stratí").
    const f = fake();
    const s = driveStore("u@example.test", secrets, f.api);
    await s.put("a.md", "jedna");
    await s.put("b.md", "jedna");
    // b.md niekto zmazal v Drive UI: update padne 404 a cesta sa obnoví.
    f.api.updateFile.mockRejectedValueOnce(Object.assign(new Error("x"), { code: 404 }));
    f.files.splice(f.files.findIndex((x) => x.name === "b.md"), 1);
    await s.put("b.md", "dva");
    // Výpis zaostáva presne pre a.md, ktorá medzitým nikam nezmizla.
    f.api.listFiles.mockImplementationOnce(async () => []);
    await s.put("a.md", "dva");
    expect(f.files.filter((x) => x.name === "a.md")).toHaveLength(1);
    expect(f.files.find((x) => x.name === "a.md")!.content).toBe("dva");
    expect(await s.get("a.md")).toBe("dva");
  });

  it("zmazaný priečinok (404) sa po zrušení cache založí znova", async () => {
    const f = fake();
    const s = driveStore("u@example.test", secrets, f.api);
    await s.put("a.md", "jedna");
    f.folders.length = 0;
    f.files.length = 0;
    f.api.listFiles.mockRejectedValueOnce(Object.assign(new Error("x"), { code: 404 }));
    await s.put("b.md", "dva");
    expect(f.folders).toHaveLength(1);
    expect(f.files.map((x) => x.name)).toEqual(["b.md"]);
  });
});

describe("slugify", () => {
  it("odstráni diakritiku a medzery a zmení ich na pomlčky", () => {
    expect(slugify("financie a dane")).toBe("financie-a-dane");
    expect(slugify("  Daň z príjmu: Žilina!  ")).toBe("dan-z-prijmu-zilina");
    expect(slugify("daň")).toBe(slugify("dan"));
  });
  it("výsledok s .md vždy prejde allowlistom, aj pri dlhom názve", async () => {
    const stem = slugify("Ľ".repeat(30) + " " + "š".repeat(100));
    expect(stem.length).toBeLessThanOrEqual(64);
    expect(stem).not.toMatch(/-$/);
    await expect(driveStore("u@example.test", secrets, fake().api).put(`${stem}.md`, "x")).resolves.toBeUndefined();
  });
  it("názov bez použiteľných znakov dá prázdny reťazec", () => {
    expect(slugify("!!! ???")).toBe("");
  });
});

describe("driveStore: subject a chyby", () => {
  it.each(["", "   ", "bez-zavinaca", "a b@example.test", undefined as never])("neplatný subject %j hneď zlyhá slovenskou chybou", (subj) => {
    expect(() => driveStore(subj, secrets, fake().api)).toThrow(/subjekt|e-mail/i);
  });

  it("vnorený tvar response.data.error.errors[] sa rozpozná ako vypnuté Drive API", async () => {
    const f = fake();
    f.api.listFolders.mockRejectedValueOnce({ message: "Forbidden", response: { data: { error: { code: 403, errors: [{ reason: "accessNotConfigured" }] } } } });
    const err = await driveStore("u@example.test", secrets, f.api).put("a.md", "x").catch((e) => e);
    expect(err.message).toMatch(/Google Drive API/);
    expect(err.message).not.toMatch(/Admin Console/);
  });

  it("preložená chyba nesie pôvodnú ako cause", async () => {
    const f = fake();
    const orig = { message: "unauthorized_client" };
    f.api.listFolders.mockRejectedValueOnce(orig);
    const err = await driveStore("u@example.test", secrets, f.api).put("a.md", "x").catch((e) => e);
    expect(err.cause).toBe(orig);
  });

  it("skutočný klient prejde všetky strany listFiles", async () => {
    vi.resetModules();
    const list = vi.fn(async (p: { q: string; pageToken?: string }) => {
      if (p.q.includes("mimeType = 'application/vnd.google-apps.folder'")) return { data: { files: [{ id: "D", name: "Znalostná báza" }] } };
      return p.pageToken
        ? { data: { files: [{ id: "2", name: "b.md" }] } }
        : { data: { files: [{ id: "1", name: "a.md" }], nextPageToken: "T" } };
    });
    vi.doMock("../../../lib/google-auth.js", () => ({ buildGoogleAuth: () => ({}) }));
    vi.doMock("googleapis", () => ({ google: { drive: () => ({ files: { list } }) } }));
    const mod = await import("../../../lib/kb/store/drive.js");
    expect(await mod.driveStore("u@example.test", secrets).list()).toEqual(["a.md", "b.md"]);
    expect(list.mock.calls.filter((c) => c[0].pageToken === "T")).toHaveLength(1);
    vi.doUnmock("../../../lib/google-auth.js");
    vi.doUnmock("googleapis");
  });
});
