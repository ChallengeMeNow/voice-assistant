import { describe, it, expect } from "vitest";
import { summarize, extractBody } from "../../../lib/mail/parse.js";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

describe("summarize", () => {
  it("vytiahne from + subject", () => {
    const msg = {
      id: "m1",
      payload: { headers: [{ name: "From", value: "Ján <jan@x.sk>" }, { name: "Subject", value: "Ahoj" }] },
    };
    expect(summarize(msg)).toEqual({ id: "m1", from: "Ján <jan@x.sk>", subject: "Ahoj" });
  });
  it("chýbajúce hlavičky -> prázdne", () => {
    expect(summarize({ id: "m2", payload: { headers: [] } })).toEqual({ id: "m2", from: "", subject: "" });
  });
});

describe("extractBody", () => {
  it("priame text/plain telo", () => {
    expect(extractBody({ mimeType: "text/plain", body: { data: b64("Telo správy") } })).toBe("Telo správy");
  });
  it("multipart -> nájde text/plain", () => {
    const payload = {
      mimeType: "multipart/alternative",
      parts: [
        { mimeType: "text/html", body: { data: b64("<p>html</p>") } },
        { mimeType: "text/plain", body: { data: b64("plain text") } },
      ],
    };
    expect(extractBody(payload)).toBe("plain text");
  });
});
