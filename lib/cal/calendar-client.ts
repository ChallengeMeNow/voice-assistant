import { google, type calendar_v3 } from "googleapis";
import type { MailAccount } from "../mail/accounts.js";
import { buildGoogleAuth, type GoogleSecrets } from "../google-auth.js";

const SCOPES = ["https://www.googleapis.com/auth/calendar.events"];

export interface CalendarClient {
  listUpcoming(max: number): Promise<{ summary: string; start: string }[]>;
  createEvent(ev: calendar_v3.Schema$Event): Promise<{ id: string; htmlLink: string; meetLink?: string }>;
}

export function makeCalendarClient(account: MailAccount, secrets: GoogleSecrets): CalendarClient {
  const auth = buildGoogleAuth(account, secrets, SCOPES);
  const cal = google.calendar({ version: "v3", auth: auth as never });
  return {
    async listUpcoming(max) {
      const r = await cal.events.list({
        calendarId: "primary",
        timeMin: new Date().toISOString(),
        maxResults: max,
        singleEvents: true,
        orderBy: "startTime",
      });
      return (r.data.items ?? []).map((e) => ({
        summary: e.summary ?? "(bez názvu)",
        start: e.start?.dateTime ?? e.start?.date ?? "",
      }));
    },
    async createEvent(ev) {
      const r = await cal.events.insert({
        calendarId: "primary",
        conferenceDataVersion: 1,
        sendUpdates: "all",
        requestBody: ev,
      });
      const meetLink =
        r.data.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri ?? undefined;
      return { id: r.data.id!, htmlLink: r.data.htmlLink!, meetLink };
    },
  };
}
