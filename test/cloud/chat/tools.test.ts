import { describe, it, expect } from "vitest";
import { makeChatTools } from "../../../lib/chat/tools.js";
import type { ChatAccount } from "../../../lib/chat/accounts.js";
import type { ChatClient } from "../../../lib/chat/chat-client.js";
import type { PendingReply, PendingStore } from "../../../lib/chat/pending.js";

const accounts: ChatAccount[] = [{ key: "firma-a", email: "work-a2@example.com", refreshToken: "r" }];

function fakeClient(): ChatClient & { replies: { space: string; thread: string | undefined; text: string }[] } {
  const replies: { space: string; thread: string | undefined; text: string }[] = [];
  return {
    replies,
    async listSpaces() { return [{ name: "spaces/AAA", displayName: "Firma A CZ tím" }]; },
    async listMessages() {
      return [
        {
          name: "spaces/AAA/messages/M1",
          sender: { name: "users/111", displayName: "Ján" },
          text: "ahoj tím",
          thread: { name: "spaces/AAA/threads/T1" },
          annotations: [{ type: "USER_MENTION", userMention: { user: { displayName: "Jana" } } }],
        },
      ];
    },
    async listMembers() { return [{ name: "users/111", displayName: "Ján Novák" }]; },
    async createReply(space, thread, text) { replies.push({ space, thread, text }); },
  };
}

function fakePending(): PendingStore & { value: PendingReply | null } {
  const store = { value: null as PendingReply | null };
  return {
    get value() { return store.value; },
    async save(v) { store.value = v; },
    async load() { return store.value; },
    async clear() { store.value = null; },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tool = (t: any[], n: string) => t.find((x) => x.name === n);

describe("chat nástroje", () => {
  it("chat_spaces vráti miestnosti", async () => {
    const tools = makeChatTools({ accounts, clientFor: () => fakeClient(), pending: fakePending() });
    const res = String(await tool(tools, "chat_spaces").run({ account: "firma-a" }));
    expect(res).toContain("Firma A CZ tím");
  });

  it("chat_read vráti správy + kto je označený", async () => {
    const tools = makeChatTools({ accounts, clientFor: () => fakeClient(), pending: fakePending() });
    const res = String(await tool(tools, "chat_read").run({ account: "firma-a", space: "spaces/AAA" }));
    expect(res).toContain("Ján");
    expect(res).toContain("Jana");
  });

  it("chat_reply PRIPRAVÍ (uloží pending, neodošle)", async () => {
    const c = fakeClient();
    const p = fakePending();
    const tools = makeChatTools({ accounts, clientFor: () => c, pending: p });
    await tool(tools, "chat_reply").run({
      account: "firma-a",
      space: "Firma A CZ tím",
      thread: "spaces/AAA/threads/T1",
      text: "OK, pozriem",
      mention_user: "users/111",
    });
    expect(c.replies).toHaveLength(0); // nič sa neodoslalo
    expect(p.value?.space).toBe("spaces/AAA"); // názov sa preložil na id
    expect(p.value?.thread).toBe("spaces/AAA/threads/T1");
    expect(p.value?.text).toContain("<users/111>");
    expect(p.value?.text).toContain("OK, pozriem");
  });

  it("chat_send odošle pripravenú odpoveď a vyčistí pending", async () => {
    const c = fakeClient();
    const p = fakePending();
    const tools = makeChatTools({ accounts, clientFor: () => c, pending: p });
    await tool(tools, "chat_reply").run({ account: "firma-a", space: "spaces/AAA", thread: "spaces/AAA/threads/T1", text: "hej" });
    await tool(tools, "chat_send").run({});
    expect(c.replies).toHaveLength(1);
    expect(c.replies[0].thread).toBe("spaces/AAA/threads/T1");
    expect(c.replies[0].text).toBe("hej");
    expect(p.value).toBeNull(); // pending vyčistený
  });

  it("chat_send bez pripravenej odpovede -> hláška", async () => {
    const tools = makeChatTools({ accounts, clientFor: () => fakeClient(), pending: fakePending() });
    const res = String(await tool(tools, "chat_send").run({}));
    expect(res.toLowerCase()).toContain("niet čo odoslať");
  });

  it("chat_mentions nájde označenie podľa myName", async () => {
    const tools = makeChatTools({ accounts, clientFor: () => fakeClient(), pending: fakePending(), myName: "Jana" });
    const res = String(await tool(tools, "chat_mentions").run({}));
    expect(res).toContain("Firma A CZ tím");
    expect(res).toContain("Ján Novák");
  });

  it("resolveSpace: presná zhoda vyhrá nad podreťazcom (general ≠ Generalisti tím)", async () => {
    function twoSpaces(): ChatClient & { lastSpace?: string } {
      const self: ChatClient & { lastSpace?: string } = {
        async listSpaces() {
          return [
            { name: "spaces/GEN", displayName: "general" },
            { name: "spaces/GR", displayName: "Generalisti tím" },
          ];
        },
        async listMessages(space: string) {
          self.lastSpace = space;
          return [{ name: `${space}/messages/M`, sender: { name: "users/1", displayName: "X" }, text: "ahoj", thread: { name: `${space}/threads/T` }, annotations: [] }];
        },
        async listMembers() { return []; },
        async createReply() {},
      };
      return self;
    }
    const c = twoSpaces();
    const tools = makeChatTools({ accounts, clientFor: () => c, pending: fakePending() });
    await tool(tools, "chat_read").run({ account: "firma-a", space: "general" });
    expect(c.lastSpace).toBe("spaces/GEN"); // nie spaces/GR
  });

  it("chat_mentions nič nenájde pre iné meno", async () => {
    const tools = makeChatTools({ accounts, clientFor: () => fakeClient(), pending: fakePending(), myName: "Niekto Iny" });
    const res = String(await tool(tools, "chat_mentions").run({}));
    expect(res.toLowerCase()).toContain("nenašiel");
  });
});
