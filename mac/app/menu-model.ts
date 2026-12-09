// Čistý modul: electron sa tu NESMIE importovať za behu (vitest Electron nespúšťa).
// Skutočné Menu zostavuje main.ts z týchto položiek.

export interface MenuStav {
  navrchu: boolean;
  hovori: boolean;
}
export interface MenuPolozka {
  id: string;
  label: string;
  checked?: boolean;
}

export const SKRATKA = "Alt+Command+J";

export function menuModel(stav: MenuStav): MenuPolozka[] {
  return [
    { id: "navrchu", label: "Držať navrchu", checked: stav.navrchu },
    { id: "hovori", label: "Stav hovorí (ručne)", checked: stav.hovori },
    { id: "ukoncit", label: "Ukončiť JARVIS" },
  ];
}

export interface MenuVysledok extends MenuStav {
  ukoncit: boolean;
}

// Čo sa stane po kliku na položku: nový stav + či skončiť. Neznáme id nič nemení.
export function menuAkcia(id: string, stav: MenuStav): MenuVysledok {
  switch (id) {
    case "navrchu":
      return { ...stav, navrchu: !stav.navrchu, ukoncit: false };
    case "hovori":
      return { ...stav, hovori: !stav.hovori, ukoncit: false };
    case "ukoncit":
      return { ...stav, ukoncit: true };
    default:
      return { ...stav, ukoncit: false };
  }
}

// Jediný držiteľ stavu menu. main.ts nemá vlastné kópie `hovori`/`navrchu` — snapshot číta
// `state.hovori`, kliky idú cez `apply`. Vedľajšie efekty sa injektujú.
export function createMenuState(o: {
  onNavrchu: (b: boolean) => void;
  onChange: () => void;
  onQuit: () => void;
}) {
  let stav: MenuStav = { navrchu: false, hovori: false };
  return {
    get navrchu() {
      return stav.navrchu;
    },
    get hovori() {
      return stav.hovori;
    },
    model: () => menuModel(stav),
    apply(id: string): void {
      const r = menuAkcia(id, stav);
      const zmenaNavrchu = r.navrchu !== stav.navrchu;
      stav = { navrchu: r.navrchu, hovori: r.hovori };
      if (zmenaNavrchu) o.onNavrchu(stav.navrchu);
      o.onChange();
      if (r.ukoncit) o.onQuit();
    },
  };
}

// Parametre pre snapshots.take(): jediné miesto, kde sa stav menu a expander skladajú dokopy.
export function takeOptions(
  menu: { hovori: boolean },
  expander: { wantsDetail(): boolean },
): { hovori: boolean; podrobne: boolean } {
  return { hovori: menu.hovori, podrobne: expander.wantsDetail() };
}

// Otvorenie menu s pozastavením hoveru. Zničené okno: nič sa neotvorí; po zatvorení menu sa
// resume volá len ak okno ešte žije (resume číta rozmery okna a na zničenom by vyhodilo).
export function runMenu(o: {
  isAlive: () => boolean;
  pause: () => void;
  resume: () => void;
  popup: (onClose: () => void) => void;
  onError: (e: unknown) => void; // povinné: zabudnutý parameter by chybu ticho zahodil
}): void {
  if (!o.isAlive()) return;
  o.pause();
  const obnov = () => {
    if (o.isAlive()) o.resume();
  };
  try {
    o.popup(obnov);
  } catch (e) {
    // Callback po zatvorení sa pri výnimke nikdy nezavolá — bez obnovenia by hover ostal mŕtvy.
    o.onError(e); // najprv nahlásiť — obnovenie môže tiež zlyhať
    try {
      obnov();
    } catch (e2) {
      o.onError(e2);
    }
  }
}

// Registrácia globálnej skratky, ktorá nikdy nezhodí appku. Zabratá skratka = register vráti
// false (Electron nehodí výnimku); výnimku tiež zachytíme. V oboch prípadoch ide správa
// po slovensky do konzoly a appka beží ďalej. Vracia, či sa registrácia podarila.
export function registerShortcut(
  register: (accelerator: string, cb: () => void) => boolean,
  accelerator: string,
  onPress: () => void,
  log: (msg: string) => void,
): boolean {
  try {
    if (register(accelerator, onPress)) return true;
    log(`JARVIS: skratku ${accelerator} sa nepodarilo zaregistrovať — používa ju iná aplikácia. JARVIS beží ďalej bez nej.`);
  } catch (e) {
    log(`JARVIS: skratku ${accelerator} sa nepodarilo zaregistrovať (${e instanceof Error ? e.message : String(e)}). JARVIS beží ďalej bez nej.`);
  }
  return false;
}
