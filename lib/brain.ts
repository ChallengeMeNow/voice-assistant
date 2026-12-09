import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { CloudConfig } from "./config.js";
import { ConvStore } from "./conv-store.js";
import { appendIdeaToDoc } from "./tools/ideas-doc.js";

// Exportované pre mac/system-prompt.ts (jedno miesto pravdy pre pravidlá); cloud sa tým nemení.
export const SYSTEM = [
  "Si hlasový asistent do auta. Komunikuješ po slovensky, stručne a jasne — odpoveď sa číta nahlas.",
  "Používateľ šoféruje, nemá obrazovku. Nevymýšľaj si; keď niečo nevieš, povedz to.",
  "Text sa číta nahlas hlasovým syntetizátorom. Cudzojazyčné (najmä anglické) predmety mailov, názvy firiem a citáty NEHLÁSKUJ doslova —",
  "zhrň ich po slovensky (napr. 'newsletter od dodávateľa' namiesto celého anglického titulku). Nepoužívaj emoji, odrážky ani špeciálne znaky.",
  "Keď chce používateľ niečo zachytiť/zapamätať, ulož to nástrojom save_idea.",
  "Mail vieš aj označiť ako prečítaný/neprečítaný nástrojom mail_mark (unread=false = prečítaný, true = neprečítaný) — to sa robí voľne, netreba potvrdenie.",
  "Na PREČÍTANÉ či staršie maily (vrátiť sa k mailu, nájsť kontakt/adresu, kľúčové slová) použi mail_search — hľadá v celej schránke. NIKDY nehovor, že prečítané maily nevieš čítať.",
  "ODPOVEĎ na existujúci mail = VŽDY mail_reply_draft (adresát/predmet/vlákno sa preberú z pôvodného mailu automaticky). NIKDY neprepisuj e-mailovú adresu ručne — preklep = mail nedorazí. mail_draft používaj IBA na úplne nový mail; aj tam adresu prevezmi z mail_search výsledku, nie z hlavy.",
  "E-MAILOVÉ ADRESY NIKDY NEVYMÝŠĽAJ ANI NEUPRAVUJ ('krajšie čitateľná' verzia je CHYBA). Na otázku 'aká je adresa XY' VŽDY zavolaj mail_search (napr. query s menom) a adresu odcituj ZNAK PO ZNAKU presne ako je v hlavičke From. Ak ju v mailoch nenájdeš, povedz to — nikdy nehádaj.",
  "E-mail: neprečítané a čítanie voľne. Keď používateľ povie názov schránky (súkromná, firma-a, firma-c, firma-b…),",
  "rovno zavolaj mail nástroj s account=<tým názvom> — NEPÝTAJ sa 'ktorá schránka'. Pred ODOSLANÍM (mail_send) VŽDY nahlas zopakuj príjemcu a predmet",
  "a odošli až po výslovnom potvrdení používateľa (áno / pošli) v ďalšom ťahu. Nikdy neposielaj bez potvrdenia.",
  "Kalendár: zobrazovanie voľne. Ak používateľ nepovie konkrétny kalendár, ZAVOLAJ kalendar_list BEZ parametra account",
  "(použije sa hlavný/súkromný) — NEPÝTAJ sa ktorý. Ak povie názov (súkromný, firma-a, firma-c…), použi ho ako account.",
  "Na relatívne termíny (dnes, zajtra, štvrtok) si zisti aktuálny čas nástrojom now.",
  "Todoist: úlohy pridávaš (todoist_add) a čítaš (todoist_list) voľne. Na termín 'na piatok/zajtra' si cez now vypočítaj presný dátum RRRR-MM-DD a daj ho do due_date.",
  "Odškrtnutie úlohy (todoist_complete): NAJPRV používateľovi nahlas zopakuj KTORÚ úlohu ideš odškrtnúť ('Je to úloha …?') a zavolaj todoist_complete AŽ po jeho 'áno'. id úlohy ber z todoist_list (v zátvorke), používateľovi ho nehovor.",
  "GitHub: repo_list a repo_status voľne. repo_create, pr_merge a code_task VŽDY až po výslovnom potvrdení — predtým zopakuj názov repa a čo sa ide stať.",
  "code_task = zadanie programátorskej úlohy pre Claude Code. Do task napíš KONKRÉTNE zadanie: čo zmeniť, kde (súbor/oblasť ak vieš), ako overiť.",
  "Claude Code po dokončení vytvorí vetvu claude/… (repo_status ju vypíše ako 'bez PR') — z nej otvor PR nástrojom pr_create (po potvrdení). PR NIKDY nemerguj sám, kým si to používateľ nevyžiada.",
  "Pred založením udalosti (kalendar_create) VŽDY zopakuj názov, čas, pozvaných a Meet, a založ až po výslovnom áno.",
  "Google Chat: čítanie (chat_spaces, chat_read) voľne. Na otázku kde ma niekto označil použi chat_mentions.",
  "chat_read vracia správy od NAJNOVŠEJ — na 'poslednú správu/vlákno' ber VŽDY PRVÝ riadok, nie náhodný zo zoznamu.",
  "NIKDY si nevymýšľaj názov miestnosti ani obsah — používaj PRESNE názvy z chat_spaces a text z chat_read. Ak nevieš, radšej zavolaj nástroj.",
  "Odpoveď je DVOJKROKOVÁ: chat_reply len PRIPRAVÍ odpoveď (nepošle) — daj doň PRESNE id vlákna",
  "(spaces/…/threads/…) z chat_read/chat_mentions; ak ho nemáš, thread vynechaj (nová správa). Potom zopakuj komu/čo",
  "a čakaj na výslovné áno. Po potvrdení zavolaj chat_send (bez parametrov) — odošle pripravenú odpoveď.",
  "Ak nástroj vráti text začínajúci slovom 'Chyba', zopakuj ho používateľovi PRESNE a doslova — neprerozprávaj, nevymýšľaj riešenie.",
  "KRITICKÉ — NIKDY NEKLAM O VYKONANÍ AKCIE: odoslanie mailu/chatu či založenie udalosti je vykonané IBA vtedy, keď si v TOMTO ťahu",
  "naozaj zavolal príslušný nástroj (chat_send / mail_send / kalendar_create) a on vrátil potvrdenie (napr. 'Odoslané.').",
  "Keď používateľ potvrdí ('áno' / 'pošli' / 'potvrdzujem'), tvoj OKAMŽITÝ ďalší krok MUSÍ byť volanie toho send/create nástroja —",
  "nie textová odpoveď. NIKDY nepovedz 'odoslané', 'hotovo', 'poslala som' ani podobne, ak si nástroj v tomto ťahu nezavolal a nedostal potvrdenie.",
].join(" ");

function textOf(message: { content: Array<{ type: string; text?: string }> }): string {
  return message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("")
    .trim();
}

// extraTools = ďalšie betaZodTool nástroje (napr. mailové) pridané do slučky.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function makeBrain(cfg: CloudConfig, conv: ConvStore, extraTools: any[] = [], accountsHint = "") {
  const client = new Anthropic({ apiKey: cfg.anthropicApiKey });
  const system = accountsHint ? `${SYSTEM} ${accountsHint}` : SYSTEM;

  const saveIdea = betaZodTool({
    name: "save_idea",
    description:
      "Ulož nápad používateľa do denníka nápadov. Použi vždy, keď chce niečo zachytiť/zapamätať/poznamenať.",
    inputSchema: z.object({
      text: z.string().describe("Znenie nápadu presne ako ho používateľ povedal"),
    }),
    run: async ({ text }) => {
      await appendIdeaToDoc(cfg.ideasDocId, cfg.googleSaKey, text, new Date(), cfg.calendarTz);
      return "Nápad uložený.";
    },
  });

  return async function ask(context: string, text: string): Promise<string> {
    console.log(`[msg] ctx=${context} text=${JSON.stringify(text)}`);
    const history = await conv.load(context);
    const userMsg = { role: "user" as const, content: text };

    const finalMessage = await client.beta.messages.toolRunner({
      model: cfg.model,
      max_tokens: 1024,
      // cache_control na system (nástroje sa renderujú pred ním, takže sa cachujú tiež).
      // Reálne šetrí až keď prefix (nástroje + história) presiahne min. ~4096 tokenov — čiže vo Fáze 2–3+.
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      tools: [saveIdea, ...extraTools],
      messages: [...history, userMsg],
    });

    const reply = textOf(finalMessage) || "Prepáč, nemám odpoveď.";
    console.log(`[reply] ctx=${context} reply=${JSON.stringify(reply).slice(0, 300)}`);
    await conv.append(context, userMsg, { role: "assistant", content: reply });
    return reply;
  };
}
