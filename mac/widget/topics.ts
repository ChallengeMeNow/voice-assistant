// Témy znalostnej bázy pre sondu widgetu.
//
// Bez časového limitu, zámerne. Limit by prestal čakať, ale beh `list()` nezruší (googleapis
// nemá AbortSignal) — a každé 2-sekundové obnovenie stránky by začalo nový dopyt na Drive,
// takže pri visiacom Drive by sa kopili. Že jedna pomalá vec nezdrží odpoveď, zabezpečuje
// neblokujúca cache v server.ts: naraz beží najviac jeden dopyt a odpoveď naň nikdy nečaká.
import type { KbStore } from "../../lib/kb/store/drive.js";
import { PROFILE_PATH } from "../../lib/kb/profile.js";
import { safeErrorLabel } from "./safe-error.js";

export interface TopicsView {
  topics?: string[];
  /** Prečo témy chýbajú. Keď je prázdna báza, je to `topics: []` a žiadna chyba. */
  error?: string;
}

export async function readTopics(store: KbStore | null): Promise<TopicsView> {
  if (!store) return { error: "Znalostná báza nie je nastavená: chýba KB_SUBJECT v .env." };
  try {
    const names = await store.list();
    return { topics: names.filter((n) => n !== PROFILE_PATH) };
  } catch (e) {
    // Text výnimky nejde do hlášky na obrazovke (môže niesť úryvok kľúča) — plná ide do konzoly.
    console.error("JARVIS: čítanie tém z Drive zlyhalo:", e);
    return { error: `Drive zlyhal: ${safeErrorLabel(e)}.` };
  }
}
