export type Item = { id: string; source: string; when: string; text: string };
/**
 * `skip` je iba optimalizácia: zdroj, ktorý ho ctí, nemusí drahou cestou ťahať položky,
 * o ktorých volajúci už vie. Správnosť od neho nesmie závisieť (nextBatch filtruje sám).
 */
export interface Source { name: string; list(skip?: (id: string) => boolean): AsyncIterable<Item> }
