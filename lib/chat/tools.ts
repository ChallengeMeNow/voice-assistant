import { zodTool } from "../mcp/zod-tool.js";
import { z } from "zod";
import type { ChatAccount } from "./accounts.js";
import { resolveAccount } from "../mail/accounts.js";
import type { ChatClient } from "./chat-client.js";
import { summarizeMessage } from "./parse.js";
import type { PendingStore } from "./pending.js";

interface Deps {
  accounts: ChatAccount[];
  clientFor: (a: ChatAccount) => ChatClient;
  pending: PendingStore;
  myName?: string;
  log?: (line: string) => void;
}

const normName = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

function errText(e: unknown): string {
  // Vytiahni čo najviac z Google API chyby (message + prípadné detaily).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const any = e as any;
  const msg = any?.response?.data?.error?.message || any?.errors?.[0]?.message || any?.message || String(e);
  return `Chyba Chat API: ${msg}`;
}

const normSpace = (s: string) => s.toLowerCase().replace(/[\s.]+/g, "");

// ISO createTime -> „24.7. 16:06" v SK/CZ pásme; prázdne ak chýba.
function fmtTime(iso: string): string {
  if (!iso) return "?";
  try {
    const parts = new Intl.DateTimeFormat("sk-SK", {
      timeZone: "Europe/Bratislava",
      day: "numeric",
      month: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
    return parts;
  } catch {
    return "?";
  }
}

// space môže byť resource id (spaces/…) alebo názov miestnosti — názov preložíme na id.
async function resolveSpace(
  client: ChatClient,
  space: string,
): Promise<{ name: string } | { error: string }> {
  if (space.startsWith("spaces/")) return { name: space };
  const spaces = await client.listSpaces();
  const n = normSpace(space);
  // Tiered: presná zhoda > prefix > podreťazec. Zabráni tomu, aby „general" trafilo „Generalisti tím".
  const exact = spaces.filter((s) => normSpace(s.displayName) === n);
  if (exact.length === 1) return { name: exact[0].name };
  const prefix = spaces.filter((s) => {
    const d = normSpace(s.displayName);
    return d.startsWith(n) || n.startsWith(d);
  });
  if (prefix.length === 1) return { name: prefix[0].name };
  const contains = spaces.filter((s) => {
    const d = normSpace(s.displayName);
    return d.includes(n) || n.includes(d);
  });
  if (contains.length === 1) return { name: contains[0].name };
  const pool = exact.length ? exact : prefix.length ? prefix : contains;
  if (pool.length === 0) return { error: `Nenašiel som miestnosť „${space}". Skús presný názov (chat_spaces).` };
  return { error: `Viac miestností sa hodí na „${space}": ${pool.map((m) => m.displayName).join(", ")}. Ktorú?` };
}

export function makeChatTools(deps: Deps) {
  function resolve(name: string): { account: ChatAccount } | { error: string } {
    const r = resolveAccount(name, deps.accounts);
    if (r.ok) return { account: r.account };
    const list = r.candidates.length ? r.candidates.join(", ") : deps.accounts.map((a) => a.key).join(", ");
    return { error: `Neviem ktorý Chat účet — mám: ${list}. Ktorý?` };
  }

  const chatSpaces = zodTool({
    name: "chat_spaces",
    description: "Zobraz miestnosti (spaces) v Google Chate daného účtu. account = názov účtu (napr. firma-a).",
    inputSchema: z.object({ account: z.string() }),
    run: async ({ account }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      try {
        const spaces = await deps.clientFor(r.account).listSpaces();
        if (!spaces.length) return "Žiadne miestnosti.";
        return "Miestnosti:\n" + spaces.map((s) => `• ${s.displayName} [${s.name}]`).join("\n");
      } catch (e) {
        return errText(e);
      }
    },
  });

  const chatRead = zodTool({
    name: "chat_read",
    description:
      "Prečítaj posledné správy v miestnosti, ZORADENÉ OD NAJNOVŠEJ (prvý riadok = najnovšia správa). Každý riadok má čas, odosielateľa, text, koho označili a id vlákna. Na 'poslednú správu/vlákno' ber PRVÝ riadok. space = NÁZOV miestnosti (napr. Firma A) alebo jej id.",
    inputSchema: z.object({ account: z.string(), space: z.string(), limit: z.number().optional() }),
    run: async ({ account, space, limit }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      try {
        const client = deps.clientFor(r.account);
        const sp = await resolveSpace(client, space);
        if ("error" in sp) return sp.error;
        // Mapa users/ID -> meno (best-effort; ak members.list zlyhá, degradujeme na displayName zo správ).
        const nameMap: Record<string, string> = {};
        try {
          for (const u of await client.listMembers(sp.name)) if (u.displayName) nameMap[u.name] = u.displayName;
        } catch {
          /* ignoruj — chýbajúci scope/prístup; doplníme z displayName správ */
        }
        const nameOf = (id: string, fallback: string) => nameMap[id] || fallback || id || "?";
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const msgs = (await client.listMessages(sp.name, limit ?? 15)) as any[];
        if (!msgs.length) return "Žiadne správy.";
        const lines = msgs.map((m) => {
          const s = summarizeMessage(m);
          const sender = nameOf(s.senderName, s.senderDisplay);
          const mentioned = s.mentions.map((u) => nameOf(u.name, u.displayName)).filter(Boolean);
          const mention = mentioned.length ? ` (označení: ${mentioned.join(", ")})` : "";
          return `— [${fmtTime(s.createTime)}] ${sender}: ${s.text}${mention}  [vlákno ${s.thread}]`;
        });
        return `Správy v „${space}" od NAJNOVŠEJ (prvá = posledná):\n${lines.join("\n")}`;
      } catch (e) {
        return errText(e);
      }
    },
  });

  const chatReply = zodTool({
    name: "chat_reply",
    description:
      "PRIPRAV odpoveď do chatu (NEODOSIELA). space = názov miestnosti alebo id. thread (voliteľné) = presné id vlákna z chat_read/chat_mentions (spaces/…/threads/…); bez neho / plochá miestnosť = nová správa. Voliteľne @označ (mention_user = users/ID). Po príprave sa POUŽÍVATEĽA spýtaj na potvrdenie; po potvrdení zavolaj chat_send.",
    inputSchema: z.object({
      account: z.string(),
      space: z.string(),
      thread: z.string().optional(),
      text: z.string(),
      mention_user: z.string().optional(),
    }),
    run: async ({ account, space, thread, text, mention_user }) => {
      const r = resolve(account);
      if ("error" in r) return r.error;
      try {
        const client = deps.clientFor(r.account);
        const sp = await resolveSpace(client, space);
        if ("error" in sp) return sp.error;
        const body = mention_user ? `<${mention_user}> ${text}` : text;
        const threadValid = thread && thread.includes("/threads/") ? thread : undefined;
        await deps.pending.save({ accountKey: r.account.key, space: sp.name, thread: threadValid, text: body });
        const kam = threadValid ? "do vlákna" : "ako novú správu";
        return `Pripravené (${kam}) v „${space}": „${text}". Potvrď „áno" a odošlem (chat_send).`;
      } catch (e) {
        return errText(e);
      }
    },
  });

  const chatSend = zodTool({
    name: "chat_send",
    description: "Odošli PRIPRAVENÚ chat odpoveď (z chat_reply). Volaj IBA po výslovnom potvrdení používateľa (áno / pošli).",
    inputSchema: z.object({}),
    run: async () => {
      const p = await deps.pending.load();
      if (!p) return "Niet čo odoslať — najprv priprav odpoveď (chat_reply).";
      const acc = deps.accounts.find((a) => a.key === p.accountKey);
      if (!acc) {
        await deps.pending.clear();
        return "Chyba: účet pre pripravenú odpoveď už neexistuje.";
      }
      try {
        await deps.clientFor(acc).createReply(p.space, p.thread, p.text);
        await deps.pending.clear();
        deps.log?.(`CHAT_SEND account=${p.accountKey} space=${p.space} thread=${p.thread ?? "-"}`);
        return "Odoslané.";
      } catch (e) {
        return errText(e);
      }
    },
  });

  const matchesMe = (displayName: string): boolean => {
    if (!deps.myName) return true; // bez MY_NAME vráti všetky mentiony
    return normName(displayName).includes(normName(deps.myName));
  };

  async function scanAccount(acc: ChatAccount, perSpace: number): Promise<string[]> {
    const client = deps.clientFor(acc);
    const spaces = (await client.listSpaces()).slice(0, 25);
    const hits: string[] = [];
    for (const sp of spaces) {
      const nameMap: Record<string, string> = {};
      try {
        for (const u of await client.listMembers(sp.name)) if (u.displayName) nameMap[u.name] = u.displayName;
      } catch {
        /* best-effort */
      }
      const nameOf = (id: string, fb: string) => nameMap[id] || fb || id || "?";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const msgs = (await client.listMessages(sp.name, perSpace)) as any[];
      for (const m of msgs) {
        const s = summarizeMessage(m);
        const mentioned = s.mentions.map((u) => nameOf(u.name, u.displayName));
        if (mentioned.some(matchesMe)) {
          const sender = nameOf(s.senderName, s.senderDisplay);
          const snippet = s.text.length > 140 ? s.text.slice(0, 140) + "…" : s.text;
          hits.push(`• [${acc.key}/${sp.displayName}] ${sender}: ${snippet} (vlákno ${s.thread || "—"})`);
        }
      }
    }
    return hits;
  }

  const chatMentions = zodTool({
    name: "chat_mentions",
    description:
      "Nájdi, kde bol používateľ nedávno OZNAČENÝ (@mention) v Google Chate naprieč miestnosťami. account voliteľné (bez neho prejde všetky Chat účty).",
    inputSchema: z.object({ account: z.string().optional(), per_space: z.number().optional() }),
    run: async ({ account, per_space }) => {
      try {
        const perSpace = per_space ?? 30;
        let accts: ChatAccount[];
        if (account) {
          const r = resolve(account);
          if ("error" in r) return r.error;
          accts = [r.account];
        } else {
          accts = deps.accounts;
        }
        const all: string[] = [];
        for (const a of accts) all.push(...(await scanAccount(a, perSpace)));
        if (!all.length) {
          return deps.myName ? `Nenašiel som žiadne označenie pre ${deps.myName}.` : "Žiadne mentiony.";
        }
        return `Kde si označený:\n${all.join("\n")}`;
      } catch (e) {
        return errText(e);
      }
    },
  });

  return [chatSpaces, chatRead, chatReply, chatSend, chatMentions];
}
