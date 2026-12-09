import { zodTool } from "../mcp/zod-tool.js";
import { z } from "zod";
import type { MailAccount } from "../mail/accounts.js";
import { resolveAccount } from "../mail/accounts.js";
import type { CalendarClient } from "./calendar-client.js";
import { buildEventResource } from "./event.js";

interface Deps {
  accounts: MailAccount[];
  defaultAccount: string;
  tz: string;
  clientFor: (a: MailAccount) => CalendarClient;
  now?: () => Date;
  log?: (line: string) => void;
}

function addMinutesISO(startISO: string, minutes: number): string {
  const m = startISO.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return startISO;
  const [, Y, Mo, D, H, Mi, S] = m.map(Number);
  const d = new Date(Date.UTC(Y, Mo - 1, D, H, Mi + minutes, S));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/**
 * Nástroj `now` nezávisí od schránok: odkazuje naň aj Todoist (relatívne termíny), takže sa musí
 * dať zložiť aj keď nie je nakonfigurovaný žiadny kalendár (F11). Bez neho by model uhádol dátum.
 */
export function makeNowTool(deps: { tz: string; now?: () => Date }) {
  const nowFn = deps.now ?? (() => new Date());
  return zodTool({
    name: "now",
    description:
      "Vráti aktuálny dátum a čas (Europe/Bratislava). Použi na výpočet relatívnych termínov (dnes, zajtra, štvrtok).",
    inputSchema: z.object({}),
    run: async () => {
      const d = nowFn();
      const loc = d.toLocaleString("sk-SK", {
        timeZone: deps.tz,
        weekday: "long",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
      return `Teraz: ${loc} (ISO ${d.toISOString()})`;
    },
  });
}

export function makeCalendarTools(deps: Deps) {

  function pick(name?: string): { account: MailAccount } | { error: string } {
    const r = resolveAccount(name || deps.defaultAccount, deps.accounts);
    if (r.ok) return { account: r.account };
    const list = r.candidates.length ? r.candidates.join(", ") : deps.accounts.map((a) => a.key).join(", ");
    return { error: `Neviem ktorý kalendár — mám: ${list}. Ktorý?` };
  }

  const now = makeNowTool({ tz: deps.tz, now: deps.now });

  const list = zodTool({
    name: "kalendar_list",
    description:
      "Zobraz najbližšie udalosti. account je VOLITEĽNÉ — ak používateľ nepovie konkrétny kalendár, NEVYPĹŇAJ account (použije sa hlavný). Nepýtaj sa zbytočne ktorý.",
    inputSchema: z.object({ account: z.string().optional() }),
    run: async ({ account }) => {
      const r = pick(account);
      if ("error" in r) return r.error;
      const evs = await deps.clientFor(r.account).listUpcoming(10);
      if (!evs.length) return "Žiadne najbližšie udalosti.";
      return "Najbližšie:\n" + evs.map((e) => `• ${e.start} — ${e.summary}`).join("\n");
    },
  });

  const create = zodTool({
    name: "kalendar_create",
    description:
      "Založ udalosť. start = ISO lokálny čas (bez zóny). Volaj IBA po výslovnom potvrdení používateľa (názov, čas, pozvaní, Meet).",
    inputSchema: z.object({
      account: z.string().optional(),
      title: z.string(),
      start: z.string().describe("ISO lokálny čas napr. 2026-07-23T14:00:00"),
      duration_min: z.number().optional(),
      attendees: z.array(z.string()).optional(),
      meet: z.boolean().optional(),
    }),
    run: async ({ account, title, start, duration_min, attendees, meet }) => {
      const r = pick(account);
      if ("error" in r) return r.error;
      const end = addMinutesISO(start, duration_min ?? 60);
      const ev = buildEventResource({ title, startISO: start, endISO: end, tz: deps.tz, attendees, meet });
      const res = await deps.clientFor(r.account).createEvent(ev);
      deps.log?.(`CAL_CREATE account=${r.account.key} title=${title} start=${start}`);
      return `Udalosť založená: „${title}" ${start}${res.meetLink ? `, Meet: ${res.meetLink}` : ""}.`;
    },
  });

  return [now, list, create];
}
