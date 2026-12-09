import { app, BrowserWindow, globalShortcut, ipcMain, Menu, powerMonitor, screen } from "electron";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { windowOptions } from "./window.js";
import { createCursorWatcher } from "./cursor-watch.js";
import { createPlacement } from "./placement.js";
import { handleWindowMoved, wireDragCollapse } from "./drag-collapse.js";
import { createHoverDriver } from "./hover-driver.js";
import { makeHover, VSTUP_MS, VYSTUP_MS } from "./hover.js";
import { prepareEnvForApp, scrubProcessEnv } from "./env.js";
import { createMenuState, registerShortcut, runMenu, SKRATKA, takeOptions } from "./menu-model.js";
import { intervalMs } from "./labels.js";
import { createGate, createLoop } from "./loop.js";
import { createPauseControl } from "./pause.js";
import { driveStore, type KbStore } from "../../lib/kb/store/drive.js";
import { loadCloudConfig } from "../../lib/config.js";
import { defaultLocalDir } from "../local-dir.js";
import { makeSnapshots } from "../widget/snapshot.js";
import { safeErrorLabel } from "../widget/safe-error.js";
import { centerIn, clampToDisplays, readPosition, writePosition } from "./position.js";

const here = dirname(fileURLToPath(import.meta.url));

// JARVIS_CAPTURE=<cesta.png> — overovací nástroj: po ready-to-show a 1500 ms ustálenia
// (nech sa guľa rozanimuje) appka uloží capturePage() do PNG na tú cestu a skončí.
// JARVIS_CAPTURE_EXPANDED=1 — okno sa pred snímkou rozbalí a čaká 6 s na prvé podrobné merania.
// Bez týchto premenných sa nestane nič navyše. Použitie: JARVIS_CAPTURE=/tmp/x.png npm run app
async function captureAndQuit(win: BrowserWindow, path: string, settleMs = 1500): Promise<void> {
  try {
    await new Promise((r) => setTimeout(r, settleMs));
    const img = await win.webContents.capturePage();
    writeFileSync(path, img.toPNG());
    console.log(`JARVIS_CAPTURE: uložené ${path} (${img.getSize().width}x${img.getSize().height})`);
  } catch (e) {
    console.error("JARVIS_CAPTURE zlyhalo:", e);
    process.exitCode = 1;
  }
  app.quit();
}

// Meno appky MUSÍ byť nastavené skôr, než sa niekde použije app.getPath("userData") — bez mena je to
// ~/Library/Application Support/Electron. Odtiaľ appka berie .env a ukladá polohu okna.
// (Presun polohy zo starého priečinka `Electron` sa nerobí: stratí sa a guľu si používateľ položí znova.)
app.setName("hlasovy-asistent");

// ANTHROPIC_* sa z prostredia procesu maže hneď, ešte pred `ready` a pred vznikom okna — pomocné
// procesy Chromia dedia prostredie rodiča. prepareEnv ho volá znova (idempotentné).
scrubProcessEnv(process.env);

// JARVIS_USERDATA=<priečinok> — overovací nástroj: userData (a teda uložená poloha) ide inam,
// aby sa pri skúške neprepisovala používateľova skutočná poloha. Musí byť pred `ready`.
if (process.env.JARVIS_USERDATA) app.setPath("userData", process.env.JARVIS_USERDATA);

// JARVIS_SELFTEST_EXPAND=1 — overovací nástroj: prejde tou istou cestou ako renderer
// (onHover → časovač → due → expander), vypíše skutočné getBounds() a či sa poloha uložila.
async function selfTestExpand(
  win: BrowserWindow,
  onHover: (inside: boolean) => void,
  expander: { isExpanded(): boolean; wantsDetail(): boolean },
): Promise<void> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const file = () => {
    try {
      return readFileSync(join(app.getPath("userData"), "window-position.json"), "utf8");
    } catch {
      return "(žiadny súbor)";
    }
  };
  const log = (t: string) =>
    console.log(`JARVIS_SELFTEST ${t}: bounds=${JSON.stringify(win.getBounds())} expanded=${expander.isExpanded()} detail=${expander.wantsDetail()} súbor=${file()}`);
  const t0 = performance.now();
  for (let i = 0; i < 1000; i++) screen.getCursorScreenPoint();
  console.log(`JARVIS_SELFTEST getCursorScreenPoint: ${((performance.now() - t0) / 1000 * 1000).toFixed(1)} µs/volanie`);
  await sleep(300);
  log("štart");
  onHover(true);
  await sleep(100);
  log("100 ms po vstupe (nemá byť rozbalené)");
  await sleep(250);
  log("350 ms po vstupe");
  await sleep(900); // dlhšie než delay saveru (500)
  log("po 1,25 s rozbalené + po saveri");
  onHover(false);
  await sleep(300);
  log("300 ms po výstupe (nemá sa zmrštiť)");
  await sleep(400);
  log("700 ms po výstupe");
  await sleep(900);
  log("po 1,6 s po výstupe + po saveri");
  app.quit();
}

// Zdroje údajov. Moduly sondy sa volajú priamo v tomto procese, renderer dostáva výsledok cez IPC.
// .env sa hľadá na týchto cestách v tomto poradí: JARVIS_ENV (ak je nastavené), <userData>/.env,
// vo vývoji (nezabalená appka) <repo>/.env (dist-app/ leží v koreni repozitára). Zabalená appka
// repozitár nemá. Chýbajúci .env appku nezhodí: dôvod (aj s hľadanými cestami) ide ako topicsError.
function buildSnapshots() {
  // Celá logika (cesty vrátane JARVIS_ENV, scrub ANTHROPIC_*, čítanie .env do lokálneho objektu,
  // nič do process.env) je v prepareEnvForApp.
  const prepared = prepareEnvForApp({
    processEnv: process.env,
    userData: app.getPath("userData"),
    packaged: app.isPackaged,
    appDir: here,
  });
  if (prepared.error) console.warn("JARVIS:", prepared.error);
  let storeError: string | undefined = prepared.error;
  const env = prepared.env;
  const subject = (env.KB_SUBJECT || "").trim();
  let store: KbStore | null = null;
  if (subject) {
    try {
      // ANTHROPIC_API_KEY v `env` nie je (buildEnv ho vyhodil); loader ho vyžaduje, tak dostane zástupnú hodnotu.
      const cfg = loadCloudConfig({ ...env, ANTHROPIC_API_KEY: "nepouziva-sa-na-macu" });
      store = driveStore(subject, {
        saKey: cfg.googleSaKey,
        oauthClientId: cfg.oauthClientId,
        oauthClientSecret: cfg.oauthClientSecret,
        oauthRefreshToken: cfg.oauthRefreshToken,
      });
    } catch (e) {
      console.error("JARVIS: nastavenie Drive je neplatné:", e);
      storeError = `Nastavenie Drive je neplatné (${safeErrorLabel(e)}) — skontroluj Google prístup v .env.`;
    }
  } else if (!storeError) {
    storeError = "Chýba KB_SUBJECT v .env — témy sa nedajú načítať.";
  }
  return makeSnapshots({
    localDir: env.KB_LOCAL_DIR || defaultLocalDir(),
    store,
    reposRoot: env.WIDGET_REPOS_ROOT || join(homedir(), "Developer"),
    now: () => Date.now(),
    ...(Number(env.WIDGET_REPOS_CACHE_MS) > 0 ? { reposCacheMs: Number(env.WIDGET_REPOS_CACHE_MS) } : {}),
    ...(storeError ? { storeError } : {}),
  });
}

function startPosition(size: { width: number; height: number }): { x: number; y: number } {
  const areas = screen.getAllDisplays().map((d) => d.workArea);
  const wa = screen.getPrimaryDisplay().workArea;
  const saved = readPosition(app.getPath("userData"));
  const fallback = centerIn(wa, size);
  const pos = clampToDisplays(saved ?? fallback, size, areas);
  console.log(`JARVIS_POS: uložená=${JSON.stringify(saved)} štart=${JSON.stringify(pos)}`);
  return pos;
}

let hlavneOkno: BrowserWindow | null = null;

function createWindow(): BrowserWindow {
  const opts = windowOptions(join(here, "preload.cjs"));
  const win = new BrowserWindow({
    ...opts,
    ...startPosition({ width: opts.width ?? 170, height: opts.height ?? 170 }),
  });
  // Expander + ukladač polohy sú zapojené v placement.ts (testované bez electronu): príznak
  // „rozbalený" vlastní expander; poloha sa zapisuje v zloženom stave, vrátane zápisu po zmrštení.
  const placement = createPlacement({
    win,
    workAreaFor: (b) => screen.getDisplayMatching(b).workArea,
    isAlive: () => !win.isDestroyed(),
    write: (p) => writePosition(app.getPath("userData"), p),
    delay: 500,
    // Guľa zostane na obrazovke tam, kde je, a panel vyrastie vedľa nej: renderer dostane kvadrant
    // (v ktorom rohu okna guľa sedí) ešte pred zmenou veľkosti okna.
    onExpand: (quadrant) => {
      if (!win.isDestroyed()) win.webContents.send("rozlozenie", quadrant);
    },
  });
  const { expander, saver } = placement;
  // `close` (nie `closed`): okno ešte žije, takže sa dá zistiť poloha a zapísať ju pred koncom.
  win.on("close", placement.onClose);

  // Rozbalenie myšou: plánovanie kontrol je v hover-driver.ts.
  const driver = createHoverDriver({
    hover: makeHover({ vstup: VSTUP_MS, vystup: VYSTUP_MS }),
    now: () => performance.now(), // monotónne, nie Date.now
    onError: (e) => console.error("JARVIS: rozbalenie/zbalenie okna zlyhalo:", e),
    onAkcia: (a) => {
      if (win.isDestroyed()) return;
      if (a === "rozbalit") expander.expand();
      else expander.collapse();
      senderLoop.poke(); // hneď nový snapshot — rozbalený panel nečaká na 10 s tik
    },
  });
  const onHover = (inside: boolean) => {
    if (win.isDestroyed()) return;
    expander.pointer(inside);
    driver.onHover(inside);
    senderLoop.poke(); // odchod myši: podrobné merania končia hneď
  };
  // Ťahanie (drag-collapse.ts): panel sa zbalí na guľu, hover sa pozastaví (dôvod „drag", nekríži sa s menu ani s
  // pauzou pri zamknutí). `will-move` je hlavný spúšťač; záloha je `moved` s posunom, ktorý nespôsobili
  // sme my (placement.onMoved vráti true). Koniec ťahania = 250 ms bez `moved` (macOS nemá udalosť
  // „pustil som myš"). Po konci sa zapíše poloha a hover sa začne odznova — ak je kurzor stále nad
  // guľou, panel sa rozbalí 200 ms po konci ťahania.
  const drag = wireDragCollapse({
    driver,
    placement,
    isAlive: () => !win.isDestroyed(),
    afterCollapse: () => senderLoop.poke(),
    onError: (e) => console.error("JARVIS: zbalenie okna pri ťahaní zlyhalo:", e),
  });
  win.on("will-move", () => drag.start());
  win.on("moved", () => handleWindowMoved(placement, drag));
  // Zdroj hoveru je poloha kurzora (DOM udalosti nejdú — drag oblasť ich pohlcuje).
  // 100 ms: pri 200 ms vstupnom oneskorení pridá najviac 100 ms latencie a prebehnutie
  // kratšie než ~100 ms by sa aj tak nemalo prejaviť; volanie je jedno synchrónne čítanie
  // polohy (cena sa meria v selftest-e), 10 Hz.
  const CURSOR_POLL_MS = 100;
  const watcher = createCursorWatcher({
    cursor: () => screen.getCursorScreenPoint(),
    bounds: () => win.getBounds(),
    onChange: onHover,
  });
  // Selftest si hover simuluje sám — skutočný kurzor by sa doň miešal.
  const cursorLoop = createLoop({
    fn: () => {
      if (!win.isDestroyed()) watcher.poll();
    },
    delay: () => CURSOR_POLL_MS,
    onError: (e) => console.error("JARVIS: čítanie kurzora zlyhalo:", e),
  });

  // Snapshoty do rendereru. Podrobné (sken repozitárov, Drive) len keď je panel rozbalený A myš
  // v ňom (expander.wantsDetail) — pri odchode myši sa nové meranie nezačne. Už rozbehnutý sken
  // sa zastaviť nedá (čaká sa na `git`); dobehne, uloží sa do cache a nikto ďalší sa nespustí.
  const snaps = buildSnapshots();
  // Jediný držiteľ stavu menu (menu-model.ts): snapshot číta menu.hovori, kliky idú cez menu.apply.
  // Prepínač „hovorí" žije len v menu (interaktívny prvok v paneli sa myšou nedal trafiť).
  const menu = createMenuState({
    onNavrchu: (b) => {
      if (!win.isDestroyed()) win.setAlwaysOnTop(b);
    },
    onChange: () => {
      senderLoop.poke();
      refreshDockMenu();
    },
    onQuit: () => app.quit(),
  });
  const buildMenu = () =>
    Menu.buildFromTemplate(
      menu.model().map((p) => ({
        label: p.label,
        ...(p.checked === undefined ? {} : { type: "checkbox" as const, checked: p.checked }),
        click: () => menu.apply(p.id),
      })),
    );
  // Záloha: rovnaké menu aj v Docku. Pravý klik na plochu s -webkit-app-region: drag nemusí
  // dojsť do stránky ani do hlavného procesu (neoverené), Dock menu funguje vždy.
  const refreshDockMenu = () => app.dock?.setMenu(buildMenu());
  // Kým je menu otvorené, kurzor je nad ním (mimo okna) — hover sa pozastaví, inak by sa okno
  // po 500 ms zbalilo pod menu. Po zatvorení sa porovná so skutočnou polohou kurzora.
  const popupMenu = () =>
    runMenu({
      isAlive: () => !win.isDestroyed(),
      pause: () => {
        driver.pause(); // aj čakajúce rozbalenie/zbalenie, nielen čítanie kurzora
        watcher.pause();
      },
      resume: () => {
        driver.resume();
        watcher.resume(); // porovná so skutočnou polohou kurzora
      },
      popup: (onClose) => buildMenu().popup({ window: win, callback: onClose }),
      onError: (e) => console.error("JARVIS: kontextové menu sa nepodarilo otvoriť:", e),
    });
  ipcMain.on("menu", popupMenu);
  win.webContents.on("context-menu", popupMenu);
  refreshDockMenu();
  const senderLoop = createLoop({
    fn: () => {
      if (win.isDestroyed()) return;
      win.webContents.send("stav", snaps.take(takeOptions(menu, expander)));
    },
    delay: () => intervalMs(expander.wantsDetail()),
    onError: (e) => console.error("JARVIS: snapshot zlyhal:", e),
  });

  // Pauza: zamknutá obrazovka a uspatý Mac zastavia snapshoty AJ čítanie kurzora (10 Hz).
  // Beží sa len keď neplatí ani jeden dôvod — prebudenie na zamknutú obrazovku nič nerozbehne.
  // Okrem slučiek pauza zastaví animáciu v rendereri (IPC „pauza") a pozastaví hover driver,
  // inak by sa za zamknutou obrazovkou dalo rozbaliť okno a guľa by bežala na 60 fps.
  const pauseControl = createPauseControl({
    driver,
    loops: [cursorLoop, senderLoop],
    notifyRenderer: (paused) => {
      if (!win.isDestroyed()) win.webContents.send("pauza", paused);
    },
  });
  const gate = createGate({ stop: pauseControl.stop, start: pauseControl.start });
  powerMonitor.on("lock-screen", () => gate.set("lock", true));
  powerMonitor.on("suspend", () => gate.set("suspend", true));
  powerMonitor.on("unlock-screen", () => gate.set("lock", false));
  powerMonitor.on("resume", () => gate.set("suspend", false));

  win.on("closed", () => {
    saver.cancel();
    drag.cancel();
    senderLoop.stop();
    cursorLoop.stop();
    ipcMain.off("menu", popupMenu);
    driver.cancel();
  });
  win.webContents.once("did-finish-load", () => {
    // Overovacie nástroje si hover riadia samy — skutočný kurzor by sa do nich miešal.
    if (!process.env.JARVIS_SELFTEST_EXPAND && !process.env.JARVIS_CAPTURE_EXPANDED) cursorLoop.start();
    senderLoop.start(); // prvý snapshot hneď po načítaní, potom po intervalMs
  });
  if (process.env.JARVIS_SELFTEST_EXPAND) win.once("ready-to-show", () => void selfTestExpand(win, onHover, expander));
  win.once("ready-to-show", () => {
    win.show();
    if (process.env.JARVIS_CAPTURE) console.log(`JARVIS_BOUNDS: ${JSON.stringify(win.getBounds())}`);
    const capturePath = process.env.JARVIS_CAPTURE;
    if (capturePath) {
      if (process.env.JARVIS_CAPTURE_EXPANDED) {
        expander.expand();
        senderLoop.poke();
        void captureAndQuit(win, capturePath, 6000);
      } else void captureAndQuit(win, capturePath);
    }
  });
  void win.loadFile(join(here, "renderer.html"));
  hlavneOkno = win;
  win.on("closed", () => {
    if (hlavneOkno === win) hlavneOkno = null;
  });
  return win;
}

// POZOR: tu NESMIE byť top-level `await app.whenReady()`. Zmerané na Electrone 45.6.1:
// Electron odloží udalosť „ready", kým sa nedovyhodnotí hlavný ESM modul, takže top-level
// await na whenReady() zablokuje štart naveky (okno sa nikdy nezobrazí, žiadna chyba).
// Preto .then(); všetko, čo treba, sa importuje staticky hore, pred touto riadkou.
app.whenReady().then(() => {
  createWindow();
  // Globálna skratka vynesie okno dopredu; showInactive() nechá fokus tam, kde bol (používateľ môže
  // práve písať inde). Zabratá skratka appku nezhodí.
  registerShortcut(
    (acc, cb) => globalShortcut.register(acc, cb),
    SKRATKA,
    () => {
      const w = hlavneOkno;
      if (!w || w.isDestroyed()) return;
      if (w.isMinimized()) w.restore();
      w.showInactive();
      w.moveTop();
    },
    (m) => console.warn(m),
  );
  app.on("will-quit", () => globalShortcut.unregisterAll());
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on("window-all-closed", () => app.quit());
