import { google } from "googleapis";
import type { ChatAccount } from "./accounts.js";

export interface ChatClient {
  listSpaces(): Promise<{ name: string; displayName: string }[]>;
  listMessages(space: string, limit: number): Promise<unknown[]>;
  listMembers(space: string): Promise<{ name: string; displayName: string }[]>;
  createReply(space: string, threadName: string | undefined, text: string): Promise<void>;
}

export function makeChatClient(account: ChatAccount, clientId: string, clientSecret: string): ChatClient {
  const auth = new google.auth.OAuth2(clientId, clientSecret);
  auth.setCredentials({ refresh_token: account.refreshToken });
  const chat = google.chat({ version: "v1", auth });
  return {
    async listSpaces() {
      const r = await chat.spaces.list({ pageSize: 100 });
      return (r.data.spaces ?? []).map((s) => ({ name: s.name!, displayName: s.displayName ?? s.name! }));
    },
    async listMessages(space, limit) {
      const r = await chat.spaces.messages.list({ parent: space, pageSize: limit, orderBy: "createTime desc" });
      return r.data.messages ?? [];
    },
    async listMembers(space) {
      const r = await chat.spaces.members.list({ parent: space, pageSize: 100 });
      return (r.data.memberships ?? [])
        .map((m) => ({ name: m.member?.name ?? "", displayName: m.member?.displayName ?? "" }))
        .filter((u) => u.name);
    },
    async createReply(space, threadName, text) {
      const inThread = !!threadName && threadName.includes("/threads/");
      await chat.spaces.messages.create({
        parent: space,
        ...(inThread ? { messageReplyOption: "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD" } : {}),
        requestBody: inThread ? { text, thread: { name: threadName } } : { text },
      });
    },
  };
}
