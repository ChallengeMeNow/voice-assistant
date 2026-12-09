import { google } from "googleapis";
import type { MailAccount } from "./accounts.js";
import { buildGoogleAuth, type GoogleSecrets } from "../google-auth.js";

export interface GmailClient {
  listUnread(max: number): Promise<{ id: string }[]>;
  search(query: string, max: number): Promise<{ id: string }[]>;
  getMessage(id: string): Promise<unknown>;
  createDraft(raw: string, threadId?: string): Promise<{ id: string }>;
  sendDraft(draftId: string): Promise<void>;
  setUnread(id: string, unread: boolean): Promise<void>;
}

// Spätná kompatibilita: MailSecrets = GoogleSecrets.
export type MailSecrets = GoogleSecrets;

const SCOPES = [
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.send",
];

// Všetky neprečítané (vrátane kariet Aktualizácie/Promócie/Sociálne) — používateľ chce úplný prehľad.
const UNREAD_QUERY = "is:unread";

export function makeGmailClient(account: MailAccount, secrets: MailSecrets): GmailClient {
  const auth = buildGoogleAuth(account, secrets, SCOPES);
  const gmail = google.gmail({ version: "v1", auth: auth as never });
  return {
    async listUnread(max) {
      const r = await gmail.users.messages.list({ userId: "me", q: UNREAD_QUERY, maxResults: max });
      return (r.data.messages ?? []).map((m) => ({ id: m.id! }));
    },
    async search(query, max) {
      // Plná Gmail search syntax (from:, subject:, newer_than:7d, …) — hľadá aj v prečítaných.
      const r = await gmail.users.messages.list({ userId: "me", q: query, maxResults: max });
      return (r.data.messages ?? []).map((m) => ({ id: m.id! }));
    },
    async getMessage(id) {
      const r = await gmail.users.messages.get({ userId: "me", id, format: "full" });
      return r.data;
    },
    async createDraft(raw, threadId) {
      const r = await gmail.users.drafts.create({
        userId: "me",
        requestBody: { message: { raw, ...(threadId ? { threadId } : {}) } },
      });
      return { id: r.data.id! };
    },
    async sendDraft(draftId) {
      await gmail.users.drafts.send({ userId: "me", requestBody: { id: draftId } });
    },
    async setUnread(id, unread) {
      // UNREAD label = neprečítané; pridaj = neprečítaný, odober = prečítaný.
      await gmail.users.messages.modify({
        userId: "me",
        id,
        requestBody: unread ? { addLabelIds: ["UNREAD"] } : { removeLabelIds: ["UNREAD"] },
      });
    },
  };
}
