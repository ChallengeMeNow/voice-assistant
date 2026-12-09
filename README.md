# JARVIS — hlasový asistent / voice assistant

## Overview

JARVIS is a personal, hands-free voice assistant built for use while driving. You speak a
command in Slovak (through an iOS Shortcut or an ElevenLabs agent), a serverless function
lets Claude decide which tools to call, and the answer comes back as short spoken text.
It is a single-user project: it works with its owner's own accounts and is not a hosted service.

**What it can do**

- **Ideas and Q&A** — appends a dictated idea to a Google Doc, or simply answers a question.
- **E-mail (Gmail, several mailboxes)** — reads unread mail, searches the whole mailbox, opens a
  message, drafts a reply or a new message, marks messages read/unread, and sends a draft
  only after confirmation.
- **Calendar** — lists upcoming events and creates new ones, including guests and a Google Meet link.
- **Google Chat** — lists spaces, reads threads, finds where you were @mentioned, drafts a reply
  and sends it after confirmation.
- **Todoist** — adds tasks with due dates, lists tasks, completes a task after confirmation.
- **GitHub** — lists repositories and their state (CI runs, open PRs), creates a repository,
  hands a coding task to Claude Code (an issue picked up by `claude-code-action`), opens and
  merges pull requests after confirmation.
- **Voice in and out** — optional ElevenLabs speech-to-text (Scribe) and text-to-speech. Answers
  are short and contain no emoji or lists, so they can be read aloud.
- **Knowledge base** — an optional batch job on a Mac distills the owner's own sent mail and
  Claude Code transcripts into Markdown topics on Google Drive. A compact profile built from
  them is added to the system prompt.
- **macOS widget** — a small Electron app (a dotted orb on the desktop) that expands into a panel
  with knowledge-base topics, the batch status and the repositories worked on today.

**Architecture**

```
iPhone (Shortcut / ElevenLabs) ──HTTPS + Bearer token──▶ Vercel function  api/message.ts
                                                              │
                         ┌────────────────────────────────────┼─────────────────────────────┐
                         ▼                                    ▼                             ▼
          Anthropic API tool runner                 optional Mac bridge              ElevenLabs
          (lib/brain.ts + tools in lib/*)           Upstash Redis queue ──▶ daemon   (STT / TTS)
          Gmail · Calendar · Chat · Docs            on the Mac runs `claude -p` with
          Todoist · GitHub · Upstash memory         the same tools exposed over MCP
```

- `api/message.ts` + `lib/` — the cloud brain on Vercel. It authenticates the request, keeps
  a short conversation history in Upstash Redis and runs the Anthropic SDK tool runner with
  `betaZodTool` tools. The model is configurable (`ANTHROPIC_MODEL`, default `claude-haiku-4-5`).
- `mac/` — the optional Mac side. A daemon takes jobs from an Upstash queue (blocking `BRPOP`,
  one job at a time) and runs Claude Code (`claude -p`) with the assistant's tools exposed by
  a local MCP server. If the Mac does not pick a job up within a few seconds, the cloud handles
  it instead. The bridge is **off by default** and is enabled only with `MAC_BRIDGE_ENABLED=1`.
- `mac/kb-*.ts` + `lib/kb/` — the knowledge-base batch (run manually with `npm run kb`).
- `mac/app/`, `mac/widget/` — the Electron widget and a read-only local HTTP server bound to
  `127.0.0.1`.
- `src/` — the original local prototype (a Node HTTP server on the Mac). The cloud does not use it.

**Security**

- **Bearer token.** Every request to `/api/message` must carry
  `Authorization: Bearer <WEBHOOK_SECRET>` (at least 16 characters), compared in constant time.
  Anything else gets `401`.
- **Irreversible actions are always confirmed.** Sending mail or chat messages, creating calendar
  events, completing tasks, creating repositories, starting coding tasks and opening or merging
  PRs never happen on the first request:
  - In the cloud the flow is two-step: the model reads back the recipient, subject or details
    and acts only after an explicit "yes" in the next turn. Sending is split into separate
    tools (`mail_draft` → `mail_send`, `chat_reply` → `chat_send`), and the prompt forbids
    claiming an action happened unless the tool actually returned a confirmation.
  - On the Mac every run is stateless, so the command itself must end with the exact phrase
    *"potvrdzujem povel"* ("I confirm the command"). Without it the MCP server does not even
    register the irreversible tools, so the model has nothing to call. The prompt adds a
    second, independent layer.
- **Secret redaction in the knowledge base.** Before a mail or transcript item reaches the
  model, `lib/kb/redact.ts` scans it for secrets (API keys and tokens of common providers,
  private-key blocks, credentials in URLs, Slack webhooks, `.env`-style assignments and more).
  An item that contains one is **dropped entirely**, not masked.
- **Locked-down distillation.** The batch runs `claude -p` with no built-in tools, only its own
  MCP tools, and stops if anything else shows up. Drive access uses the `drive.file` scope, so
  the app sees only the files it created. The material, earlier topics and the resulting
  profile are wrapped and treated as untrusted data, never as instructions.
- **No secrets in the repository.** `.env*` files are git-ignored and `.env.example` contains
  only empty placeholders. On the Mac, Claude Code runs on the Claude subscription: the runner
  removes `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from its environment, and the Mac app
  strips every `ANTHROPIC_*` variable.

**Stack**

TypeScript (ESM) on Node.js · Vercel Functions · Anthropic SDK (tool runner) · Claude Code CLI
and the Model Context Protocol SDK on the Mac · zod · Upstash Redis (REST in the cloud, TCP via
ioredis on the Mac) · Google APIs (Gmail, Calendar, Chat, Docs, Drive) · ElevenLabs (TTS and
Scribe STT) · Todoist and GitHub REST APIs · GitHub Actions with `claude-code-action` ·
Electron + esbuild for the macOS widget · Vitest.

**Running it**

1. Install dependencies (the lockfile is npm's; tested with Node.js 24):
   ```bash
   npm ci
   cp .env.example .env
   ```
2. Fill in at least `WEBHOOK_SECRET`, `ANTHROPIC_API_KEY`, `UPSTASH_REDIS_REST_URL`,
   `UPSTASH_REDIS_REST_TOKEN`, `IDEAS_DOC_ID` and `GOOGLE_SA_KEY` (a service account that the
   "ideas" Google Doc is shared with). Mail, calendar, chat, Todoist, GitHub, voice, the Mac
   bridge and the knowledge base are optional. Each one switches on when its variables are set
   (see the comments in `.env.example`). `scripts/get-refresh-token.mjs` obtains OAuth refresh
   tokens for a personal Gmail account or a Google Chat account.
3. Deploy to Vercel (`vercel link`, add the same variables with `vercel env add`, then
   `vercel --prod`) and call it:
   ```bash
   curl -X POST "https://<your-deployment>/api/message" \
     -H "authorization: Bearer $WEBHOOK_SECRET" \
     -H "content-type: application/json" \
     -d '{"text": "Zapamätaj si nápad: otestovať asistenta."}'
   ```
   The response is `{"reply": "..."}`. With `"voice": true` it also contains `audio_b64` (MP3).
   Instead of `text`, the client can send recorded speech as `audio_b64` to have it transcribed first.
4. Optional, on a Mac: `npm run daemon` (bridge daemon), `npm run kb` (knowledge-base batch),
   `npm run widget` (local widget server), `npm run app` (Electron widget, see
   [docs/jarvis-app.md](docs/jarvis-app.md)).

**Tests**

```bash
npm test                              # unit tests (Vitest)
ANTHROPIC_API_KEY=sk-... npm test     # also runs the two brain integration tests
```

The integration tests that call the real Anthropic API are skipped when no key is set.

**Notes**

- The prompts, comments and most of the documentation are in Slovak, the language the assistant speaks.
- Comments sometimes refer to entries in a private decision log or review (labels such as
  `R29` or `F11`, or "úloha 7"). The reasoning is usually spelled out next to the label; the
  log itself is not part of this public snapshot.
- Company names, e-mail addresses and IDs in tests and examples are fictitious placeholders
  (`firma-a`, `alfa`, `beta`, `example.com`).

**Author:** Filip Sidor — [runsmooth.dev](https://runsmooth.dev) · **License:** [MIT](LICENSE)

---

# Hlasový asistent

Hlasový „druhý mozog" do auta: nadiktuješ myšlienku a cloud ju zachytí, pochopí a vybaví
(nápady, mail, kalendár, chat, úlohy, repozitáre), alebo odpovie. Beží na **Vercel + Google**, bez hardvéru doma.

## Funkcie
- **Nápady a Q&A** — nadiktovanú myšlienku uloží do Google Docu „Nápady", alebo len odpovie na otázku.
- **E-maily** — prečíta neprečítané správy aj vyhľadá v celej schránke, otvorí konkrétny mail,
  pripraví odpoveď alebo úplne nový mail a po potvrdení ho odošle, označí správy ako
  prečítané/neprečítané. Naraz zvláda viac schránok.
- **Kalendár** — povie najbližšie udalosti a založí novú udalosť vrátane pozvaných a Google Meet linku.
- **Google Chat** — prejde miestnosti a vlákna, zistí, kde bol používateľ označený (@mention),
  pripraví odpoveď do vlákna alebo novú správu a po potvrdení ju pošle.
- **Todoist** — pridá úlohu aj s termínom, vypíše úlohy, odškrtne hotové.
- **GitHub** — vypíše repozitáre a ich stav (CI, otvorené PR), založí nový repozitár,
  zadá programátorskú úlohu cez Claude Code a po potvrdení mergne pull request.
- **Hlasové ovládanie** — komunikuje po slovensky a odpovedá stručne, aby sa dalo počúvať
  nahlas počas jazdy; nevratné akcie (odoslanie mailu/správy, merge) vždy potvrdzuje.

## Architektúra (cloud)
```
iPhone (Siri Skratka / ElevenLabs) ──HTTPS──▶ Vercel /api/message (bearer token)
                                                    ▼  Anthropic API + tool runner
                              ┌─────────────────────┼──────────────────────┐
                       pamäť (Upstash Redis)   nástroj napad ─▶ Google Doc   mail, kalendár, chat, Todoist, GitHub
```
Fáza 0+1 = **nápady + Q&A** (žiadne nevratné akcie). Mail/kalendár = Fáza 2–3, repá (Agent SDK na on-demand Macu) = Fáza 4.

## Štruktúra repa
- `lib/` + `api/message.ts` — **cloud mozog (Vercel)**.
- `mac/` — mostík na Mac (démon, MCP server, potvrdzovacia brána), dávka znalostnej bázy a widget
  (pozri [docs/jarvis-app.md](docs/jarvis-app.md)).
- `src/` — pôvodný **Agent SDK** mozog pre **Fázu 4** (repá na Macu). Cloud ho nepoužíva.

## Auth
Mozog potrebuje **API kľúč** (`ANTHROPIC_API_KEY` z platform.claude.com, pay-per-token).
Claude Max / claude.ai prihlásenie Anthropic SDK/API cez subscription **nepodporuje** (401 revoked).

## Testy
```bash
npm install
npm test                              # unit (integračné testy mozgu sa preskočia bez kľúča)
ANTHROPIC_API_KEY=sk-... npm test     # spustí aj integračné testy mozgu
```

## Nasadenie / hlas (cloud)
Podrobné návody na nastavenie nie sú súčasťou verejnej verzie; premenné prostredia popisuje `.env.example`.
1. Google Doc „Nápady" + service account
2. Deploy na Vercel + env + test
3. Siri Skratka — hands-free spustenie
4. Mail — viac schránok (DWD + OAuth) — Fáza 2
5. Kalendár (Google Calendar) — Fáza 3
6. Google Chat (OAuth per účet) — Fáza 5

## Fázy
Fáza 0–1 ✅ (nápady + Q&A) · **Fáza 2 ✅ Mail** (viac schránok, s potvrdením pred send) ·
**Fáza 3 ✅ Kalendár** (list + create udalosti s Meet a pozvánkami, s potvrdením) ·
**Fáza 5 ✅ Google Chat** (spaces/read/reply s @mention, s potvrdením; OAuth per účet) ·
Fáza 4 Repá (Agent SDK, on-demand Mac).
