import { zodTool } from "../mcp/zod-tool.js";
import { z } from "zod";
import type { MailAccount } from "./accounts.js";
import { resolveAccount } from "./accounts.js";
import type { GmailClient } from "./gmail-client.js";
import { summarize, extractBody, headerValue } from "./parse.js";
import { buildRawEmail } from "./mime.js";

interface Deps {
  accounts: MailAccount[];
  clientFor: (a: MailAccount) => GmailClient;
  log?: (line: string) => void;
}

export function makeMailTools(deps: Deps) {
  function resolve(name: string): { account: MailAccount } | { error: string } {
    const r = resolveAccount(name, deps.accounts);
    if (r.ok) return { account: r.account };
    const list = r.candidates.length ? r.candidates.join(", ") : deps.accounts.map((a) => a.key).join(", ");
    return { error: `Neviem ktorý účet — mám: ${list}. Ktorý?` };
  }

  const mailUnread = zodTool({
    name: "mail_unread",
    description: "Zisti neprečítané maily v schránke — vráti odosielateľa a predmet. account = názov schránky.",
    inputSchema: z.object({ account: z.string() }),
    run: async ({ account }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      const client = deps.clientFor(r.account);
      const ids = await client.listUnread(15);
      if (ids.length === 0) return "Žiadne neprečítané.";
      const lines: string[] = [];
      for (const { id } of ids) {
        const s = summarize((await client.getMessage(id)) as never);
        lines.push(`[${s.id}] od ${s.from}: ${s.subject}`);
      }
      return `Neprečítané (${lines.length}):\n${lines.join("\n")}`;
    },
  });

  const mailSearch = zodTool({
    name: "mail_search",
    description:
      "Vyhľadaj maily v CELEJ schránke (aj prečítané a staršie). query = kľúčové slová alebo Gmail syntax: from:jan@firma.sk, to:, subject:faktúra, newer_than:7d, has:attachment… Vráti odosielateľa (s adresou), predmet a id (na mail_read / odpoveď).",
    inputSchema: z.object({
      account: z.string(),
      query: z.string(),
      max: z.number().optional().describe("max výsledkov, default 10"),
    }),
    run: async ({ account, query, max }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      const client = deps.clientFor(r.account);
      const ids = await client.search(query, max ?? 10);
      if (ids.length === 0) return `Nič som nenašiel pre „${query}".`;
      const lines: string[] = [];
      for (const { id } of ids) {
        const s = summarize((await client.getMessage(id)) as never);
        lines.push(`[${s.id}] od ${s.from}: ${s.subject}`);
      }
      return `Nájdené (${lines.length}) pre „${query}":\n${lines.join("\n")}`;
    },
  });

  const mailRead = zodTool({
    name: "mail_read",
    description: "Prečítaj telo konkrétneho mailu podľa id. account = schránka, id = z mail_unread.",
    inputSchema: z.object({ account: z.string(), id: z.string() }),
    run: async ({ account, id }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      const msg = (await deps.clientFor(r.account).getMessage(id)) as { payload?: unknown };
      const body = extractBody(msg.payload as never);
      return body || "(prázdne telo)";
    },
  });

  const mailReplyDraft = zodTool({
    name: "mail_reply_draft",
    description:
      "Priprav ODPOVEĎ na existujúci mail (NEODOSIELA). Adresát, predmet aj vlákno sa preberú AUTOMATICKY z pôvodného mailu — adresa sa NIKDY neprepisuje ručne. account = schránka, id = z mail_unread/mail_search, body = text odpovede. Potom sa POUŽÍVATEĽA spýtaj na potvrdenie.",
    inputSchema: z.object({ account: z.string(), id: z.string(), body: z.string() }),
    run: async ({ account, id, body }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      const client = deps.clientFor(r.account);
      const msg = (await client.getMessage(id)) as { threadId?: string; payload?: unknown };
      const payload = msg.payload as never;
      // Adresát = Reply-To (ak existuje), inak From — doslovne z hlavičky, žiadne prepisovanie.
      const to = headerValue(payload, "Reply-To") || headerValue(payload, "From");
      if (!to) return "Chyba: pôvodný mail nemá odosielateľa (From) — neviem odpovedať.";
      const origSubject = headerValue(payload, "Subject");
      const subject = /^re:/i.test(origSubject) ? origSubject : `Re: ${origSubject}`;
      const inReplyTo = headerValue(payload, "Message-ID") || undefined;
      const raw = buildRawEmail({ from: r.account.email, to, subject, body, inReplyTo });
      const d = await client.createDraft(raw, msg.threadId);
      deps.log?.(`REPLY_DRAFT account=${r.account.key} msg=${id} to=${to}`);
      return `Koncept ODPOVEDE pripravený (draft_id=${d.id}) pre ${to} (prevzaté z pôvodného mailu), predmet „${subject}". Odoslať? Čakám na potvrdenie.`;
    },
  });

  const mailDraft = zodTool({
    name: "mail_draft",
    description:
      "Priprav koncept odpovede/mailu (NEODOSIELA). Vráti draft_id. Potom sa POUŽÍVATEĽA spýtaj na potvrdenie.",
    inputSchema: z.object({ account: z.string(), to: z.string(), subject: z.string(), body: z.string() }),
    run: async ({ account, to, subject, body }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      const raw = buildRawEmail({ from: r.account.email, to, subject, body });
      const d = await deps.clientFor(r.account).createDraft(raw);
      return `Koncept pripravený (draft_id=${d.id}) pre ${to}, predmet „${subject}". Odoslať? Čakám na potvrdenie.`;
    },
  });

  const mailSend = zodTool({
    name: "mail_send",
    description:
      "Odošli pripravený koncept. Volaj IBA po výslovnom potvrdení používateľa (áno / pošli) v predošlom ťahu.",
    inputSchema: z.object({ account: z.string(), draft_id: z.string() }),
    run: async ({ account, draft_id }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      await deps.clientFor(r.account).sendDraft(draft_id);
      deps.log?.(`SENT account=${r.account.key} draft=${draft_id}`);
      return "Odoslané.";
    },
  });

  const mailMark = zodTool({
    name: "mail_mark",
    description:
      "Označ mail ako prečítaný alebo neprečítaný. account = schránka, id = z mail_unread, unread = true (neprečítaný) / false (prečítaný).",
    inputSchema: z.object({ account: z.string(), id: z.string(), unread: z.boolean() }),
    run: async ({ account, id, unread }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      await deps.clientFor(r.account).setUnread(id, unread);
      deps.log?.(`MAIL_MARK account=${r.account.key} id=${id} unread=${unread}`);
      return unread ? "Označené ako neprečítané." : "Označené ako prečítané.";
    },
  });

  return [mailUnread, mailSearch, mailRead, mailReplyDraft, mailDraft, mailSend, mailMark];
}
