// Konštanty a pomocník zámku dávky. Vlastný modul, nie v kb-batch.ts: ten (aj kb-mcp-server.ts)
// má na konci „spusti sa, ak som vstupný súbor“ (import.meta.url === argv[1]). V esbuild bundle
// appky je vstupný súbor main.mjs, takže importom kb-batch.ts by sa pri štarte appky rozbehla
// celá dávka. Appka (mac/widget/local-state.ts) preto smie importovať iba odtiaľto.

/** Zámok starší než toto sa považuje za pozostatok po spadnutom behu (aj keď pid medzitým dostal niekto iný). */
export const LOCK_STALE_MS = 6 * 60 * 60_000;
export const LOCK_NAME = "kb-batch.lock";

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM"; // cudzí proces, ale žije
  }
};
