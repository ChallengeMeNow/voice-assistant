// Filter tajomstiev pre znalostnú bázu. Ak text obsahuje tajomstvo, volajúci
// zahodí CELÚ položku — nemaskuje sa. Funkcie sú čisté: nelogujú, nehádžu a
// nikdy nevracajú samotnú hodnotu nálezu, len druh a pozíciu.

export type SecretHit = { kind: string; at: number };

type Pattern = { kind: string; re: RegExp };

// Priradenie "=" (.env, shell). Kľúče KEY/PASS sú tu, lebo v tomto tvare
// hodnota (13+ znakov) býva jednoznačná.
const ENV_KEYWORD = String.raw`(?:APIKEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS)`;
// Tvar "dvojbodka" — bez PWD a bez KEY/PASS (Title-case "Key:", "Pass:",
// "Secret:" sú popisky v mailoch a poznámkach).
const COLON_KEYWORD = String.raw`(?:password|passwd|secret|token|apikey|api_key)`;
// Veľké písmená sa v dvojbodkovom tvare chytia len pri neúvodzovkovanej hodnote
// (JSON s úvodzovkami chytáme bez ohľadu na veľkosť písmen).
const COLON_KEYWORD_UPPER = String.raw`(?:PASSWORD|PASSWD|SECRET|TOKEN|APIKEY|API_KEY)`;
// PWD je pracovný adresár v terminálových logoch: cesta k priečinku (/…, ~/…,
// ./…) sa nepovažuje za tajomstvo. Výnimka platí LEN pre PWD.
const NOT_PATH = String.raw`(?![~.]?\/)`;
// Hodnota v úvodzovkách smie obsahovať medzery (passphrase, "abc def ...").
const QUOTED = String.raw`"[^"\n]{13,}"|'[^'\n]{13,}'`;
const QUOTED_NOT_PATH = String.raw`"${NOT_PATH}[^"\n]{13,}"|'${NOT_PATH}[^'\n]{13,}'`;

const PATTERNS: Pattern[] = [
  // Hlavičky PEM blokov (súkromné kľúče všetkých bežných typov). Pomlčiek nemusí byť presne päť
  // a typ kľúča nie je z pevného zoznamu: ssh.com píše „---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----"
  // (štyri pomlčky a medzery vnútri) a kľúč prelepený z terminálu alebo z editora môže prísť
  // malými písmenami. Pevný zoznam typov a presne päť VEĽKÝCH pomlčiek tieto tvary prepúšťal.
  // Falošný poplach je tu lacný: próza, ktorá má okolo „PRIVATE KEY" pomlčky, je takmer vždy
  // vypísaný kľúč. Próza bez pomlčiek („súkromný kľúč mi neposielaj") sa nechytá.
  {
    kind: "pem",
    re: /-{3,}[ \t]?BEGIN[ \t]+(?:[A-Za-z0-9]+[ \t]+){0,4}PRIVATE[ \t]+KEY(?:[ \t]+BLOCK)?[ \t]?-{3,}/gi,
  },
  // Google OAuth refresh tokeny majú tvar 1//<znaky>.
  {
    kind: "google-refresh",
    re: /(?<![0-9A-Za-z_])1\/\/[0-9A-Za-z_-]{10,}/g,
  },
  // Google OAuth client secret (GOCSPX-…) — chytí sa bez ohľadu na kľúč.
  { kind: "google-client-secret", re: /\bGOCSPX-[A-Za-z0-9_-]{16,}/g },
  // Anthropic API kľúče.
  { kind: "anthropic", re: /sk-ant-[A-Za-z0-9_-]{8,}/g },
  // OpenAI: nové tvary sk-proj-/sk-svcacct-/sk-admin- a legacy sk-<alnum>.
  {
    kind: "openai",
    re: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{8,}|[A-Za-z0-9]{20,})/g,
  },
  // GitHub tokeny (klasické a fine-grained github_pat_). Bez \b: hranica slova nevznikne po „_"
  // ani po písmene, takže GITHUB_ghp_… (typický tvar vo výpise .env, a presne taký materiál
  // prepisy obsahujú) by prešiel. Prefix je dosť výrazný na to, aby sa bez hranice zaobišiel.
  { kind: "github", re: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g },
  { kind: "github-pat", re: /github_pat_[A-Za-z0-9_]{22,}/g },
  // AWS access key ID (AKIA = dlhodobý, ASIA = dočasný). Rovnaký dôvod vpredu; vzadu stačí,
  // že kľúč ďalej nepokračuje (\b by neuznalo AKIA…_test).
  { kind: "aws", re: /(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g },
  // Slack tokeny xoxb-/xoxa-/xoxp-.
  { kind: "slack", re: /\bxox[abp]-[A-Za-z0-9-]{10,}/g },
  // Slack incoming webhook / workflow webhook: celá adresa JE tajomstvo (kto ju má, píše do
  // kanála bez ďalšieho overenia) a taká adresa sa bežne
  // objaví v prepisoch práce aj v mailoch, často celá. Chvost musí byť dosť
  // dlhý, aby sa doména či próza o webhookoch nechytala.
  { kind: "slack-webhook", re: /\bhttps:\/\/hooks\.slack\.com\/[A-Za-z0-9/_-]{20,}/g },
  // Stripe tajné a restricted kľúče.
  { kind: "stripe", re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{10,}/g },
  // Google API kľúč a OAuth access token.
  { kind: "google-api", re: /\bAIza[0-9A-Za-z_-]{30,}/g },
  { kind: "google-access", re: /\bya29\.[0-9A-Za-z_-]{20,}/g },
  // Bearer token v hlavičke (curl, logy).
  { kind: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}=*/gi },
  // JWT: tri base64url časti, začína eyJ.
  {
    kind: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  // Heslo v URL (connection string): scheme://user:heslo@host. Užívateľ môže
  // byť prázdny (redis://:heslo@host).
  { kind: "url-credentials", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@]*:[^\s@\/]{3,}@/gi },
  // "KEYWORD=hodnota" bez PWD: cesta nie je výnimka.
  {
    kind: "env-assignment",
    re: new RegExp(
      String.raw`(?<![A-Za-z])${ENV_KEYWORD}["']?\s*=\s*(?:${QUOTED}|[^\s"']{13,})`,
      "gi",
    ),
  },
  // "PWD=hodnota": cesta k priečinku sa nechytá.
  {
    kind: "env-assignment",
    re: new RegExp(
      String.raw`(?<![A-Za-z])PWD["']?\s*=\s*(?:${QUOTED_NOT_PATH}|${NOT_PATH}[^\s"']{13,})`,
      "gi",
    ),
  },
  // "keyword": "hodnota" v JSON/YAML — úvodzovky, bez ohľadu na veľkosť písmen.
  {
    kind: "config-colon",
    re: new RegExp(
      String.raw`(?<![A-Za-z])${COLON_KEYWORD}["']?\s*:\s*(?:${QUOTED})`,
      "gi",
    ),
  },
  // "pwd": "/cesta" — rovnaká výnimka pre cestu ako pri PWD=.
  {
    kind: "config-colon",
    re: new RegExp(
      String.raw`(?<![A-Za-z])PWD["']?\s*:\s*(?:${QUOTED_NOT_PATH})`,
      "gi",
    ),
  },
  // "keyword: hodnota" bez úvodzoviek. Malé písmená pre všetky kľúče, VEĽKÉ iba pre
  // COLON_KEYWORD_UPPER: KEY, PASS a Title-case („Key:", „Pass:") sú vynechané, lebo to sú
  // popisky v mailoch a poznámkach. PWD v tom zozname tiež nie je, ale nie je vynechané —
  // má vzor nižšie, s výnimkou na cestu k priečinku. Hodnota musí mať
  // aspoň jeden znak, ktorý nie je písmeno (\p{L} — diakritika je písmeno).
  // Čisto slovné heslo v tomto tvare zámerne nechytáme.
  {
    kind: "config-colon",
    re: new RegExp(
      String.raw`(?<![A-Za-z])(?:${COLON_KEYWORD}|${COLON_KEYWORD_UPPER})["']?\s*:\s*(?=[^\s"']*[^\s\p{L}"'])[^\s"']{13,}`,
      "gu",
    ),
  },
  // "pwd: hodnota" bez úvodzoviek: cesta sa nechytá.
  {
    kind: "config-colon",
    re: new RegExp(
      String.raw`(?<![A-Za-z])(?:pwd|PWD)["']?\s*:\s*${NOT_PATH}(?=[^\s"']*[^\s\p{L}"'])[^\s"']{13,}`,
      "gu",
    ),
  },
];

export function findSecrets(text: string): SecretHit[] {
  // Nie-reťazec je nejasný vstup: radšej zlyhať na bezpečnej strane.
  if (typeof text !== "string") return [{ kind: "non-string", at: 0 }];
  const hits: SecretHit[] = [];
  for (const { kind, re } of PATTERNS) {
    for (const m of text.matchAll(re)) {
      hits.push({ kind, at: m.index ?? 0 });
    }
  }
  hits.sort((a, b) => a.at - b.at);
  return hits;
}

export function isSafe(text: string): boolean {
  return findSecrets(text).length === 0;
}
