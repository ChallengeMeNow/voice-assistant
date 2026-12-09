import { describe, expect, it } from "vitest";
import { windowOptions } from "../../mac/app/window.js";

describe("windowOptions", () => {
  const p = "/x/preload.cjs";

  it("vráti okno bez rámu, priehľadné a bez zmeny veľkosti myšou", () => {
    const o = windowOptions(p);
    // celé toEqual: pridaná vlastnosť navyše (alwaysOnTop, focusable, …) test zhodí
    expect(o).toEqual({
      width: 170,
      height: 170,
      frame: false,
      transparent: true,
      resizable: false,
      hasShadow: false,
      show: false,
      backgroundColor: "#00000000",
      webPreferences: { preload: p },
  });
  });

  it("nenastavuje sandbox, contextIsolation ani nodeIntegration", () => {
    expect(windowOptions(p).webPreferences).toEqual({ preload: p });
  });

  it("preload je CommonJS (.cjs), inak by ESM preload vyžadoval vypnutý sandbox", () => {
    expect(windowOptions(p).webPreferences?.preload).toMatch(/\.cjs$/);
  });
});
