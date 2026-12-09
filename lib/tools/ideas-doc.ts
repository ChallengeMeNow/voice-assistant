import { google, type docs_v1 } from "googleapis";

function stamp(at: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(at);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}`;
}

export function buildAppendRequest(
  text: string,
  at: Date,
  tz = "Europe/Bratislava",
): docs_v1.Schema$Request[] {
  return [
    { insertText: { endOfSegmentLocation: {}, text: `\n- ${stamp(at, tz)} — ${text.trim()}` } },
  ];
}

export async function appendIdeaToDoc(
  docId: string,
  saKeyJson: string,
  text: string,
  at: Date,
  tz = "Europe/Bratislava",
): Promise<void> {
  const credentials = JSON.parse(saKeyJson);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/documents"],
  });
  const docs = google.docs({ version: "v1", auth });
  await docs.documents.batchUpdate({
    documentId: docId,
    requestBody: { requests: buildAppendRequest(text, at, tz) },
  });
}
