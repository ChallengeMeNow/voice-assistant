import type { calendar_v3 } from "googleapis";

export function buildEventResource(o: {
  title: string;
  startISO: string;
  endISO: string;
  tz: string;
  attendees?: string[];
  meet?: boolean;
}): calendar_v3.Schema$Event {
  const event: calendar_v3.Schema$Event = {
    summary: o.title,
    start: { dateTime: o.startISO, timeZone: o.tz },
    end: { dateTime: o.endISO, timeZone: o.tz },
  };
  if (o.attendees?.length) event.attendees = o.attendees.map((email) => ({ email }));
  if (o.meet) {
    event.conferenceData = {
      createRequest: {
        requestId: `meet-${o.startISO}-${o.title}`.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 60),
        conferenceSolutionKey: { type: "hangoutsMeet" },
      },
    };
  }
  return event;
}
