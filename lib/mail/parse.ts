interface Header { name: string; value: string }
interface Payload {
  mimeType?: string;
  headers?: Header[];
  body?: { data?: string };
  parts?: Payload[];
}
interface Message { id: string; payload?: Payload }

export function headerValue(payload: Payload | undefined, name: string): string {
  const h = payload?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h?.value ?? "";
}

export function summarize(message: Message): { id: string; from: string; subject: string } {
  return {
    id: message.id,
    from: headerValue(message.payload, "From"),
    subject: headerValue(message.payload, "Subject"),
  };
}

export function extractBody(payload: Payload | undefined): string {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) {
    return Buffer.from(payload.body.data, "base64url").toString("utf8");
  }
  for (const part of payload.parts ?? []) {
    const found = extractBody(part);
    if (found) return found;
  }
  return "";
}
