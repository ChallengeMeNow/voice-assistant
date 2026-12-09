// Jediná úprava názvu témy (H1) na jeden riadok výstupu.
//
// Prečo spoločné: H1 píše model, ktorý čítal používateľovu poštu a prepisy, takže je to NEDÔVERYHODNÝ
// text — môže mať riadkovanie, riadiace znaky, U+2028 alebo byť dlhý ako celá téma. Dostáva sa na
// dve miesta: do zoznamu tém v destilačnom prompte (lib/kb/distill-prompt.ts) a do nadpisu sekcie
// kompaktného profilu (lib/kb/profile.ts). Boli to dve funkcie s rovnakým menom `oneLine` a inou
// sémantikou (jedna strihala na 120 znakov a zlučovala medzery, druhá strihala úvodné „#"), takže
// ten istý H1 vyzeral na dvoch miestach inak a oprava jednej sa na druhú neprenesie.
//
// Pozor: NIE je to slugify (z názvu témy názov súboru) — tá je v lib/kb/store/drive.ts.

/** Strop na nadpis. Profil má celkom 6000 znakov, zoznam tém ide do promptu pri každej dávke. */
export const TITLE_MAX_CHARS = 120;

/**
 * Jeden riadok bez riadiacich znakov a bez úvodnej mriežky, zlúčené medzery, skrátené na strop.
 * Prázdny výsledok je platná odpoveď (H1 chýba alebo bol samá interpunkcia) — volajúci si zvolí,
 * čo zobrazí namiesto neho.
 */
export function titleLine(s: string, maxChars: number = TITLE_MAX_CHARS): string {
  return s
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/^\s*#+\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars)
    .trim();
}
