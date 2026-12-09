import { describe, it, expect } from "vitest";
import { parseChatAccounts } from "../../../lib/chat/accounts.js";
import { resolveAccount } from "../../../lib/mail/accounts.js";

const accounts = parseChatAccounts(
  JSON.stringify([
    { key: "alfa.two", email: "work-a2@example.com", refreshToken: "r1" },
    { key: "beta", email: "work-b@example.com", refreshToken: "r2" },
  ]),
);

describe("chat accounts", () => {
  it("parseChatAccounts vráti účty s tokenmi", () => {
    expect(accounts).toHaveLength(2);
    expect(accounts[0].refreshToken).toBe("r1");
  });
  it("resolveAccount funguje aj na ChatAccount (generický)", () => {
    const r = resolveAccount("beta", accounts);
    expect(r.ok && r.account.email).toBe("work-b@example.com");
  });
  it("medzera namiesto bodky: 'alfa two' -> alfa.two", () => {
    const r = resolveAccount("alfa two", accounts);
    expect(r.ok && r.account.key).toBe("alfa.two");
  });
});
