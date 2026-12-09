import { describe, expect, it } from "vitest";
import type { KbStore } from "../../lib/kb/store/drive.js";
import { PROFILE_PATH } from "../../lib/kb/profile.js";
import { readTopics } from "../../mac/widget/topics.js";

function store(list: () => Promise<string[]>): KbStore {
  return {
    list,
    get: async () => null,
    put: async () => {},
  };
}

describe("readTopics", () => {
  it("vráti názvy tém a vynechá kompaktný profil", async () => {
    const r = await readTopics(store(async () => ["dane.md", PROFILE_PATH, "firma-a.md"]));
    expect(r.topics).toEqual(["dane.md", "firma-a.md"]);
    expect(r.error).toBeUndefined();
  });

  it("keď store nie je (chýba KB_SUBJECT), vráti vysvetlenie a žiadne témy", async () => {
    const r = await readTopics(null);
    expect(r.topics).toBeUndefined();
    expect(r.error).toMatch(/KB_SUBJECT/);
  });

  it("keď Drive hodí chybu, vráti jej kód (nie celý text) a nespadne", async () => {
    const r = await readTopics(
      store(async () => {
        throw new Error("unauthorized_client");
      }),
    );
    expect(r.topics).toBeUndefined();
    expect(r.error).toContain("unauthorized_client");
  });

  it("prázdna znalostná báza nie je chyba — vráti prázdny zoznam", async () => {
    const r = await readTopics(store(async () => []));
    expect(r.topics).toEqual([]);
    expect(r.error).toBeUndefined();
  });
});
