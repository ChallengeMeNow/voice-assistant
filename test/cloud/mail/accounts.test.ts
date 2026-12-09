import { describe, it, expect } from "vitest";
import { parseAccounts, resolveAccount } from "../../../lib/mail/accounts.js";

const JSON_ENV = JSON.stringify([
  { key: "alfa.one", email: "work-a@example.com", auth: "dwd" },
  { key: "alfa.two", email: "work-a2@example.com", auth: "dwd" },
  { key: "beta", email: "work-b@example.com", auth: "dwd" },
  { key: "súkromná", email: "you@example.com", auth: "oauth" },
]);
const accounts = parseAccounts(JSON_ENV);

describe("resolveAccount", () => {
  it("presný kľúč", () => {
    const r = resolveAccount("beta", accounts);
    expect(r.ok && r.account.email).toBe("work-b@example.com");
  });
  it("fuzzy: 'alfa one' -> alfa.one", () => {
    const r = resolveAccount("alfa one", accounts);
    expect(r.ok && r.account.key).toBe("alfa.one");
  });
  it("skloňovanie: 'súkromnú' -> súkromná", () => {
    const r = resolveAccount("súkromnú", accounts);
    expect(r.ok && r.account.key).toBe("súkromná");
  });
  it("bez diakritiky: 'sukromna' -> súkromná", () => {
    const r = resolveAccount("sukromna", accounts);
    expect(r.ok && r.account.key).toBe("súkromná");
  });
  it("bez diakritiky: 'beta' stále matchne", () => {
    const r = resolveAccount("beta", accounts);
    expect(r.ok && r.account.key).toBe("beta");
  });
  it("nejednoznačné 'alfa' -> kandidáti", () => {
    const r = resolveAccount("alfa", accounts);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.candidates.sort()).toEqual(["alfa.one", "alfa.two"]);
  });
  it("neznáme -> prázdni kandidáti", () => {
    const r = resolveAccount("neexistuje", accounts);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.candidates).toEqual([]);
  });
});
