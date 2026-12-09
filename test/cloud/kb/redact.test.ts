import { describe, it, expect } from "vitest";
import { findSecrets, isSafe } from "../../../lib/kb/redact.js";

// Falošná adresa Slack webhooku (T024BE7LD je príkladové ID z dokumentácie Slacku). Skladá sa z častí,
// aby ju skenery tajomstiev (napr. GitHub secret scanning) nehlásili ako skutočný únik.
const FAKE_SLACK_HOOK = ["https://hooks.slack.com/services", "T024BE7LD", "B01234567", "aBcDeFgHiJkLmNoPqRsTuVwX"].join("/");

describe("isSafe / findSecrets", () => {
  it("zachytí súkromný kľúč, Google refresh token, Anthropic kľúč a GitHub token", () => {
    for (const s of ["-----BEGIN PRIVATE KEY-----", "1//0abcdefghijklmnop", "sk-ant-api03-xxxx", "ghp_0123456789abcdefghij"])
      expect(isSafe(`text ${s} text`)).toBe(false);
  });

  it("riadok z .env s hodnotou je nebezpečný, samotný názov premennej nie", () => {
    expect(isSafe("GMAIL_OAUTH_REFRESH_TOKEN=1//0abcdefghijklmnop")).toBe(false);
    expect(isSafe("premenná GMAIL_OAUTH_REFRESH_TOKEN treba doplniť")).toBe(true);
  });

  it("bežný mail prejde", () => {
    expect(isSafe("Ahoj Peter, faktúru pošlem zajtra.")).toBe(true);
  });

  it("prázdny text a dlhý text neškodia", () => {
    expect(isSafe("")).toBe(true);
    expect(isSafe("a ".repeat(200_000))).toBe(true);
    expect(isSafe("ľščťžýáíéô 🙂 " .repeat(1000))).toBe(true);
  });

  it("vracia druh a pozíciu nálezu, nie samotnú hodnotu tajomstva", () => {
    const secret = "ghp_0123456789abcdefghij";
    const text = `ahoj ${secret} koniec`;
    const hits = findSecrets(text);
    expect(hits).toEqual([{ kind: "github", at: 5 }]);
    expect(JSON.stringify(hits)).not.toContain(secret);
  });

  // \b pred prefixom nevznikne po „_" ani po písmene: presne tak vyzerá výpis .env v prepise.
  // Falošný negatív tu znamená, že skutočný kľúč pôjde natrvalo na Drive.
  it("token nalepený na názov premennej (GITHUB_ghp_…) sa nájde", () => {
    expect(isSafe("GITHUB_ghp_0123456789abcdefghij")).toBe(false);
    expect(isSafe("xGITHUB_github_pat_11ABCDEFGH0123456789_abcdefghijklmnop")).toBe(false);
    expect(isSafe("AWS_KEY_AKIAABCDEFGHIJKLMNOP")).toBe(false);
    expect(isSafe("id AKIAABCDEFGHIJKLMNOP_test")).toBe(false);
  });

  it("nájde AWS kľúč a PEM blok s druhom", () => {
    expect(findSecrets("id AKIAABCDEFGHIJKLMNOP tu")).toEqual([{ kind: "aws", at: 3 }]);
    expect(findSecrets("-----BEGIN RSA PRIVATE KEY-----")[0]?.kind).toBe("pem");
  });

  it("krátka hodnota priradená premennej nie je tajomstvo", () => {
    expect(isSafe("API_TOKEN=abc")).toBe(true);
  });
});

describe("fix round 1: moderné tokeny, dvojbodka, úvodzovky, Bearer/JWT, URL heslo", () => {
  const kinds = (s: string) => findSecrets(s).map((h) => h.kind);

  it("moderné tokeny dodávateľov (github_pat_, sk-proj-, xox, sk_live_, AIza, ya29., ASIA)", () => {
    expect(kinds("x github_pat_11ABCDEFGH0123456789_abcdefghijklmnop x")).toContain("github-pat");
    expect(kinds("x sk-proj-abcdefghijklmnopqrstuv x")).toContain("openai");
    expect(kinds("x xoxb-1234567890-abcdefghij x")).toContain("slack");
    expect(kinds("x sk_live_abcdefghijklmnop x")).toContain("stripe");
    expect(kinds("x AIzaSyA1234567890abcdefghijklmnopqrstu x")).toContain("google-api");
    expect(kinds("x ya29.a0AfH6SMBabcdefghijklmnop x")).toContain("google-access");
    expect(kinds("x ASIAABCDEFGHIJKLMNOP x")).toContain("aws");
  });

  it("kľúč s dvojbodkou alebo v JSON/YAML tvare (password:, client_secret:, PASSWD, PWD)", () => {
    expect(kinds("password: Tr0ub4dor&3xyz")).toContain("config-colon");
    expect(kinds('"password": "Tr0ub4dor&3xyz"')).toContain("config-colon");
    expect(kinds("client_secret: GOCSPX-abcdefghijklmnop")).toContain("config-colon");
    expect(kinds("PASSWD=Tr0ub4dor&3xyz")).toContain("env-assignment");
    expect(kinds("PWD=Tr0ub4dor&3xyz")).toContain("env-assignment");
  });

  it("hodnota v úvodzovkách s medzerami sa nekráti na prvej medzere", () => {
    expect(kinds('TOKEN="abc def ghi jkl mno"')).toContain("env-assignment");
    expect(kinds("password='correct horse battery staple'")).toContain("env-assignment");
  });

  it("Bearer token a JWT", () => {
    expect(kinds("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghij")).toContain("bearer");
    expect(kinds("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghij")).toContain("jwt");
  });

  it("URL s heslom v connection stringu", () => {
    expect(kinds("postgresql://postgres:s3cretPass@db.example.com:5432/postgres")).toContain("url-credentials");
  });

  it("ordinary text with colons and bare names stays safe (no over-catch)", () => {
    expect(isSafe("Poznámka: faktúru pošlem zajtra, nezabudnite na platbu.")).toBe(true);
    expect(isSafe("password: nezabudneme")).toBe(true);
    expect(isSafe("GMAIL_OAUTH_REFRESH_TOKEN: treba doplniť")).toBe(true);
    expect(isSafe("https://example.com/cesta/k/suboru")).toBe(true);
    expect(isSafe("Heslo do Wi-Fi je v trezore, nie v maile.")).toBe(true);
  });
});

describe("fix round 2: falošné poplachy po rozšírení", () => {
  const kinds = (s: string) => findSecrets(s).map((h) => h.kind);

  it("slovenská diakritika v hodnote nie je tajomstvo (finding 1)", () => {
    expect(isSafe("password: nezabudnuteľné")).toBe(true);
    expect(isSafe("Token: nezabudnuteľné")).toBe(true);
    expect(isSafe("Heslo: nezabudnuteľné")).toBe(true);
  });

  it("Key:/Secret:/Pass: s pomlčkovým popisom nie sú tajomstvá (finding 2)", () => {
    expect(isSafe("Key: Q3-2026-planning-doc")).toBe(true);
    expect(isSafe("Key: Account-Manager-Q4")).toBe(true);
    expect(isSafe("Secret: ProjectApollo-Phase2-Launch")).toBe(true);
    expect(isSafe("PASS: test-results-2026-12")).toBe(true);
    expect(isSafe("Pass: 2026-12-08T10:00:00Z")).toBe(true);
    expect(isSafe("Pass: 12345-67890-ABCDE")).toBe(true);
  });

  it("PWD= a pwd: s cestou k priečinku nie sú tajomstvá (finding 3)", () => {
    expect(isSafe("PWD=/home/user/Developer/voice-assistant")).toBe(true);
    expect(isSafe("PWD=~/Developer/foo-bar-baz-qux")).toBe(true);
    expect(isSafe("pwd: /home/user/Developer/voice-assistant")).toBe(true);
    expect(isSafe('PWD="/home/user/My Projects/app"')).toBe(true);
  });

  it("URL s prázdnym užívateľom (redis) je zachytená (finding 4)", () => {
    expect(kinds("redis://:s3cretPass@host:6379")).toContain("url-credentials");
  });

  it("zachované zachytávanie: lowercase colon tvary a moderné tokeny", () => {
    expect(kinds("pwd: Tr0ub4dor&3xyz")).toContain("config-colon");
    expect(kinds("password: Tr0ub4dor&3xyz")).toContain("config-colon");
    expect(kinds('"password": "Tr0ub4dor&3xyz"')).toContain("config-colon");
    expect(kinds("client_secret: GOCSPX-abcdefghijklmnop")).toContain("config-colon");
    expect(kinds("x sk-svcacct-abcdefghijklmnopqrstuv x")).toContain("openai");
    expect(kinds("x sk-admin-abcdefghijklmnopqrstuv x")).toContain("openai");
    expect(kinds("x rk_test_abcdefghijklmnop x")).toContain("stripe");
    expect(kinds("x github_pat_11ABCDEFGH0123456789_abcdefghijklmnop x")).toContain("github-pat");
  });
});

describe("fix round 3: JSON/uppercase colon tvary, úzka výnimka pre cesty", () => {
  const kinds = (s: string) => findSecrets(s).map((h) => h.kind);

  it("JSON úvodzovky v kľúči aj veľkými písmenami sa chytia (quoted, case-insensitive)", () => {
    expect(kinds('"API_KEY": "abcdefghijklmnop1234"')).toContain("config-colon");
    expect(kinds('"PASSWORD": "Tr0ub4dor&3xyz"')).toContain("config-colon");
    expect(kinds('"Password": "Tr0ub4dor&3xyz"')).toContain("config-colon");
  });

  it("neúvodzovkovaná hodnota s VEĽKÝMI kľúčmi sa chytí", () => {
    expect(kinds("PASSWORD: Tr0ub4dor&3xyz")).toContain("config-colon");
    expect(kinds("API_KEY: sk1234abcdef5678gh")).toContain("config-colon");
    expect(kinds("TOKEN: abcDEF123456ghijkl")).toContain("config-colon");
  });

  it("Title-case popisky s dvojbodkou zostávajú bezpečné", () => {
    expect(isSafe("Key: Q3-2026-planning-doc")).toBe(true);
    expect(isSafe("Key: Account-Manager-Q4")).toBe(true);
    expect(isSafe("Secret: ProjectApollo-Phase2-Launch")).toBe(true);
    expect(isSafe("PASS: test-results-2026-12")).toBe(true);
    expect(isSafe("Pass: 2026-12-08T10:00:00Z")).toBe(true);
    expect(isSafe("Pass: 12345-67890-ABCDE")).toBe(true);
  });

  it("slovenská diakritika a prózové texty zostávajú bezpečné", () => {
    expect(isSafe("password: nezabudnuteľné")).toBe(true);
    expect(isSafe("Token: nezabudnuteľné")).toBe(true);
    expect(isSafe("premenná GMAIL_OAUTH_REFRESH_TOKEN treba doplniť")).toBe(true);
    expect(isSafe("Ahoj Peter, faktúru pošlem zajtra.")).toBe(true);
  });

  it("výnimka pre cesty sa vzťahuje len na PWD; / na začiatku pri iných kľúčoch je tajomstvo", () => {
    expect(kinds("SECRET_KEY=/Abc+def/ghijklmnopqrstuvwxyz")).toContain("env-assignment");
    expect(kinds("password=/abcdefghijklmnop")).toContain("env-assignment");
    expect(isSafe("PWD=/home/user/Developer/voice-assistant")).toBe(true);
    expect(isSafe("PWD=~/Developer/foo-bar-baz-qux")).toBe(true);
    expect(isSafe("pwd: /home/user/Developer/voice-assistant")).toBe(true);
    expect(isSafe('PWD="/home/user/My Projects/app"')).toBe(true);
  });

  it("Google client secret GOCSPX- sa chytí bez ohľadu na kľúč", () => {
    expect(kinds("Google client secret GOCSPX-abcdefghijklmnop")).toContain("google-client-secret");
  });
});

// ── minory odložené na po prvom behu ─────────────────────────────────────────
// Tieto testy pripínajú veci, na ktoré sa recenzia spoliehala bez testu: hranicu dĺžky hodnoty,
// druh KAŽDÉHO vzoru jednotlivo, to, že na výstupe nie je hodnota žiadneho tajomstva, a vetvu
// pre nereťazcový vstup. Plus dva tvary, ktoré filter prepúšťal: PEM inak než piatimi veľkými
// pomlčkami a Slack webhook URL.
describe("hranica dĺžky hodnoty (12 vs 13 znakov)", () => {
  const kinds = (s: string) => findSecrets(s).map((h) => h.kind);

  it("priradenie v .env: 12 znakov je ešte próza, 13 už tajomstvo", () => {
    expect(isSafe("API_TOKEN=abcdefghijkl")).toBe(true);
    expect(kinds("API_TOKEN=abcdefghijklm")).toEqual(["env-assignment"]);
  });

  it("hodnota v úvodzovkách má tú istú hranicu", () => {
    expect(isSafe('TOKEN="abcdefghijkl"')).toBe(true);
    expect(kinds('TOKEN="abcdefghijklm"')).toEqual(["env-assignment"]);
  });

  it("dvojbodkový tvar má tú istú hranicu", () => {
    expect(isSafe("password: Tr0ub4dor&3x")).toBe(true);
    expect(kinds("password: Tr0ub4dor&3xy")).toEqual(["config-colon"]);
  });

  it("PWD s cestou: hranica platí aj tam, kde je výnimka na cestu", () => {
    expect(isSafe("PWD=abcdefghijkl")).toBe(true);
    expect(kinds("PWD=abcdefghijklm")).toEqual(["env-assignment"]);
  });
});

describe("druh nálezu pre každý vzor jednotlivo", () => {
  // Jeden tvar na každý `kind`, ktorý findSecrets vie vrátiť. Keby sa niektorý vzor pokazil,
  // doteraz by to zachytil iba test, ktorý ten druh menuje — a tri druhy nemenoval žiadny.
  const cases: [string, string, string][] = [
    ["pem", "-----BEGIN PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----"],
    ["google-refresh", "1//0abcdefghijklmnop", "1//0abcdefghijklmnop"],
    ["google-client-secret", "GOCSPX-abcdefghijklmnop", "GOCSPX-abcdefghijklmnop"],
    ["anthropic", "sk-ant-api03-abcdefgh", "sk-ant-api03-abcdefgh"],
    ["openai", "sk-proj-abcdefghijklmnopqrstuv", "sk-proj-abcdefghijklmnopqrstuv"],
    ["github", "ghp_0123456789abcdefghij", "ghp_0123456789abcdefghij"],
    ["github-pat", "github_pat_11ABCDEFGH0123456789_abcdefghijklmnop", "github_pat_11ABCDEFGH0123456789_abcdefghijklmnop"],
    ["aws", "AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOP"],
    ["slack", "xoxb-1234567890-abcdefghij", "xoxb-1234567890-abcdefghij"],
    ["slack-webhook", FAKE_SLACK_HOOK, "T024BE7LD"],
    ["stripe", "sk_live_abcdefghijklmnop", "sk_live_abcdefghijklmnop"],
    ["google-api", "AIzaSyA1234567890abcdefghijklmnopqrstu", "AIzaSyA1234567890abcdefghijklmnopqrstu"],
    ["google-access", "ya29.a0AfH6SMBabcdefghijklmnop", "ya29.a0AfH6SMBabcdefghijklmnop"],
    ["bearer", "Authorization: Bearer abcdefghijklmnopqrst", "abcdefghijklmnopqrst"],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghij", "eyJzdWIiOiIxMjM0In0"],
    ["url-credentials", "postgresql://postgres:s3cretPass@db.example.com:5432/db", "s3cretPass"],
    ["env-assignment", "SECRET=abcdefghijklm", "abcdefghijklm"],
    ["config-colon", "password: Tr0ub4dor&3xyz", "Tr0ub4dor&3xyz"],
  ];

  for (const [kind, text, secret] of cases) {
    it(`${kind}: vráti presne tento druh a hodnotu nevypíše`, () => {
      const hits = findSecrets(`ahoj ${text} koniec`);
      expect(hits.map((h) => h.kind)).toContain(kind);
      expect(hits[0].at).toBeGreaterThan(0);
      // Pravidlo modulu: na výstupe je druh a pozícia, nikdy hodnota. Doteraz to bolo overené
      // iba na jednom druhu (github), takže ostatné sa mohli pokaziť nepovšimnuto.
      expect(JSON.stringify(hits)).not.toContain(secret);
    });
  }

  it("každý druh, ktorý modul vie vrátiť, je v tabuľke", () => {
    const covered = new Set(cases.map(([k]) => k));
    covered.add("non-string"); // vetva bez textu, testovaná nižšie
    const all = new Set(cases.flatMap(([, text]) => findSecrets(text).map((h) => h.kind)));
    for (const k of all) expect(covered).toContain(k);
  });
});

describe("nereťazcový vstup", () => {
  // Zdroj posiela text, ale kontrakt to nevynucuje; keby sem prišlo undefined (chýbajúce telo),
  // „bezpečné" by znamenalo poslať neznámy obsah na Drive. Vetva nemala test vôbec.
  it("undefined, null, číslo, objekt aj pole sú nebezpečné s druhom non-string", () => {
    for (const bad of [undefined, null, 42, {}, [], Buffer.from("x")]) {
      expect(findSecrets(bad as never)).toEqual([{ kind: "non-string", at: 0 }]);
      expect(isSafe(bad as never)).toBe(false);
    }
  });

  it("objekt s toString, ktorý vyzerá ako text, sa neprevádza", () => {
    const sneaky = { toString: () => "čistý text" };
    expect(isSafe(sneaky as never)).toBe(false);
  });
});

describe("PEM: iné než päť veľkých pomlčiek", () => {
  it("malé písmená a formát ssh.com (4 pomlčky a medzery) sa chytia", () => {
    for (const s of [
      "-----begin rsa private key-----",
      "-----BEGIN rsa PRIVATE key-----",
      "---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----",
      "--- BEGIN PRIVATE KEY ---",
    ])
      expect(findSecrets(`hlavička ${s} dáta`).map((h) => h.kind), s).toContain("pem");
  });

  it("doterajšie tvary chytá ďalej", () => {
    for (const s of [
      "-----BEGIN PRIVATE KEY-----",
      "-----BEGIN RSA PRIVATE KEY-----",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----",
      "-----BEGIN ENCRYPTED PRIVATE KEY-----",
    ])
      expect(findSecrets(s).map((h) => h.kind), s).toContain("pem");
  });

  it("próza o súkromných kľúčoch bez bloku ostáva bezpečná", () => {
    expect(isSafe("Súkromný kľúč (private key) mi neposielaj mailom.")).toBe(true);
    expect(isSafe("Pozri sekciu BEGIN PRIVATE KEY v dokumentácii — bez pomlčiek to nie je blok.")).toBe(true);
    expect(isSafe("Verejný kľúč: -----BEGIN PUBLIC KEY-----")).toBe(true);
  });
});

describe("Slack webhook URL", () => {
  it("adresa webhooku je tajomstvo (kto ju má, píše do kanála)", () => {
    const hook = FAKE_SLACK_HOOK;
    expect(isSafe(`webhook ${hook} do .env`)).toBe(false);
    expect(findSecrets(hook).map((h) => h.kind)).toContain("slack-webhook");
    expect(isSafe(`workflow https://hooks.slack.com/workflows/T024BE7LD/A01234567/123456789/abcdefghij`)).toBe(false);
  });

  it("próza o Slacku a doménach bez tajného chvosta ostáva bezpečná", () => {
    expect(isSafe("Report posielam do Slacku cez webhook, kľúč je vo Verceli.")).toBe(true);
    expect(isSafe("Dokumentácia je na https://api.slack.com/messaging/webhooks")).toBe(true);
    expect(isSafe("https://hooks.slack.com/services")).toBe(true);
  });
});
