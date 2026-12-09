import { describe, it, expect } from "vitest";
import { makeMailTools } from "../../../lib/mail/tools.js";
import type { MailAccount } from "../../../lib/mail/accounts.js";
import type { GmailClient } from "../../../lib/mail/gmail-client.js";

const accounts: MailAccount[] = [{ key: "firma-a", email: "work-a@example.com", auth: "dwd" }];
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

function fakeClient(): GmailClient & {
  sent: string[];
  marks: { id: string; unread: boolean }[];
  drafts: { raw: string; threadId?: string }[];
} {
  const sent: string[] = [];
  const marks: { id: string; unread: boolean }[] = [];
  const drafts: { raw: string; threadId?: string }[] = [];
  return {
    sent,
    marks,
    drafts,
    async listUnread() { return [{ id: "m1" }]; },
    async search(query) { return query === "nic" ? [] : [{ id: "m1" }]; },
    async getMessage() {
      return {
        id: "m1",
        threadId: "t9",
        payload: {
          headers: [
            { name: "From", value: "Ján Novák <jan.novak@firma.sk>" },
            { name: "Subject", value: "Ahoj" },
            { name: "Message-ID", value: "<abc@mail.gmail.com>" },
          ],
          mimeType: "text/plain",
          body: { data: b64("Telo") },
        },
      };
    },
    async createDraft(raw, threadId) { drafts.push({ raw, threadId }); return { id: "d1" }; },
    async sendDraft(id) { sent.push(id); },
    async setUnread(id, unread) { marks.push({ id, unread }); },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toolByName(tools: any[], name: string) {
  return tools.find((t) => t.name === name);
}

describe("mailové nástroje", () => {
  it("mail_unread vráti odosielateľa a predmet", async () => {
    const c = fakeClient();
    const tools = makeMailTools({ accounts, clientFor: () => c });
    const res = await toolByName(tools, "mail_unread").run({ account: "firma-a" });
    expect(String(res)).toContain("Ján");
    expect(String(res)).toContain("Ahoj");
  });

  it("mail_send zavolá sendDraft s draft_id", async () => {
    const c = fakeClient();
    const tools = makeMailTools({ accounts, clientFor: () => c });
    await toolByName(tools, "mail_send").run({ account: "firma-a", draft_id: "d1" });
    expect(c.sent).toEqual(["d1"]);
  });

  it("mail_search nájde maily (aj prečítané) a vráti odosielateľa + predmet", async () => {
    const c = fakeClient();
    const tools = makeMailTools({ accounts, clientFor: () => c });
    const res = String(await toolByName(tools, "mail_search").run({ account: "firma-a", query: "faktúra" }));
    expect(res).toContain("Ján");
    expect(res).toContain("Ahoj");
    expect(res).toContain("[m1]");
  });

  it("mail_search bez výsledkov -> hláška", async () => {
    const c = fakeClient();
    const tools = makeMailTools({ accounts, clientFor: () => c });
    const res = String(await toolByName(tools, "mail_search").run({ account: "firma-a", query: "nic" }));
    expect(res.toLowerCase()).toContain("nič som nenašiel");
  });

  it("mail_reply_draft prevezme adresáta z hlavičky (žiadne prepisovanie) + Re: + vlákno", async () => {
    const c = fakeClient();
    const tools = makeMailTools({ accounts, clientFor: () => c });
    const res = String(await toolByName(tools, "mail_reply_draft").run({ account: "firma-a", id: "m1", body: "Dík, ozvem sa." }));
    expect(c.drafts).toHaveLength(1);
    const raw = Buffer.from(c.drafts[0].raw, "base64url").toString("utf8");
    expect(raw).toContain("To: Ján Novák <jan.novak@firma.sk>"); // doslovne z From hlavičky
    expect(raw).toContain("Subject: Re: Ahoj");
    expect(raw).toContain("In-Reply-To: <abc@mail.gmail.com>");
    expect(c.drafts[0].threadId).toBe("t9");
    expect(res).toContain("jan.novak@firma.sk");
    expect(res).toContain("Čakám na potvrdenie");
  });

  it("mail_mark označí prečítané (removeLabel UNREAD)", async () => {
    const c = fakeClient();
    const tools = makeMailTools({ accounts, clientFor: () => c });
    const res = await toolByName(tools, "mail_mark").run({ account: "firma-a", id: "m1", unread: false });
    expect(c.marks).toEqual([{ id: "m1", unread: false }]);
    expect(String(res).toLowerCase()).toContain("prečítané");
  });

  it("mail_mark označí neprečítané", async () => {
    const c = fakeClient();
    const tools = makeMailTools({ accounts, clientFor: () => c });
    await toolByName(tools, "mail_mark").run({ account: "firma-a", id: "m1", unread: true });
    expect(c.marks).toEqual([{ id: "m1", unread: true }]);
  });

  it("neznámy účet -> hláška bez pádu", async () => {
    const tools = makeMailTools({ accounts, clientFor: () => fakeClient() });
    const res = await toolByName(tools, "mail_unread").run({ account: "neznáme" });
    expect(String(res).toLowerCase()).toContain("účet");
  });
});
