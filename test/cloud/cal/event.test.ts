import { describe, it, expect } from "vitest";
import { buildEventResource } from "../../../lib/cal/event.js";

describe("buildEventResource", () => {
  it("poskladá základnú udalosť", () => {
    const e = buildEventResource({ title: "Obhliadka", startISO: "2026-07-23T14:00:00", endISO: "2026-07-23T15:00:00", tz: "Europe/Bratislava" });
    expect(e.summary).toBe("Obhliadka");
    expect(e.start).toEqual({ dateTime: "2026-07-23T14:00:00", timeZone: "Europe/Bratislava" });
    expect(e.end).toEqual({ dateTime: "2026-07-23T15:00:00", timeZone: "Europe/Bratislava" });
  });
  it("pridá pozvaných a Meet", () => {
    const e = buildEventResource({ title: "X", startISO: "a", endISO: "b", tz: "T", attendees: ["jan@x.sk"], meet: true });
    expect(e.attendees).toEqual([{ email: "jan@x.sk" }]);
    expect(e.conferenceData?.createRequest?.conferenceSolutionKey?.type).toBe("hangoutsMeet");
    expect(typeof e.conferenceData?.createRequest?.requestId).toBe("string");
  });
});
