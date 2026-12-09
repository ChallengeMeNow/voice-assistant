import { describe, it, expect, vi } from "vitest";
import { sentMailSource, type GmailLike, type GmailMessage } from "../../../lib/kb/sources/mail.js";
import type { MailAccount } from "../../../lib/mail/accounts.js";
import type { GoogleSecrets } from "../../../lib/google-auth.js";
import type { Item } from "../../../lib/kb/sources/types.js";

const account: MailAccount = { key: "test", email: "ucet@example.test", auth: "oauth" };
const secrets: GoogleSecrets = { saKey: "", oauthClientId: "", oauthClientSecret: "", oauthRefreshToken: "" };

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const plain = (s: string) => ({ mimeType: "text/plain", body: { data: b64(s) } });
const html = (s: string) => ({ mimeType: "text/html", body: { data: b64(s) } });
function msg(id: string, subject: string, part: object, extra: object = {}): GmailMessage {
  return {
    id,
    internalDate: "1767323045000",
    payload: { headers: [{ name: "Subject", value: subject }, { name: "To", value: "adresat@example.test" }], ...part },
    ...extra,
  } as GmailMessage;
}

type Page = { ids: string[]; nextPageToken?: string };
function fake(pages: Page[], messages: GmailMessage[]) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const list = vi.fn(async (p: Parameters<GmailLike["list"]>[0]) => pages[p.pageToken ? Number(p.pageToken) : 0]);
  const get = vi.fn(async (id: string) => byId.get(id)!);
  return { client: { list, get } as GmailLike, list, get };
}
const one = (...messages: GmailMessage[]) => fake([{ ids: messages.map((m) => m.id) }], messages);
async function collect(client: GmailLike): Promise<Item[]> {
  const out: Item[] = [];
  for await (const it of sentMailSource(account, secrets, client).list()) out.push(it);
  return out;
}
const textOf = async (body: string, subject = "Predmet") => (await collect(one(msg("m1", subject, plain(body))).client))[0]?.text;

describe("sentMailSource", () => {
  it("číta iba SENT a vracia predmet + telo bez príloh", async () => {
    const m = msg("m1", "Faktúra", {
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "multipart/alternative", parts: [plain("Ahoj, faktúru pošlem zajtra."), html("<p>iná verzia</p>")] },
        { mimeType: "text/plain", filename: "poznamky.txt", body: { data: b64("OBSAH PRILOHY") } },
      ],
    });
    const { client, list } = one(m);
    const items = await collect(client);
    expect(list.mock.calls[0][0].q).toContain("in:sent");
    expect(list.mock.calls[0][0].labelIds).toEqual(["SENT"]);
    expect(items).toEqual([
      { id: "m1", source: "mail", when: "2026-01-02T03:04:05.000Z", text: "Faktúra\n\nAhoj, faktúru pošlem zajtra." },
    ]);
    expect(items[0].text).not.toContain("PRILOHY");
    expect(items[0].text).not.toContain("example.test");
  });

  it("text/html bez text/plain sa zbaví značiek a entít", async () => {
    const m = msg("m1", "HTML", html("<style>p{x:y}</style><div>Ahoj&nbsp;Peter,</div><div>vidíme sa &amp; zajtra</div>"));
    const [it] = await collect(one(m).client);
    expect(it.text).toBe("HTML\n\nAhoj Peter,\nvidíme sa & zajtra");
  });

  it("mail s tajomstvom v tele alebo v predmete zahodí celý", async () => {
    const { client } = one(
      msg("a", "ok", plain("kľúč ghp_0123456789abcdefghij tu")),
      msg("b", "token 1//0abcdefghijklmnop", plain("telo je v poriadku")),
      msg("c", "ok", plain("čisté")),
    );
    const items = await collect(client);
    expect(items.map((i) => i.id)).toEqual(["c"]);
  });

  it("stránkuje cez pageToken, kým sú ďalšie strany, a je lenivý", async () => {
    const ms = [msg("a", "A", plain("jedna")), msg("b", "B", plain("dva")), msg("c", "C", plain("tri"))];
    const pages = [{ ids: ["a", "b"], nextPageToken: "1" }, { ids: ["c"] }];
    const all = fake(pages, ms);
    expect((await collect(all.client)).map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(all.list).toHaveBeenCalledTimes(2);
    expect(all.list.mock.calls[1][0].pageToken).toBe("1");

    const lazy = fake(pages, ms);
    for await (const it of sentMailSource(account, secrets, lazy.client).list()) {
      expect(it.id).toBe("a");
      break;
    }
    expect(lazy.list).toHaveBeenCalledTimes(1);
    expect(lazy.get).toHaveBeenCalledTimes(1);
  });

  it("zmazaná správa (404) sa preskočí, iná chyba prerušená nie je skrytá", async () => {
    const ms = [msg("b", "B", plain("dva"))];
    const f = fake([{ ids: ["a", "b"] }], ms);
    f.get.mockImplementationOnce(async () => {
      throw Object.assign(new Error("x"), { code: 404 });
    });
    expect((await collect(f.client)).map((i) => i.id)).toEqual(["b"]);
    f.get.mockImplementationOnce(async () => {
      throw Object.assign(new Error("x"), { code: 403 }); // 403 sa neopakuje (na rozdiel od 429/5xx)
    });
    await expect(collect(f.client)).rejects.toThrow();
  });

  it("mail bez vlastného textu (len preposlaný obsah) sa vynechá", async () => {
    const fwd = "---------- Forwarded message ---------\nFrom: niekto\n\ncudzí text";
    expect(await textOf(fwd)).toBeUndefined();
    expect(await textOf("> iba citácia\n> druhý riadok")).toBeUndefined();
  });
});

describe("sentMailSource: citácie a podpisy", () => {
  it("odstráni riadky s > a hlavičku Dňa … napísal(a):", async () => {
    const t = await textOf("Súhlasím.\n\nDňa 5. 12. 2026 o 10:00 Peter <j@example.test> napísal:\n\n> cudzia veta\n> ďalšia\n\nA ešte jedno.");
    expect(t).toBe("Predmet\n\nSúhlasím.\n\nA ešte jedno.");
  });

  it("zachová inline odpovede medzi citovanými riadkami", async () => {
    const t = await textOf("On Mon, Dec 5, 2026 at 10:00 AM Jo <j@example.test> wrote:\n> Otázka 1?\nAno.\n> Otázka 2?\nNie.");
    expect(t).toBe("Predmet\n\nAno.\nNie.");
  });

  it("hlavička rozlomená na dva riadky (EN, SK, CZ)", async () => {
    for (const head of [
      "On Mon, Dec 5, 2026 at 10:00 AM Peter Novak <j@example.test>\nwrote:",
      "Dňa po 5. 12. 2026 o 10:00 Peter Novák <j@example.test>\nnapísal(a):",
      "Dne 5. 12. 2026 v 10:00 Jan Novák <j@example.test> napsal(a):",
      "V pá, 5. 12. 2026 v 10:00 Jan Novák <j@example.test> napsal:",
    ])
      expect(await textOf(`Moja veta.\n\n${head}\n> cudzie\n`)).toBe("Predmet\n\nMoja veta.");
  });

  it("odreže prepísanú a Outlook hlavičku vrátane všetkého pod ňou", async () => {
    for (const cut of [
      "-----Original Message-----\nFrom: x\ncudzie",
      "-----Pôvodná správa-----\ncudzie",
      "---------- Preposlaná správa ----------\ncudzie",
      "Od: Peter\nOdoslané: 5. decembra 2026 10:00\nKomu: ja\nPredmet: x\n\ncudzie",
      "From: Joe\nSent: Monday\nTo: me\nSubject: x\n\ncudzie",
    ])
      expect(await textOf(`Moja veta.\n\n${cut}`)).toBe("Predmet\n\nMoja veta.");
  });

  it("samotné Od: v texte bez nasledujúcich hlavičiek sa nerežie", async () => {
    expect(await textOf("Od: pondelka budem preč.\nDo videnia.")).toBe("Predmet\n\nOd: pondelka budem preč.\nDo videnia.");
  });

  it("odreže podpis za -- a pätu z mobilu", async () => {
    expect(await textOf("Ahoj.\n\n-- \nJana\n0900 000 000")).toBe("Predmet\n\nAhoj.");
    expect(await textOf("Ahoj.\n\nOdoslané z môjho iPhonu")).toBe("Predmet\n\nAhoj.");
    expect(await textOf("Ahoj.\n\nSent from my iPhone")).toBe("Predmet\n\nAhoj.");
  });

  it("HTML: vyhodí blockquote aj gmail_quote", async () => {
    const m = msg("m1", "H", html('<div>Moje.</div><div class="gmail_quote"><div class="gmail_attr">Dňa x napísal:</div><blockquote><blockquote>vnorené</blockquote>cudzie</blockquote></div>'));
    const [it] = await collect(one(m).client);
    expect(it.text).toBe("H\n\nMoje.");
  });

  it("Gmail SK/CZ hlavička bez úvodného slova (skrátený deň) sa zahodí aj s menom a e-mailom", async () => {
    for (const head of [
      "st 5. 12. 2026 v 10:00 uživatel Jan Novák <j@x.test> napsal:",
      "po 5. 12. 2026 v 10:00 Jan Novák <j@x.test> napsal(a):",
      "pi 4. 12. 2026 o 10:00 Peter Horák <j@x.test> napísal(a):",
      "Mon, 5 Dec 2026, 10:00 Jo <j@x.test> wrote:",
    ]) {
      const t = await textOf(`Moja veta.\n\n${head}\n> cudzie\n`);
      expect(t).toBe("Predmet\n\nMoja veta.");
    }
  });

  it("prózu začínajúcu Pôvodná správa / Original message nepovažuje za značku preposlania", async () => {
    expect(await textOf("Pôvodná správa bola chybná, opravujem.\nDruhý riadok.")).toBe("Predmet\n\nPôvodná správa bola chybná, opravujem.\nDruhý riadok.");
    expect(await textOf("Original message was wrong.\nOk.")).toBe("Predmet\n\nOriginal message was wrong.\nOk.");
  });

  it("zalomená hlavička citátu neprenesie meno a adresu cudzieho človeka", async () => {
    const cases: [string, string][] = [
      // zalomenie pred slovesom
      ["Dobrý deň, posielam zmluvu.\n\nst 5. 12. 2026 v 10:00 uživatel Jan Novák <jan.novak@firma.test>\nnapsal:\n> cudzí text zmluvy\n", "Predmet\n\nDobrý deň, posielam zmluvu."],
      // zalomenie pred adresou
      ["Ahoj.\n\nst 5. 12. 2026 v 10:00 uživatel Jan Novák\n<jan.novak@firma.test> napsal:\n> cudzí text zmluvy\n", "Predmet\n\nAhoj."],
      // zalomenie na tri riadky
      ["Ahoj.\n\nst 5. 12. 2026 v 10:00 uživatel Jan Novák\n<jan.novak@firma.test>\nnapsal:\n> cudzí text zmluvy\n", "Predmet\n\nAhoj."],
      // bez prázdneho riadku nad hlavičkou sa používateľova veta nesmie zjesť
      ["Ahoj.\nst 5. 12. 2026 v 10:00 uživatel Jan Novák\n<jan.novak@firma.test> napsal:\n> cudzí text\n", "Predmet\n\nAhoj."],
    ];
    for (const [body, want] of cases) {
      const t = await textOf(body);
      expect(t).toBe(want);
      expect(t).not.toContain("jan.novak@firma.test");
      expect(t).not.toContain("Jan Novák");
    }
  });

  it("zalomená hlavička s prázdnym riadkom pred citátom (tvar z korpusu) nič neprenesie", async () => {
    // Gmail dáva medzi hlavičku a citát prázdny riadok a v SK/CZ tvare zalamuje adresu.
    // Tvar, ktorý Gmail dáva pri správach preposlaných cez portály.
    const body =
      "Dobrý deň, posielam podklady.\n\nS pozdravom,\nJana Nováková\n\n" +
      "št 4. 12. 2026 o 10:00 Obchod XY s. r. o. / cez portal.example <\nweb@portal.example> napísal(a):\n\n> cudzí text\n> druhý riadok\n";
    const t = await textOf(body);
    expect(t).toBe("Predmet\n\nDobrý deň, posielam podklady.\n\nS pozdravom,\nJana Nováková");
    expect(t).not.toContain("web@portal.example");
    expect(t).not.toContain("portal.example");
    expect(t).not.toContain("Obchod XY");
    // To isté so zalomením o jeden token neskôr (adresa celá na prvom riadku).
    const later = await textOf(
      "Ahoj.\n\nšt 4. 12. 2026 o 10:00 Obchod XY s. r. o. / cez portal.example <web@portal.example>\nnapísal(a):\n\n> cudzí text\n",
    );
    expect(later).toBe("Predmet\n\nAhoj.");
    expect(later).not.toContain("web@portal.example");
  });

  it("samotný rok nie je dátum: veta nad hlavičkou ostáva", async () => {
    const t = await textOf("Verzia 2026 pre <klienta>\nšéf napísal:\n> citát\nSúhlasím.");
    expect(t).toBe("Predmet\n\nVerzia 2026 pre <klienta>\nSúhlasím.");
  });

  it("dva riadky používateľovho textu sa nespoja len preto, že pod nimi je citát", async () => {
    // Bez kotvy na dátum/čas v prvom riadku by sa veta nad hlavičkou vtiahla do hlavičky.
    const t = await textOf("Stretnutie potvrdzujem.\nToto som mu napísal:\n> moja citovaná veta\nKoniec.");
    expect(t).toBe("Predmet\n\nStretnutie potvrdzujem.\nKoniec.");
  });

  it("Apple Mail „Begin forwarded message:“ odreže celý preposlaný mail", async () => {
    const en = await textOf("Posielam.\n\nBegin forwarded message:\n\nFrom: Jan Novák <jan@x.test>\n\nTu je cudzí text faktúry na 1200 eur.");
    expect(en).toBe("Predmet\n\nPosielam.");
    const sk = await textOf("Posielam.\n\nZačiatok preposlanej správy:\n\nOd: Jan Novák <jan@x.test>\n\nTu je cudzí text faktúry na 1200 eur.");
    expect(sk).toBe("Predmet\n\nPosielam.");
  });

  it("Outlook HTML odpoveď (divRplyFwdMsg) sa odreže", async () => {
    const m = msg("m1", "O", html('<div>Moje.</div><hr><div id="divRplyFwdMsg"><b>Od:</b> Peter</div><div>cudzie</div>'));
    const [it] = await collect(one(m).client);
    expect(it.text).toBe("O\n\nMoje.");
  });
});

describe("sentMailSource: prílohy message/rfc822", () => {
  const eml = { mimeType: "message/rfc822", filename: "fwd.eml", body: {}, parts: [plain("CUDZI TEXT Z EML")] };
  it("HTML-only mail s .eml prílohou vezme HTML, nie text z prílohy", async () => {
    const m = msg("m1", "E", { mimeType: "multipart/mixed", parts: [html("<div>Moje HTML.</div>"), eml] });
    const [it] = await collect(one(m).client);
    expect(it.text).toBe("E\n\nMoje HTML.");
  });
  it("hlavné telo vyhráva nad text/plain z vedľajšej vetvy multipart/mixed", async () => {
    // Pripísaná pätička antivíru je samostatná vetva mixed. Hľadanie prvého text/plain v celom
    // strome ju uprednostnilo pred používateľovým HTML textom a z položky ostala pätička.
    const m = msg("m1", "S", {
      mimeType: "multipart/mixed",
      parts: [
        { mimeType: "multipart/alternative", parts: [html("<div>používateľov hlavný text s rozhodnutím</div>")] },
        plain("Tato zprava byla zkontrolovana antivirem."),
      ],
    });
    const [it] = await collect(one(m).client);
    expect(it.text).toBe("S\n\npoužívateľov hlavný text s rozhodnutím");
    expect(it.text).not.toContain("antivirem");
  });

  it("prázdne telo + .eml príloha = žiadna položka", async () => {
    const m = msg("m1", "E", { mimeType: "multipart/mixed", parts: [{ mimeType: "text/plain", body: {} }, eml] });
    expect(await collect(one(m).client)).toEqual([]);
  });
  it("message/rfc822 bez názvu súboru sa tiež neberie", async () => {
    const m = msg("m1", "E", { mimeType: "multipart/mixed", parts: [html("<div>Moje.</div>"), { mimeType: "message/rfc822", parts: [plain("CUDZI")] }] });
    const [it] = await collect(one(m).client);
    expect(it.text).toBe("E\n\nMoje.");
  });
});

describe("sentMailSource — 429 a 5xx od Gmailu", () => {
  const collectRetry = async (client: GmailLike, waits: number[], attempts = 5) => {
    const out: Item[] = [];
    const retry = { attempts, baseDelayMs: 10, sleep: async (ms: number) => void waits.push(ms) };
    for await (const it of sentMailSource(account, secrets, client, retry).list()) out.push(it);
    return out;
  };

  it("429 pri get sa po čakaní zopakuje, beh nespadne", async () => {
    const f = one(msg("a", "A", plain("prvá")));
    const real = f.get.getMockImplementation()!;
    let n = 0;
    f.get.mockImplementation(async (id: string) => {
      if (++n <= 2) throw Object.assign(new Error("Rate Limit Exceeded"), { code: 429 });
      return real(id);
    });
    const waits: number[] = [];
    expect((await collectRetry(f.client, waits)).map((i) => i.id)).toEqual(["a"]);
    expect(waits).toEqual([10, 20]); // exponenciálne
  });

  it("503 pri list sa zopakuje", async () => {
    const f = one(msg("a", "A", plain("prvá")));
    const real = f.list.getMockImplementation()!;
    let n = 0;
    f.list.mockImplementation(async (p: Parameters<GmailLike["list"]>[0]) => {
      if (++n === 1) throw Object.assign(new Error("backend error"), { status: 503 });
      return real(p);
    });
    const waits: number[] = [];
    expect((await collectRetry(f.client, waits)).map((i) => i.id)).toEqual(["a"]);
    expect(waits).toEqual([10]);
  });

  it("po vyčerpaní pokusov chyba prejde k volajúcemu", async () => {
    const f = one(msg("a", "A", plain("prvá")));
    f.get.mockImplementation(async () => {
      throw Object.assign(new Error("Rate Limit Exceeded"), { code: 429 });
    });
    const waits: number[] = [];
    await expect(collectRetry(f.client, waits, 3)).rejects.toThrow("Rate Limit Exceeded");
    expect(waits).toEqual([10, 20]);
    expect(f.get).toHaveBeenCalledTimes(3);
  });

  it("403 ani 404 sa neopakujú", async () => {
    const f = fake([{ ids: ["a", "b"] }], [msg("b", "B", plain("druhá"))]);
    const real = f.get.getMockImplementation()!;
    f.get.mockImplementationOnce(async () => {
      throw Object.assign(new Error("not found"), { code: 404 });
    });
    const waits: number[] = [];
    expect((await collectRetry(f.client, waits)).map((i) => i.id)).toEqual(["b"]);
    expect(waits).toEqual([]);
    f.get.mockImplementationOnce(async () => {
      throw Object.assign(new Error("forbidden"), { code: 403 });
    });
    await expect(collectRetry(f.client, waits)).rejects.toThrow("forbidden");
    expect(waits).toEqual([]);
    expect(real).toBeTruthy();
  });
});

describe("sentMailSource — skip", () => {
  const three = () => fake([{ ids: ["a", "b", "c"] }], [msg("a", "A", plain("prvá")), msg("b", "B", plain("druhá")), msg("c", "C", plain("tretia"))]);
  const run = async (client: GmailLike, skip?: (id: string) => boolean) => {
    const out: Item[] = [];
    for await (const it of sentMailSource(account, secrets, client).list(skip)) out.push(it);
    return out;
  };

  it("preskočené id sa nestahujú — get sa na ne nevolá", async () => {
    const { client, get } = three();
    const items = await run(client, (id) => id !== "c");
    expect(get.mock.calls.map((c) => c[0])).toEqual(["c"]);
    expect(items.map((i) => i.id)).toEqual(["c"]);
  });

  it("bez skip argumentu sa chová ako predtým", async () => {
    const { client, get } = three();
    const items = await run(client);
    expect(get).toHaveBeenCalledTimes(3);
    expect(items.map((i) => i.id)).toEqual(["a", "b", "c"]);
  });

  it("skip dostáva presne id z messages.list", async () => {
    const { client } = three();
    const seen: string[] = [];
    await run(client, (id) => (seen.push(id), false));
    expect(seen).toEqual(["a", "b", "c"]);
  });

  it("skip, ktorý vyhodí, beh nezhltne — chyba sa dostane k volajúcemu a get sa nezavolá", async () => {
    const { client, get } = three();
    await expect(run(client, () => { throw new Error("skip zlyhal"); })).rejects.toThrow("skip zlyhal");
    expect(get).not.toHaveBeenCalled();
  });
});

// ── minory odložené na po prvom behu ─────────────────────────────────────────
// Všetky tri sú tá istá trieda: pravidlo o cudzom texte zaberie na používateľovom VLASTNOM texte
// a zahodí ho. Postup si pamätá iba id, takže taká strata je trvalá — preto PARSER_VERSION.
describe("sentMailSource: značka preposlania vo vlastnej próze", () => {
  it("samotný riadok „Pôvodná správa:“ bez citátu pod sebou neodreže používateľov text", async () => {
    const t = await textOf(
      "Posielam znova, prvý mail sa niekde stratil.\n\nPôvodná správa:\n\n" +
        "Ahoj Peter, faktúru pošlem zajtra a v piatok sa zastavím na pobočke.\nDohodnuté teda na piatok.",
    );
    expect(t).toContain("faktúru pošlem zajtra");
    expect(t).toContain("Dohodnuté teda na piatok.");
  });

  it("tá istá značka S citátom pod sebou reže ako doteraz (Gmail, Outlook, Apple Mail)", async () => {
    // Každý skutočný klient dá pod značku buď riadky s „>“, alebo hlavičky Od:/From:.
    const cases = [
      "Posielam.\n\nPôvodná správa:\n> cudzí text zmluvy\n> druhý riadok",
      "Posielam.\n\nZačiatok preposlanej správy:\n\nOd: Jan Novák <jan@x.test>\nPredmet: faktúra\n\nTu je cudzí text.",
      "Posielam.\n\nBegin forwarded message:\n\nFrom: Jan Novák <jan@x.test>\n\nTu je cudzí text faktúry.",
      "Posielam.\n\nForwarded message:\n\nDňa 5. 12. 2026 o 10:00 Peter <j@x.test> napísal:\n> cudzie",
    ];
    for (const body of cases) {
      const t = await textOf(body);
      expect(t, body).toBe("Predmet\n\nPosielam.");
      expect(t).not.toContain("cudzí");
      expect(t).not.toContain("jan@x.test");
    }
  });

  it("pomlčkový tvar značky reže vždy — píše ho stroj, nie človek", async () => {
    for (const body of [
      "Moja veta.\n\n-----Original Message-----\n\nnasleduje cudzí text bez hlavičiek",
      "Moja veta.\n\n---------- Forwarded message ---------\n\ncudzí text bez hlavičiek",
      "Moja veta.\n\n-----Pôvodná správa-----\n\ncudzí text bez hlavičiek",
    ])
      expect(await textOf(body), body).toBe("Predmet\n\nMoja veta.");
  });
});

describe("sentMailSource: osamotené „--“ v próze", () => {
  it("„--“ ako oddeľovač odseku s dlhým textom pod sebou neodreže zvyšok", async () => {
    const t = await textOf(
      "Zhrnutie k zákazke Novák:\n\n--\n\n1. cena 1200 eur bez DPH\n2. termín piatok 12. 12.\n" +
        "3. doprava je v cene\n4. záruka 24 mesiacov\n5. platba na faktúru\n6. montáž u nich\n" +
        "7. kontakt na technika pošlem\n8. zmluvu pripravím\n9. podpis na pobočke\n" +
        "Ak s niečím nesúhlasíš, napíš mi do stredy a prepíšem to.",
    );
    expect(t).toContain("cena 1200 eur");
    expect(t).toContain("napíš mi do stredy");
  });

  it("skutočný oddeľovač podpisu reže ďalej — s medzerou aj bez nej", async () => {
    expect(await textOf("Ahoj.\n\n-- \nJana\n0900 000 000")).toBe("Predmet\n\nAhoj.");
    expect(await textOf("Ahoj.\n\n--\nJana Nováková\nFirma B s.r.o.\nwww.firma-b.example")).toBe("Predmet\n\nAhoj.");
    // „-- “ s medzerou je tvar, ktorý píšu klienti: reže aj keď je pod ním veľa textu.
    const long = Array.from({ length: 12 }, (_, i) => `riadok podpisu ${i}`).join("\n");
    expect(await textOf(`Ahoj.\n\n-- \n${long}`)).toBe("Predmet\n\nAhoj.");
  });
});

describe("sentMailSource: zostatky po odrezanom bloku", () => {
  it("Outlook linka z podčiarkovníkov pred hlavičkou neostane na konci položky", async () => {
    const t = await textOf(
      "Ahoj, posielam podklady.\n\n________________________________\n" +
        "Od: Peter Horák <j@x.test>\nOdoslané: 5. decembra 2026 10:00\nKomu: ja\nPredmet: x\n\ncudzí text",
    );
    expect(t).toBe("Predmet\n\nAhoj, posielam podklady.");
  });

  it("pomlčková linka pred citátom tiež neostane", async () => {
    const t = await textOf("Súhlasím s cenou.\n\n--------------------------------\n> cudzí text\n> druhý riadok");
    expect(t).toBe("Predmet\n\nSúhlasím s cenou.");
  });

  it("značka preposlania, pod ktorou už nič nie je, neostane ako ohryzok", async () => {
    // Odkedy dvojbodková značka reže až s citátom pod sebou, môže ostať visieť na konci položky
    // („Posielam znova. / Pôvodná správa:" a nič ďalšie) — sama o sebe nehovorí nič.
    expect(await textOf("Posielam znova.\n\nPôvodná správa:")).toBe("Predmet\n\nPosielam znova.");
    expect(await textOf("Posielam.\n\nZačiatok preposlanej správy:\n\n")).toBe("Predmet\n\nPosielam.");
    // S textom pod sebou značka ostáva: je to používateľov úvod k tomu, čo posiela znova.
    const s = await textOf("Posielam znova.\n\nPôvodná správa:\n\nAhoj, v piatok to doveziem.");
    expect(s).toContain("Pôvodná správa:");
    expect(s).toContain("v piatok to doveziem");
  });

  it("linka v strede používateľovho textu sa nemaže", async () => {
    const t = await textOf("Prvá časť.\n\n--------------------------------\n\nDruhá časť.");
    expect(t).toContain("--------------------------------");
    expect(t).toContain("Druhá časť.");
  });
});
