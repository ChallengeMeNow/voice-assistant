# JARVIS ako macOS appka (guľa na ploche)

Priehľadné okno 170×170 s bodkovou guľou. Keď na ňu nabehneš myšou, rozbalí sa na 520×720 a ukáže
témy zo znalostnej bázy (Google Drive), stav dávky a repozitáre, na ktorých sa dnes pracovalo.
Skratka `Alt+Command+J` vynesie okno dopredu. Pravý klik na guľu (alebo pravý klik na ikonu v Docku)
otvorí menu: *Držať navrchu*, *Stav hovorí (ručne)* a *Ukončiť JARVIS*. „Stav hovorí" je ručný prepínač:
guľa sa tvári, že JARVIS hovorí (iný pohyb gule), kým ho nevypneš — appka sama zvuk nesníma, takže
o hovorení nevie.

Rozbalený panel vyrastie **vedľa gule tým smerom, kde je na obrazovke miesto** (nízko pri dolnom okraji
nahor, pri pravom okraji doľava, v rohu šikmo); guľa pritom stojí presne na mieste. Keď je miesta menej
než 720 bodov na výšku, panel je nižší (najmenej 480), nie posunutý. Až na veľmi malej ploche sa panel
zmestí na obrazovku a guľa sa musí pohnúť.

Pri zamknutej obrazovke a uspatí sa animácia aj sledovanie myši zastavia.

Iba macOS, iba Apple Silicon (arm64). Appka **nie je podpísaná** (detaily nižšie).

## 1. Zostavenie appky (jedenkrát, a potom po každej zmene kódu)

Potrebuješ internet: nástroj na balenie si pri prvom zostavení stiahne Electron (program, na ktorom appka beží).

Krok 1 — **po čerstvom klone** (nie je to potrebné, ak si už appku v tomto priečinku spúšťal). Terminál,
kdekoľvek:

```
cd voice-assistant && npm install && node node_modules/electron/install.js
```

Druhý príkaz stiahne program Electron, ktorý `npm install` sám nestiahne (balík `electron` nemá
inštalačný skript; stiahne sa až pri prvom použití). Bez tohto kroku programu Electron v projekte chýba.
Ak ho už máš, príkaz nič neurobí.

Krok 2 — zostav `.app`. Terminál:

```
cd voice-assistant && npm run app:dist
```

Výsledok je tu (otvoríš ho vo Finderi):

```
voice-assistant/dist/mac-arm64/JARVIS.app
```

Priečinok `dist/` sa do gitu nedostane.

Krok 3 — spusti dvojklikom na `JARVIS.app` vo Finderi. Môžeš ju skopírovať do `/Applications`,
na tom istom Macu funguje aj odtiaľ (nepotrebuje priečinok s projektom).

Ak appka už beží a zostavil si novú verziu: najprv ju ukonči (pravý klik na guľu → Ukončiť), inak sa otvorí
stará.

## 2. Kam dať `.env` (najdôležitejšie)

Zabalená appka **nevidí priečinok s projektom**, a teda ani `.env` v ňom. Číta jediný súbor:

```
~/Library/Application Support/hlasovy-asistent/.env
```

(celá cesta: `$HOME/Library/Application Support/hlasovy-asistent/.env`). Priečinok
`Library` je vo Finderi skrytý: Finder → menu Choď → Choď do priečinka… → vlož
`~/Library/Application Support/hlasovy-asistent`.

Nekopíruj tam celý `.env` z projektu. Väčšina kľúčov v ňom (Upstash, Todoist, GitHub, mail,
`ANTHROPIC_API_KEY`…) je pre iné časti projektu a appka ich nepotrebuje, takže nemajú dôvod ležať aj tu.
Skopíruj len riadky, ktoré appka číta (tabuľka nižšie). Terminál, jeden príkaz:

```
cd voice-assistant && mkdir -p "$HOME/Library/Application Support/hlasovy-asistent" && grep -E '^(KB_SUBJECT|WEBHOOK_SECRET|GOOGLE_SA_KEY|GMAIL_OAUTH_CLIENT_ID|GMAIL_OAUTH_CLIENT_SECRET|GMAIL_OAUTH_REFRESH_TOKEN)=' .env > "$HOME/Library/Application Support/hlasovy-asistent/.env" && chmod 600 "$HOME/Library/Application Support/hlasovy-asistent/.env"
```

(`mkdir -p` vytvorí priečinok, ak ešte neexistuje; `chmod 600` znamená, že súbor môže čítať iba tvoj účet.)
Otvor potom nový súbor v textovom editore a skontroluj, že obsahuje `KB_SUBJECT`, `WEBHOOK_SECRET` a prístup
na Drive. Príkaz prenáša len riadky, ktoré začínajú názvom premennej; ak by sa hodnota `GOOGLE_SA_KEY` v
tvojom `.env` zalamovala na viac riadkov, prenesie sa len jej prvý riadok a treba ju dopísať ručne.
Po zmene `.env` appku ukonči a spusti znova.

**Čo z `.env` appka číta:**

| Premenná | Na čo | Povinné |
|---|---|---|
| `KB_SUBJECT` | e-mail účtu, ktorému patrí znalostná báza na Drive | áno |
| `WEBHOOK_SECRET` | nepoužíva sa na nič, ale spoločný načítač nastavení bez nej (min. 16 znakov) skončí chybou | áno |
| `GOOGLE_SA_KEY` | prístup na Drive (servisný účet) | áno (alebo trojica `GMAIL_OAUTH_*`) |
| `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, `GMAIL_OAUTH_REFRESH_TOKEN` | alternatívny prístup na Drive | podľa nastavenia |
| `KB_LOCAL_DIR` | kde je lokálny stav dávky (predvolene `~/Library/Application Support/hlasovy-asistent/kb`) | nie |
| `WIDGET_REPOS_ROOT` | kde hľadať repozitáre (predvolene `~/Developer`) | nie |
| `WIDGET_REPOS_CACHE_MS` | ako dlho si pamätať sken repozitárov | nie |

**Čo appka nečíta a nikdy nečíta:** `ANTHROPIC_API_KEY` a čokoľvek, čo sa začína `ANTHROPIC_`. Appka ich
z prostredia zámerne maže hneď pri štarte (aby si na Macu neplatil za tokeny namiesto predplatného).
Ostatné premenné v `.env` (Upstash, Todoist, GitHub, mail…) ignoruje.

**Ak `.env` chýba alebo je zlý**, appka nespadne: guľa sa zobrazí a panel „Čo o tebe viem" napíše dôvod
vrátane hľadanej cesty (napr. „Chýba súbor .env (hľadané: …)"). Repozitáre sa ukážu aj tak.

Pre vývoj (`npm run app`, nie zabalená appka) sa `.env` hľadá aj v koreni projektu; zabalená appka tam
nehľadá nikdy. Voliteľná výnimka pre oba prípady: premenná `JARVIS_ENV=/cesta/k/súboru` (ak ukazuje na
neexistujúci súbor, appka to povie a žiadny iný `.env` nepoužije).

Prečo priečinok `hlasovy-asistent` a nie `JARVIS`: meno priečinka v `Application Support` appka
nastavuje v kóde (`hlasovy-asistent`). Meno „JARVIS", ktoré vidíš na `.app` a v Docku, na to nemá vplyv.
Zmerané: zabalená aj nezabalená appka používajú ten istý priečinok.

## 3. Prvé spustenie a varovanie macOS

Appka nie je podpísaná ani notarizovaná Apple. Je to vedomé rozhodnutie: nemá sa kupovať účet Apple
Developer Program. Podpis a notarizácia sú jeho súčasť; aktuálnu cenu si pozri u Apple:
https://developer.apple.com/programs/. S ním by varovanie zmizlo a dalo by sa pridať spúšťanie pri
prihlásení (pozri ďalej).

Appka má iba „ad-hoc" podpis, ktorý si program vyrobí sám a nepotrebuje žiadny účet. Netvári sa ako podpis
od overeného vývojára; zabezpečí len to, aby balík nebol vnútorne poškodený. Vďaka nemu macOS na inom Macu
hlási „od neovereného vývojára" (bežná situácia, dá sa odkliknúť) a nie „poškodená".

Čo čakať:

- **Appka zostavená na tomto Macu** (`npm run app:dist`) sa otvorí bez varovania — súbor nemá označenie
  „stiahnuté z internetu". Zmerané: otvorenie cez `open` nabehlo bez dialógu.
- **Appka, ktorá sa na Mac dostala stiahnutím, AirDropom, e-mailom alebo z flash disku**, vypíše pri prvom
  otvorení varovanie („nemožno overiť vývojára" alebo „je poškodená"). Obídenie:
  1. Skús dvojklik a varovanie zavri.
  2. V Nastaveniach systému, v sekcii o súkromí a bezpečnosti, dole nájdeš správu, že JARVIS bol zablokovaný,
     a tlačidlo na jeho otvorenie napriek tomu. (Presné znenie som nevidel; pravý klik → Otvoriť na novších
     verziách macOS nemusí stačiť.)
  3. Ak to nepomôže, môžeš označenie „stiahnuté z internetu" zmazať. Terminál (cesta platí, ak je appka
     v `/Applications`; ak je inde, nahraď ju jej skutočnou cestou):

     ```
     xattr -cr /Applications/JARVIS.app
     ```

## 4. Štart pri prihlásení tu NIE JE (a je to zámer)

Appka sa pri zapnutí Macu sama nespustí a v kóde nie je žiadne nastavenie spúšťania pri prihlásení
(Electron ho volá `openAtLogin`). Dôvod nie je náš odhad, ale oficiálna dokumentácia Electronu (stránka
`app`): pri appke bez podpisu a notarizácie môže toto nastavenie, v jej slovách, „silently fail to take
effect", teda potichu nezabrať. Vyzeralo by zapnuté a appka by sa aj tak nespustila. Radšej nič než
nastavenie, ktoré klame. Test
(`test/mac/app-package.test.ts`) stráži, že sa `openAtLogin` do appky omylom nedostane.

Ak chceš štart pri prihlásení hneď, bez kódu: Nastavenia systému → Všeobecné → Položky prihlásenia →
`+` → vyber `JARVIS.app`. To je nastavenie macOS, nie appky, a funguje aj bez podpisu. Natrvalo v appke by to
išlo až s podpisom a notarizáciou (pozri bod 3).

## 5. Čo je v balíku a čo nie

- Do `.app` ide zostavený kód appky (`dist-app/`) a knižnice z `node_modules`, okrem
  `@anthropic-ai/claude-agent-sdk*` (appka ho nepoužíva). Výsledná `.app` má na disku 321 MB (zmerané);
  väčšinu tvorí samotný Electron.
- Balenie je len priečinok `.app` pre arm64. Nie je tu `.dmg`, ani verzia pre Intel.
- Ikona je predvolená ikona Electronu (vlastná ešte nie je).
- Poloha okna sa ukladá do `~/Library/Application Support/hlasovy-asistent/window-position.json`.
  Staršia poloha z vývoja (`…/Application Support/Electron/`) sa nepreberá; guľa sa prvýkrát objaví v strede
  obrazovky a polohu si jej nastavíš znova.

## 6. Spustenie bez balenia (vývoj)

```
cd voice-assistant && npm run app
```

Zostaví kód appky a spustí ju priamo cez Electron (nepotrebuje `.app`).
