// Čistý modul: electron sa tu importuje iba ako typ, aby ho vitest mohol načítať bez Electronu.
import type { BrowserWindowConstructorOptions } from "electron";

export function windowOptions(preloadPath: string): BrowserWindowConstructorOptions {
  return {
    width: 170,
    height: 170,
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    show: false,
    backgroundColor: "#00000000",
    // Predvoľby (sandbox, contextIsolation, nodeIntegration) zámerne nechávame tak, ako sú.
    webPreferences: { preload: preloadPath },
  };
}
