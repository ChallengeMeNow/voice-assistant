import { describe, it, expect } from "vitest";
import { buildRawEmail } from "../../../lib/mail/mime.js";

describe("buildRawEmail", () => {
  it("poskladá hlavičky a telo, vráti base64url", () => {
    const raw = buildRawEmail({ from: "a@x.sk", to: "b@y.sk", subject: "Ahoj", body: "Telo" });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    expect(decoded).toContain("From: a@x.sk");
    expect(decoded).toContain("To: b@y.sk");
    expect(decoded).toContain("Subject: ");
    expect(decoded).toMatch(/\r\n\r\nTelo$/);
  });
  it("predmet s diakritikou je RFC2047 enkódovaný", () => {
    const raw = buildRawEmail({ from: "a@x.sk", to: "b@y.sk", subject: "Ponuka č. 5", body: "x" });
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    expect(decoded).toContain("Subject: =?UTF-8?B?");
  });
});
