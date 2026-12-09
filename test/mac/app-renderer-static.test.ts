import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Statická kontrola zapojenia v renderer.html (CSS/JS v HTML žiadny iný test nekryje):
// zložená guľa (#orbS) musí dostávať FPS_ZLOZENA a guľa v rozbalenom paneli (#orbB) FPS_ROZBALENA.
// Prehodenie by pustilo zloženú guľu na 60 fps (~37 % jadra namiesto ~16 %).
const html = readFileSync("mac/app/renderer.html", "utf8");

describe("renderer.html — snímková frekvencia gúľ", () => {
  it("premenné cs/cb ukazujú na správne canvasy", () => {
    expect(html).toMatch(/var cs = document\.getElementById\('orbS'\)/);
    expect(html).toMatch(/cb = document\.getElementById\('orbB'\)/);
  });
  it("zložený canvas (drawS) používa FPS_ZLOZENA a lastS", () => {
    expect(html).toMatch(/cs\.offsetParent !== null && JarvisLabels\.snimokJeNaRade\(ms, lastS, JarvisLabels\.FPS_ZLOZENA\)\) \{ lastS = ms; drawS\(ms\); \}/);
  });
  it("rozbalený canvas (drawB) používa FPS_ROZBALENA a lastB", () => {
    expect(html).toMatch(/cb\.offsetParent !== null && JarvisLabels\.snimokJeNaRade\(ms, lastB, JarvisLabels\.FPS_ROZBALENA\)\) \{ lastB = ms; drawB\(ms\); \}/);
  });
  it("drawS je viazané na orbS a drawB na orbB", () => {
    expect(html).toMatch(/var drawS = mk\(document\.getElementById\('orbS'\)\)/);
    expect(html).toMatch(/var drawB = mk\(document\.getElementById\('orbB'\)\)/);
  });
});

const preload = readFileSync("mac/app/preload.cjs", "utf8");

// Ťahanie okna (úloha 2): bez týchto dvoch pravidiel sa guľa nedá chytiť a žiadny iný test to nezachytí.
describe("renderer.html — ťahanie okna", () => {
  it("#drag pokrýva okno a má -webkit-app-region: drag", () => {
    expect(html).toMatch(/<div id="drag" style="-webkit-app-region:\s*drag;[^"]*position:\s*fixed;[^"]*inset:\s*0/);
  });
  it("interaktívne prvky majú pravidlo -webkit-app-region: no-drag", () => {
    expect(html).toMatch(/button, a, input, select, textarea, \[role="button"\] \{ -webkit-app-region:\s*no-drag; \}/);
  });
});

// Rozbaľovanie podľa miesta: guľa v rozbalenom paneli musí sedieť v rohu, ktorý hlási hlavný proces,
// presne na mieste zloženej gule (okno 520×720 aj zmenšené: guľa je vždy 170×170 v rohu okna).
describe("renderer.html — rozloženie podľa kvadrantu", () => {
  it("preload posiela kvadrant rendereru cez onRozlozenie a pauzu cez onPauza", () => {
    expect(preload).toMatch(/onRozlozenie:[\s\S]*?ipcRenderer\.on\("rozlozenie"/);
    expect(preload).toMatch(/onPauza:[\s\S]*?ipcRenderer\.on\("pauza"/);
  });
  it("guľa v paneli je 170×170 (rovnaká ako zložená), absolútne umiestnená v #panel", () => {
    expect(html).toMatch(/<canvas id="orbB" width="170" height="170">/);
    expect(html).toMatch(/#panel \{[^}]*position:\s*relative/);
    expect(html).toMatch(/#orbB \{[^}]*position:\s*absolute[^}]*width:\s*170px;\s*height:\s*170px/);
  });
  it.each([
    ["tl", "left:0", "top:0"],
    ["tr", "right:0", "top:0"],
    ["bl", "left:0", "bottom:0"],
    ["br", "right:0", "bottom:0"],
  ])("kvadrant %s kotví guľu na %s a %s", (q, h, v) => {
    const m = new RegExp(`body\\.q-${q} #orbB \\{([^}]*)\\}`).exec(html);
    expect(m, `chýba pravidlo body.q-${q} #orbB`).not.toBeNull();
    const body = m![1].replace(/\s+/g, "");
    expect(body).toContain(h);
    expect(body).toContain(v);
  });
  it("hlavička sa pri dolných kvadrantoch presunie dole (order) a odstup od gule je na správnej strane", () => {
    expect(html).toMatch(/body\.q-bl \.hd, body\.q-br \.hd \{[^}]*order:\s*2/);
    expect(html).toMatch(/body\.q-tl \.hd, body\.q-bl \.hd \{[^}]*padding-left:\s*164px/);
    expect(html).toMatch(/body\.q-tr \.hd, body\.q-br \.hd \{[^}]*padding-right:\s*164px/);
  });
  it("renderer prijíma len známe kvadranty a nastaví triedu na body", () => {
    expect(html).toMatch(/window\.jarvis\.onRozlozenie\(/);
    expect(html).toMatch(/\['tl', 'tr', 'bl', 'br'\]\.indexOf\(/);
    expect(html).toMatch(/document\.body\.className = 'q-' \+/);
  });
  it("predvolený kvadrant je tl (pred prvou správou)", () => {
    expect(html).toMatch(/<body class="q-tl">/);
  });
});

describe("renderer.html — pauza z hlavného procesu", () => {
  it("animácia stojí aj keď je pauza (nielen document.hidden) a onPauza ju prepína", () => {
    expect(html).toMatch(/if \(document\.hidden \|\| paused\) \{ cancelAnimationFrame\(raf\)/);
    expect(html).toMatch(/window\.jarvis\.onPauza\(function \(p\) \{ paused = !!p; syncAnim\(\); \}\)/);
  });
});
