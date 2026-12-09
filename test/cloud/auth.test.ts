import { describe, it, expect } from "vitest";
import { isAuthorized } from "../../lib/auth.js";

const secret = "0123456789abcdef0123";
describe("isAuthorized", () => {
  it("povolí správny token", () => expect(isAuthorized(`Bearer ${secret}`, secret)).toBe(true));
  it("odmietne chýbajúci", () => expect(isAuthorized(undefined, secret)).toBe(false));
  it("odmietne zlý", () => expect(isAuthorized("Bearer nope", secret)).toBe(false));
  it("odmietne bez prefixu", () => expect(isAuthorized(secret, secret)).toBe(false));
  it("odmietne inú dĺžku", () => expect(isAuthorized(`Bearer ${secret}x`, secret)).toBe(false));
});
