interface UserRef {
  name?: string;
  displayName?: string;
}
interface Annotation {
  type?: string;
  userMention?: { user?: UserRef; type?: string };
}
interface ChatMessage {
  name?: string;
  sender?: UserRef;
  text?: string;
  thread?: { name?: string };
  annotations?: Annotation[];
  createTime?: string;
}

export interface MessageSummary {
  senderName: string;
  senderDisplay: string;
  text: string;
  thread: string;
  mentions: { name: string; displayName: string }[];
  createTime: string;
}

export function summarizeMessage(msg: ChatMessage): MessageSummary {
  const mentions = (msg.annotations ?? [])
    .filter((a) => a.type === "USER_MENTION")
    .map((a) => ({
      name: a.userMention?.user?.name ?? "",
      displayName: a.userMention?.user?.displayName ?? "",
    }));
  return {
    senderName: msg.sender?.name ?? "",
    senderDisplay: msg.sender?.displayName ?? "",
    text: msg.text ?? "",
    thread: msg.thread?.name ?? "",
    mentions,
    createTime: msg.createTime ?? "",
  };
}
