import { describe, expect, it } from "vitest";
import { safeErrorLabel } from "../../mac/widget/safe-error.js";
import { readTopics } from "../../mac/widget/topics.js";

// Pokazený GOOGLE_SA_KEY: JSON.parse vloží do SyntaxError úryvok vstupu — teda kus privátneho kľúča.
const KUS_KLUCA = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
function parseError(): Error {
  try {
    JSON.parse(`{"k": ${KUS_KLUCA}`);
  } catch (e) {
    return e as Error;
  }
  throw new Error("očakával sa SyntaxError");
}

describe("safeErrorLabel — do hlášky na obrazovke nejde text výnimky", () => {
  it("SyntaxError z JSON.parse: jeho text (úryvok vstupu) sa nezobrazí", () => {
    const e = parseError();
    expect(e.message).toContain("MIIEvQ"); // predpoklad testu: výnimka naozaj nesie kus vstupu
    const t = safeErrorLabel(e);
    expect(t).not.toContain("MIIEvQ");
    expect(t).toBe("SyntaxError");
  });
  it("jednoslovný kód (OAuth chyba) ostane — je užitočný a nič nevyzrádza", () => {
    expect(safeErrorLabel(new Error("unauthorized_client"))).toBe("unauthorized_client");
    expect(safeErrorLabel(new Error("invalid_grant"))).toBe("invalid_grant");
  });
  it("viacslovná hláška sa nahradí menom výnimky", () => {
    expect(safeErrorLabel(new TypeError("Cannot read private_key of undefined"))).toBe("TypeError");
  });
  it("číselný kód (HTTP stav) sa pripojí, ak ho výnimka má", () => {
    const e = Object.assign(new Error("The caller does not have permission"), { code: 403 });
    expect(safeErrorLabel(e)).toBe("Error 403");
  });
  it("nie-Error hodnota (reťazec s kľúčom) sa neprepíše do hlášky", () => {
    expect(safeErrorLabel(`-----BEGIN PRIVATE KEY-----${KUS_KLUCA}`)).toBe("neznáma chyba");
  });
  it.each([
    ["začiatok privátneho kľúča ako celá správa", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"],
    ["GitHub token ako celá správa", "ghp_1234567890abcdefghijklmnopqrstuvwx"],
  ])("jednoslovné tajomstvo ako celá správa výnimky neprejde: %s", (_n, tajomstvo) => {
    expect(safeErrorLabel(new Error(tajomstvo))).toBe("Error");
  });
  it("veľmi dlhý jednoslovný text sa nepovažuje za kód", () => {
    expect(safeErrorLabel(new Error("A".repeat(200)))).toBe("Error");
  });
});

describe("readTopics nevkladá text výnimky", () => {
  it("chyba s kusom kľúča v správe → hláška ho neobsahuje", async () => {
    const r = await readTopics({
      list: async () => { throw parseError(); },
      get: async () => null,
      put: async () => {},
    });
    expect(r.error).toBeDefined();
    expect(r.error).not.toContain("MIIEvQ");
    expect(r.error).toMatch(/^Drive zlyhal/);
  });
});
