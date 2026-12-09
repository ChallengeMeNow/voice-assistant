import type { Item } from "./sources/types.js";

/** Stav behu. `done` je pole kvôli JSON perzistencii (úloha 8); členstvo sa testuje cez Set. */
export type Progress = { done: string[]; updatedAt: string };

/**
 * Verzia parserov zdrojov (prepisy, pošta). Postup si pamätá iba id položiek: raz hotová položka
 * sa už nikdy nestiahne ani nerozparsuje, takže chyba v parseri je trvalá strata. Keď sa parser
 * opraví, zvýš toto číslo: beh potom starý postup nepoužije potichu, ale zastaví a povie, čo s ním.
 *
 * História:
 *   1 — pôvodné parsery.
 *   2 — 2026-12-08: zalomená hlavička citátu a Apple Mail preposlanie v pošte, hlavné telo správy
 *       namiesto prvého text/plain v strome, orezanie na neuzavretej značke v prepisoch.
 *   3 — 2026-12-08: zalomená hlavička s prázdnym riadkom pred citátom (jediný tvar v korpuse),
 *       uzatváracia značka s atribútmi (</pasted_content id="…">), samotný rok už nie je dátum.
 *   4 — 2026-12-08 (po prvých behoch): dvojbodková značka preposlania („Pôvodná správa:") reže až
 *       keď pod ňou naozaj stojí citát, samotné „--" reže iba keď je pod ním podpis, a zostatková
 *       linka (Outlook „______") sa odstrihne z konca položky. Všetky tri predtým zahadzovali
 *       používateľov vlastný text. Filter tajomstiev navyše pozná PEM inak než piatimi veľkými
 *       pomlčkami a Slack webhook URL (tie naopak zahadzujú viac, nie menej).
 */
export const PARSER_VERSION = 4;

/**
 * Natiahne zo zdroja práve toľko položiek, koľko sa zmestí do `maxChars`.
 *
 * - Preskakuje položky z `progress.done` (O(1) na položku, Set sa stavia raz: O(n + k)).
 * - Zdroj nikdy nematerializuje; ťahá lenivo a po naplnení dávky prestane.
 * - Položka väčšia než `maxChars` sa spracuje sama (inak by zablokovala celý beh),
 *   takže dávka môže `maxChars` prekročiť — to je vedomé.
 * - Jediný zbytočný ťah: ak ďalšia položka už do dávky nevojde, musela byť natiahnutá,
 *   aby sa to dalo zistiť. Nie je označená ako hotová, takže ju vráti ďalšia dávka.
 *   Keď je dávka naplnená presne (súčet >= maxChars), neťahá sa nič navyše.
 */
export async function nextBatch(items: AsyncIterable<Item>, progress: Progress, maxChars: number): Promise<Item[]> {
  // NaN a Infinity by natiahli celý korpus do pamäte (0 a záporné ostávajú povolené: jedna položka).
  if (!Number.isFinite(maxChars)) throw new Error(`maxChars musí byť konečné číslo, dostal som ${maxChars}.`);
  const done = new Set(progress.done);
  const batch: Item[] = [];
  let total = 0;
  for await (const item of items) {
    if (done.has(item.id)) continue;
    const len = item.text.length;
    if (batch.length > 0 && total + len > maxChars) break;
    batch.push(item);
    done.add(item.id); // ten istý id sa v jednej dávke neobjaví dvakrát
    total += len;
    if (total >= maxChars) break;
  }
  return batch;
}

/**
 * Čistá funkcia: vráti nový Progress, vstup nemení. Idempotentná — opakované
 * označenie tej istej položky `done` nezväčší; poradie prvého výskytu sa zachová.
 */
export function markDone(progress: Progress, items: Item[], now: string = new Date().toISOString()): Progress {
  const done = new Set(progress.done);
  for (const it of items) done.add(it.id);
  return { done: [...done], updatedAt: now };
}
