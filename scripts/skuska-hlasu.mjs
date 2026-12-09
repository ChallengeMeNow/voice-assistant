// Skúška hlasovej cesty v cloude: text → odpoveď modelu → reč (ElevenLabs) → prehranie.
//
// Spustenie (z koreňa repa; adresu nasadenia daj do JARVIS_URL):
//   node scripts/skuska-hlasu.mjs
//
// S vlastnou vetou:
//   node scripts/skuska-hlasu.mjs "Kolko je hodin?"
//
// Tajomstvo sa berie z .env.local (ak existuje) a potom z .env. Hodnota sa NIKDY nevypisuje —
// skript povie iba dĺžku a z ktorého súboru ju vzal, aby sa dalo porovnať bez odhalenia.
//
// Pozor: .env sa NEnačítava cez process.loadEnvFile. Ten nasype do prostredia procesu všetko,
// vrátane kľúčov, ktoré na Macu v prostredí byť nesmú. Čítame iba ten jeden riadok, ktorý treba.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const URL_API = process.env.JARVIS_URL || "https://your-deployment.example.com/api/message";
const MP3 = "/tmp/jarvis-skuska.mp3";
const VETA = process.argv[2] || "Povedz presne toto a nic ine: Dobre rano. Skuska hlasu prebehla.";

/** Prečíta jeden kľúč zo súboru vo formáte .env. Nepúšťa nič do process.env. */
function kluc(cesta, nazov) {
  if (!existsSync(cesta)) return null;
  for (const riadok of readFileSync(cesta, "utf8").split("\n")) {
    const t = riadok.trim();
    if (!t || t.startsWith("#") || !t.startsWith(`${nazov}=`)) continue;
    let v = t.slice(nazov.length + 1).trim();
    // Úvodzovky okolo hodnoty sú v .env povolené a do hlavičky patriť nesmú.
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    return v;
  }
  return null;
}

let secret = null;
let zdroj = null;
for (const f of [".env.local", ".env"]) {
  const v = kluc(join(REPO, f), "WEBHOOK_SECRET");
  if (v) {
    secret = v;
    zdroj = f;
    break;
  }
}
if (!secret) {
  console.error("WEBHOOK_SECRET nie je ani v .env.local, ani v .env.");
  process.exit(1);
}
console.log(`Tajomstvo: ${zdroj}, dĺžka ${secret.length} znakov (hodnota sa nevypisuje).`);
console.log(`Posielam na ${URL_API}`);

const r = await fetch(URL_API, {
  method: "POST",
  headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
  body: JSON.stringify({ text: VETA, voice: true }),
});

if (r.status === 401) {
  console.error(
    `\nProdukcia povedala unauthorized. Tajomstvo v ${zdroj} sa teda nerovná tomu, ktoré má Vercel.\n` +
      "Stiahni si produkčné hodnoty a skús znova:\n" +
      "  npx vercel env pull --environment=production .env.local\n" +
      "Skript potom vezme .env.local prednostne a .env nechá na pokoji.",
  );
  process.exit(1);
}
if (!r.ok) {
  console.error(`\nHTTP ${r.status}: ${(await r.text()).slice(0, 400)}`);
  process.exit(1);
}

const telo = await r.json();
if (!telo.audio_b64) {
  console.error(
    `\nOdpoveď prišla, ale bez zvuku — TTS v cloude zlyhalo alebo nie je nastavené.\nOdpoveď: ${JSON.stringify(telo).slice(0, 500)}`,
  );
  process.exit(1);
}

const zvuk = Buffer.from(telo.audio_b64, "base64");
writeFileSync(MP3, zvuk);
console.log(`Zvuk uložený: ${MP3} (${zvuk.length} bajtov). Prehrávam…`);
const p = spawnSync("afplay", [MP3], { stdio: "inherit" });
if (p.error) console.log(`Prehrať sa nepodarilo (${p.error.message}); súbor je na ${MP3}.`);
