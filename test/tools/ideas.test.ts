import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ideaFileName, formatIdeaEntry, appendIdea } from "../../src/tools/ideas.js";

describe("ideaFileName", () => {
  it("vytvorí názov podľa dátumu v UTC", () => {
    expect(ideaFileName(new Date("2026-07-22T09:05:00Z"))).toBe("2026-07-22.md");
  });
});

describe("formatIdeaEntry", () => {
  it("naformátuje čas a text", () => {
    expect(formatIdeaEntry("  napad  ", new Date("2026-07-22T09:05:00Z"))).toBe("- 09:05 — napad\n");
  });
});

describe("appendIdea", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "idea-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("pripíše nápad do denného súboru a vráti cestu", async () => {
    const at = new Date("2026-07-22T09:05:00Z");
    const p = await appendIdea(dir, "kúpiť mlieko", at);
    expect(p).toBe(join(dir, "2026-07-22.md"));
    expect(await readFile(p, "utf8")).toBe("- 09:05 — kúpiť mlieko\n");
  });

  it("pripája ďalšie nápady do toho istého súboru", async () => {
    const at = new Date("2026-07-22T09:05:00Z");
    await appendIdea(dir, "prvý", at);
    await appendIdea(dir, "druhý", new Date("2026-07-22T10:00:00Z"));
    expect(await readFile(join(dir, "2026-07-22.md"), "utf8")).toBe("- 09:05 — prvý\n- 10:00 — druhý\n");
  });
});
