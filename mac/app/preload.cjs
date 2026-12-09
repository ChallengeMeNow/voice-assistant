// CommonJS preload (sandbox: true). Neexponuje ipcRenderer, iba úzke metódy.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("jarvis", {
  onStav: (cb) => {
    ipcRenderer.on("stav", (_event, stav) => cb(stav));
  },
  // Kvadrant: v ktorom rohu rozbaleného okna sedí guľa ("tl" | "tr" | "bl" | "br").
  onRozlozenie: (cb) => {
    ipcRenderer.on("rozlozenie", (_event, q) => cb(q));
  },
  // true = zamknutá obrazovka / uspatý Mac: renderer zastaví animáciu.
  onPauza: (cb) => {
    ipcRenderer.on("pauza", (_event, p) => cb(p));
  },
  menu: () => ipcRenderer.send("menu"),
});
