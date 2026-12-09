import { describe, it, expect, vi } from "vitest";
import { buildToolset, toolsetFromEnv, createServer } from "../../mac/mcp-server.js";
import type { PendingReply, PendingStore } from "../../lib/chat/pending.js";
import type { ChatClient } from "../../lib/chat/chat-client.js";
import { loadCloudConfig, type CloudConfig } from "../../lib/config.js";

function fakeConfig(over: Partial<CloudConfig> = {}): CloudConfig {
  return {
    ...loadCloudConfig({ WEBHOOK_SECRET: "0123456789abcdef0123", ANTHROPIC_API_KEY: "sk-test" }),
    mailAccounts: JSON.stringify([{ key: "praca", email: "a@example.com", auth: "oauth" }]),
    chatAccounts: JSON.stringify([{ key: "praca", email: "a@example.com", refreshToken: "x" }]),
    redisUrl: "https://upstash.example",
    redisToken: "dummy",
    todoistToken: "dummy",
    githubToken: "dummy",
    ...over,
  };
}

const names = (c: CloudConfig) => buildToolset(c, { confirmed: true }).map((t) => t.name);

describe("buildToolset: nástroj now nezávisí od schránok (F11)", () => {
  const bezSchranok = { mailAccounts: "", chatAccounts: "", githubToken: "" };

  it("iba Todoist (bez kalendára): `now` je v sade, takže model nehádá dátum", () => {
    expect(names(fakeConfig({ ...bezSchranok, todoistToken: "dummy" }))).toEqual(
      expect.arrayContaining(["now", "todoist_add"]),
    );
  });

  it("`now` je v sade práve raz aj s kalendárom", () => {
    expect(names(fakeConfig()).filter((n) => n === "now")).toHaveLength(1);
  });

  it("prázdna sada ostáva prázdna (`now` ju nenaplní, startupProblem sa na to spolieha)", () => {
    expect(names(fakeConfig({ ...bezSchranok, todoistToken: "" }))).toEqual([]);
  });
});

describe("buildToolset: brána potvrdenia", () => {
  const gated = ["mail_send", "chat_send", "pr_merge", "code_task", "pr_create", "repo_create", "todoist_complete", "kalendar_create", "chat_reply"];
  const pending = { set: vi.fn(), take: vi.fn() } as unknown as PendingStore;

  it("nepotvrdený povel: žiadny nevratný nástroj, čítacie ostanú", () => {
    const n = buildToolset(fakeConfig(), { confirmed: false, pending }).map((t) => t.name);
    for (const g of gated) expect(n, g).not.toContain(g);
    expect(n).toEqual(expect.arrayContaining(["mail_unread", "mail_search", "mail_draft", "todoist_add", "repo_status", "chat_read"]));
  });

  it("volanie BEZ parametra confirmed je fail-closed (žiadny nevratný nástroj)", () => {
    const n = buildToolset(fakeConfig(), { pending }).map((t) => t.name);
    for (const g of gated) expect(n, g).not.toContain(g);
    expect(buildToolset(fakeConfig()).map((t) => t.name)).not.toContain("mail_send");
  });

  it("toolsetFromEnv (zapojenie main): bez/zlá premenná = bez nevratných, presné '1' = všetky", () => {
    const has = (env: NodeJS.ProcessEnv) => toolsetFromEnv(fakeConfig(), env, { pending }).map((t) => t.name);
    for (const env of [{}, { ASISTENT_POTVRDENE: "0" }, { ASISTENT_POTVRDENE: "true" }]) {
      for (const g of gated) expect(has(env), g).not.toContain(g);
    }
    for (const g of gated) expect(has({ ASISTENT_POTVRDENE: "1" }), g).toContain(g);
  });

  it("potvrdený povel: všetkých 9 nevratných nástrojov je k dispozícii", () => {
    const n = buildToolset(fakeConfig(), { confirmed: true, pending }).map((t) => t.name);
    for (const g of gated) expect(n, g).toContain(g);
  });
});

describe("buildToolset", () => {
  it("obsahuje nástroje všetkých piatich oblastí", () => {
    expect(names(fakeConfig())).toEqual(
      expect.arrayContaining(["mail_unread", "kalendar_list", "chat_spaces", "todoist_add", "repo_status"]),
    );
  });

  it("pri prázdnej konfigurácii vráti prázdnu sadu a nespadne", () => {
    expect(names(fakeConfig({ mailAccounts: "", chatAccounts: "", todoistToken: "", githubToken: "" }))).toEqual([]);
  });

  it("bez TODOIST_API_TOKEN vynechá todoist_*, ostatné ostanú", () => {
    const n = names(fakeConfig({ todoistToken: "" }));
    expect(n.some((x) => x.startsWith("todoist_"))).toBe(false);
    expect(n).toEqual(expect.arrayContaining(["mail_unread", "kalendar_list", "chat_spaces", "repo_status"]));
  });

  it("bez MAIL_ACCOUNTS vypadne mail aj kalendár, chat/todoist/github ostanú", () => {
    const n = names(fakeConfig({ mailAccounts: "" }));
    expect(n.some((x) => x.startsWith("mail_") || x.startsWith("kalendar_"))).toBe(false);
    expect(n).toEqual(expect.arrayContaining(["chat_spaces", "todoist_add", "repo_status"]));
  });

  it("bez GITHUB_TOKEN vypadnú repo_*, pr_* a code_task", () => {
    const n = names(fakeConfig({ githubToken: "" }));
    expect(n.some((x) => /^(repo_|pr_)/.test(x) || x === "code_task")).toBe(false);
  });

  it("bez Upstash sa chat NEZAPOJÍ a dôvod sa zaloguje na stderr", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const n = names(fakeConfig({ redisUrl: "", redisToken: "" }));
    expect(n.some((x) => x.startsWith("chat_"))).toBe(false);
    expect(n).toEqual(expect.arrayContaining(["mail_unread", "todoist_add", "repo_status"]));
    expect(err.mock.calls.flat().join(" ")).toMatch(/UPSTASH/);
    err.mockRestore();
  });

  it("s Upstash (redisUrl+token) sa chat zapojí", () => {
    expect(names(fakeConfig({ redisUrl: "https://x.example", redisToken: "t" }))).toContain("chat_spaces");
  });

  it("chat_reply -> chat_send cez ten istý store naozaj odošle pripravenú odpoveď", async () => {
    let stored: PendingReply | null = null;
    const pending: PendingStore = {
      async save(v) { stored = v; },
      async load() { return stored; },
      async clear() { stored = null; },
    };
    const sent: { space: string; thread: string | undefined; text: string }[] = [];
    const client = {
      async listSpaces() { return [{ name: "spaces/AAA", displayName: "Tím" }]; },
      async createReply(space: string, thread: string | undefined, text: string) { sent.push({ space, thread, text }); },
    } as unknown as ChatClient;
    const tools = buildToolset(fakeConfig(), { pending, chatClientFor: () => client, confirmed: true });
    const run = (n: string, a: object) =>
      (tools.find((t) => t.name === n)!.run as unknown as (a: object) => Promise<string>)(a);

    await run("chat_reply", { account: "praca", space: "spaces/AAA", thread: "spaces/AAA/threads/T1", text: "ahoj" });
    expect(sent).toEqual([]); // reply iba pripraví
    expect(await run("chat_send", {})).toBe("Odoslané.");
    expect(sent).toEqual([{ space: "spaces/AAA", thread: "spaces/AAA/threads/T1", text: "ahoj" }]);
    expect(stored).toBeNull();
    expect(await run("chat_send", {})).toMatch(/Niet čo odoslať/);
  });

  it("mená nástrojov sú unikátne", () => {
    const n = names(fakeConfig());
    expect(new Set(n).size).toBe(n.length);
  });
});

describe("createServer", () => {
  it("zaregistruje všetky nástroje bez chyby (zod schéma sa prijme priamo)", () => {
    const tools = buildToolset(fakeConfig(), { confirmed: true });
    expect(() => createServer(tools)).not.toThrow();
  });
});
