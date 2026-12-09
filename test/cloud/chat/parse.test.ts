import { describe, it, expect } from "vitest";
import { summarizeMessage } from "../../../lib/chat/parse.js";

describe("summarizeMessage", () => {
  it("vytiahne odosielateľa, text, thread a mentions", () => {
    const msg = {
      name: "spaces/AAA/messages/M1",
      sender: { name: "users/111", displayName: "Ján Novák" },
      text: "ahoj @Jana pozri toto",
      thread: { name: "spaces/AAA/threads/T1" },
      createTime: "2026-07-24T14:06:00Z",
      annotations: [
        {
          type: "USER_MENTION",
          userMention: { user: { name: "users/222", displayName: "Jana Nováková" }, type: "MENTION" },
        },
      ],
    };
    expect(summarizeMessage(msg)).toEqual({
      senderName: "users/111",
      senderDisplay: "Ján Novák",
      text: "ahoj @Jana pozri toto",
      thread: "spaces/AAA/threads/T1",
      mentions: [{ name: "users/222", displayName: "Jana Nováková" }],
      createTime: "2026-07-24T14:06:00Z",
    });
  });

  it("bez anotácií -> prázdne mentions", () => {
    const msg = { name: "spaces/AAA/messages/M2", sender: { name: "users/1", displayName: "X" }, text: "hej" };
    const s = summarizeMessage(msg);
    expect(s.mentions).toEqual([]);
    expect(s.thread).toBe("");
  });
});
