/**
 * Bezstavové potvrdenie nevratných akcií na Macu (každý `claude -p` je čistá session).
 *
 * Dve nezávislé vrstvy, zlyhanie vyžaduje, aby padli OBE:
 *  1. prompt (mac/system-prompt.ts) hovorí modelu, kedy je povel potvrdený;
 *  2. brána (tento súbor + buildToolset): pri NEpotvrdenom povele sa nevratné nástroje
 *     MCP serveru vôbec nezaregistrujú, takže ich model nemá čím zavolať. Tým sa zavrie aj
 *     delegácia (code_task zakladá issue pre agenta v CI, ktorý Bash má a prompt ho nedosiahne).
 *
 * Potvrdenie sú POSLEDNÉ SLOVÁ povelu, presne jedna z fráz nižšie, bez ohľadu na interpunkciu.
 * Samotné 'potvrdzujem' potvrdením nie je. Gate je hrubý; pri nejasnosti rozhoduje druhá vrstva
 * (prompt odmietne a nahlas povie presnú frázu).
 */

/** Nástroje s vonkajším dôsledkom (alebo pripravujúce koncept, ktorý by chat_send neskôr odoslal). */
export const GATED_TOOLS = [
  "mail_send",
  "chat_reply",
  "chat_send",
  "pr_merge",
  "todoist_complete",
  "kalendar_create",
  // Aj cloudový SYSTEM ich viaže na potvrdenie, preto ostávajú chránené aj tu.
  "repo_create",
  "code_task",
  "pr_create",
] as const;

/**
 * Jediná prijímaná potvrdzovacia fráza (zobrazená modelu aj používateľovi). Samotné 'potvrdzujem'
 * je bežné slovo v obchodnom maili, ale 'potvrdzujem odoslanie' (faktúry, zásielky) a
 * 'potvrdzujem akciu' tiež, preto zostáva iba 'potvrdzujem povel'.
 */
export const CONFIRM_FORMS = ["potvrdzujem povel"] as const;

/** Premenná, ktorou runner hovorí MCP serveru, že povel bol potvrdený ('1'). Chýba = nepotvrdené. */
export const CONFIRMED_ENV = "ASISTENT_POTVRDENE";

function normalize(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

// Medzi slovami frázy sa tolerujú interpunkcia a medzery ('Potvrdzujem. Povel.' z diktovania).
const FORM_PATTERNS = CONFIRM_FORMS.map((f) => normalize(f).replace(/ /g, "[^a-z0-9]+"));
// Za frázou smie nasledovať ľubovoľná interpunkcia a zdvorilostný chvost.
const POLITE = "(?:[^a-z0-9]+(?:dakujem|prosim|vdaka))*";
// Forma musí byť POSLEDNÝMI slovami povelu; predchádzajúca interpunkcia sa nevyžaduje (diktovanie
// na iPhone čiarku pred 'potvrdzujem' nedodá). Hranica slova: nesmie byť súčasťou iného slova.
const TAIL = new RegExp(`(?:^|[^a-z0-9])(?:${FORM_PATTERNS.join("|")})${POLITE}[^a-z0-9]*$`);

export function hasConfirmation(commandText: string): boolean {
  return TAIL.test(normalize(commandText));
}

/** Brána z env: iba presné '1' je potvrdené ('true', '01', ' 1', '0' aj chýbajúca premenná nie). */
export function confirmedFromEnv(env: NodeJS.ProcessEnv): boolean {
  return env[CONFIRMED_ENV] === "1";
}
