import { describe, it, expect } from "vitest";
import { buildAppendRequest } from "../../lib/tools/ideas-doc.js";

describe("buildAppendRequest", () => {
  it("vloží riadok s dátumom a textom na koniec dokumentu", () => {
    // 09:05 UTC v júli = 11:05 v Europe/Bratislava (letný čas +2)
    const reqs = buildAppendRequest("  kúpiť mlieko  ", new Date("2026-07-22T09:05:00Z"));
    expect(reqs).toEqual([
      { insertText: { endOfSegmentLocation: {}, text: "\n- 2026-07-22 11:05 — kúpiť mlieko" } },
    ]);
  });
});
