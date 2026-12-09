import { describe, it, expect } from "vitest";
import { makeCalendarTools } from "../../../lib/cal/tools.js";
import type { MailAccount } from "../../../lib/mail/accounts.js";
import type { CalendarClient } from "../../../lib/cal/calendar-client.js";
import type { calendar_v3 } from "googleapis";

const accounts: MailAccount[] = [{ key: "súkromná", email: "you@example.com", auth: "oauth" }];

function fakeClient(): CalendarClient & { created: calendar_v3.Schema$Event[] } {
  const created: calendar_v3.Schema$Event[] = [];
  return {
    created,
    async listUpcoming() { return [{ summary: "Porada", start: "2026-07-23T09:00:00" }]; },
    async createEvent(ev) { created.push(ev); return { id: "e1", htmlLink: "http://x", meetLink: "http://meet" }; },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const tool = (t: any[], n: string) => t.find((x) => x.name === n);

const base = { accounts, defaultAccount: "súkromná", tz: "Europe/Bratislava" };

describe("kalendár nástroje", () => {
  it("now vráti ISO", async () => {
    const tools = makeCalendarTools({ ...base, clientFor: () => fakeClient(), now: () => new Date("2026-07-22T12:00:00Z") });
    const res = String(await tool(tools, "now").run({}));
    expect(res).toContain("2026-07-22");
  });
  it("kalendar_list vráti udalosti", async () => {
    const tools = makeCalendarTools({ ...base, clientFor: () => fakeClient() });
    expect(String(await tool(tools, "kalendar_list").run({})).toLowerCase()).toContain("porada");
  });
  it("kalendar_create dopočíta koniec (+30 min) a založí", async () => {
    const c = fakeClient();
    const tools = makeCalendarTools({ ...base, clientFor: () => c });
    await tool(tools, "kalendar_create").run({ title: "Obhliadka", start: "2026-07-23T14:00:00", duration_min: 30, meet: true });
    expect(c.created[0].summary).toBe("Obhliadka");
    expect(c.created[0].end?.dateTime).toBe("2026-07-23T14:30:00");
  });
});
