import { describe, it, expect } from "vitest";
import { ConvStore, type Msg, type KV } from "../../lib/conv-store.js";

function fakeKV(): KV & { store: Map<string, Msg[]> } {
  const store = new Map<string, Msg[]>();
  return {
    store,
    async get(k) { return store.get(k) ?? null; },
    async set(k, v) { store.set(k, v); },
  };
}

describe("ConvStore", () => {
  it("prázdna história pre neznámy kontext", async () => {
    const s = new ConvStore(fakeKV());
    expect(await s.load("auto")).toEqual([]);
  });

  it("append uloží dvojicu a load ju vráti", async () => {
    const s = new ConvStore(fakeKV());
    await s.append("auto", { role: "user", content: "ahoj" }, { role: "assistant", content: "čau" });
    expect(await s.load("auto")).toEqual([
      { role: "user", content: "ahoj" },
      { role: "assistant", content: "čau" },
    ]);
  });

  it("oreže na maxTurns*2 správ", async () => {
    const kv = fakeKV();
    const s = new ConvStore(kv, 1);
    await s.append("auto", { role: "user", content: "u1" }, { role: "assistant", content: "a1" });
    await s.append("auto", { role: "user", content: "u2" }, { role: "assistant", content: "a2" });
    expect(await s.load("auto")).toEqual([
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
    ]);
  });

  it("kľúč je conv:<context>", async () => {
    const kv = fakeKV();
    const s = new ConvStore(kv);
    await s.append("praca", { role: "user", content: "x" }, { role: "assistant", content: "y" });
    expect(kv.store.has("conv:praca")).toBe(true);
  });
});
