export type MailAccount = { key: string; email: string; auth: "dwd" | "oauth" };

export function parseAccounts(json: string): MailAccount[] {
  if (!json) return [];
  return JSON.parse(json) as MailAccount[];
}

// Normalizácia: malé písmená, bez diakritiky, bez medzier a bodiek.
function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[\s.]+/g, "");
}

function stem(s: string): string {
  return s.slice(0, 5);
}

// Tolerantná zhoda: rieši slovenské skloňovanie (súkromná/súkromnú) a diakritiku.
function matches(keyNorm: string, n: string): boolean {
  if (keyNorm === n) return true;
  if (keyNorm.startsWith(n) || n.startsWith(keyNorm)) return true;
  if (n.length >= 5 && keyNorm.startsWith(stem(n))) return true;
  if (keyNorm.length >= 5 && n.startsWith(stem(keyNorm))) return true;
  return false;
}

export function resolveAccount<T extends { key: string }>(
  name: string,
  accounts: T[],
): { ok: true; account: T } | { ok: false; candidates: string[] } {
  const n = norm(name);
  const exact = accounts.filter((a) => norm(a.key) === n);
  if (exact.length === 1) return { ok: true, account: exact[0] };
  const cand = accounts.filter((a) => matches(norm(a.key), n));
  if (cand.length === 1) return { ok: true, account: cand[0] };
  return { ok: false, candidates: cand.map((a) => a.key) };
}
