import { describe, it, expect } from "vitest";
import { isAuthorized } from "../src/auth.js";

const secret = "0123456789abcdef0123";

describe("isAuthorized", () => {
  it("povolí správny Bearer token", () => {
    expect(isAuthorized(`Bearer ${secret}`, secret)).toBe(true);
  });
  it("odmietne chýbajúci header", () => {
    expect(isAuthorized(undefined, secret)).toBe(false);
  });
  it("odmietne zlý token", () => {
    expect(isAuthorized("Bearer nope", secret)).toBe(false);
  });
  it("odmietne bez prefixu Bearer", () => {
    expect(isAuthorized(secret, secret)).toBe(false);
  });
  it("odmietne token inej dĺžky", () => {
    expect(isAuthorized(`Bearer ${secret}x`, secret)).toBe(false);
  });
});
