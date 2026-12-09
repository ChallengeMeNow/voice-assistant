// Hláška o chybe, ktorá smie ísť na obrazovku. Text výnimky nesmie: pri pokazenom GOOGLE_SA_KEY
// vloží `JSON.parse` do SyntaxError úryvok vstupu — teda kus privátneho kľúča. Zobrazí sa len
// meno výnimky (SyntaxError, Error, …), prípadne číselný kód, a text výnimky iba ak má presne tvar
// OAuth kódu: malé písmená oddelené podčiarkovníkmi („unauthorized_client", „invalid_grant").
// Je to tvarová podmienka, nie zoznam: kus kľúča (base64 s veľkými písmenami a číslicami) ani
// token typu ghp_… ňou neprejde, ale jednoslovný text z malých písmen s podčiarkovníkmi by prešiel.
// Plná výnimka ide do konzoly appky, nie do okna.
const KOD = /^[a-z]+(_[a-z]+)+$/;

export function safeErrorLabel(e: unknown): string {
  if (!(e instanceof Error)) return "neznáma chyba";
  if (KOD.test(e.message)) return e.message;
  const code = (e as { code?: unknown }).code;
  const name = e.name || "Error";
  return typeof code === "number" || (typeof code === "string" && /^\d{3}$/.test(code)) ? `${name} ${code}` : name;
}
