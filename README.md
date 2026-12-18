# cf_ai_recall

**Recall** is a chat assistant that remembers you, built entirely on Cloudflare.
Tell it about yourself by typing or speaking. After every reply, a background Cloudflare
Workflow picks out the lasting facts (your name, where you live, what you're working on) and saves them.
Later answers use those facts. Every fact sits in a memory panel next to the chat, and you can
delete any one of them, or tell Recall in chat to forget it.

> **Live demo:** https://cf-ai-recall.frankieferreira.workers.dev

## How it meets the assignment

| Component | What Recall uses |
|---|---|
| **LLM** | **Llama 3.3 70B** on Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) for streamed chat replies, for picking out facts (JSON mode) and for summaries. **Whisper large v3 turbo** (`@cf/openai/whisper-large-v3-turbo`) turns voice into text. |
| **Workflow / coordination** | A **Worker** routes requests. A **Durable Object** per session coordinates the chat. A **Workflow** (`MemoryWorkflow`) updates memory off the request path, with each step retried on its own. The Durable Object lets only one Workflow run write at a time. |
| **User input (chat or voice)** | A chat page served from the same Worker with **Workers Static Assets**, connected over a **WebSocket** so replies stream live and every open tab stays in sync. A **mic button** records audio for Whisper. |
| **Memory / state** | Each session's **SQLite-backed Durable Object** stores the messages, the list of facts, a rolling summary of older messages, and the Workflow's progress. |

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI["Chat UI<br/>public/ (HTML, CSS, JS)"]
  end
  subgraph Cloudflare
    W["Worker<br/>src/index.ts"]
    DO[("ChatSession<br/>Durable Object + SQLite<br/>src/session.ts")]
    WF["MemoryWorkflow<br/>src/memory-workflow.ts"]
    AI["Workers AI<br/>Llama 3.3 · Whisper"]
  end
  UI -- "WebSocket /api/ws" --> W --> DO
  UI -- "POST /api/transcribe (audio)" --> W
  W -- "speech to text" --> AI
  DO -- "streamed chat reply" --> AI
  DO -- "start a run after each reply" --> WF
  WF -- "pick out facts (JSON) · summarize" --> AI
  WF -- "RPC: load messages, save facts, save summary, finish" --> DO
  DO -- "tokens + memory updates pushed to every tab" --> UI
```

**One message, end to end**

1. The browser keeps a random session id in `localStorage` and opens a WebSocket to `/api/ws?session=…`.
   The Worker sends it to the `ChatSession` Durable Object for that id (`idFromName`).
2. The Durable Object saves the user's message to SQLite and builds the prompt: a system prompt holding the saved
   facts and the summary of older messages, plus the recent messages. It then streams Llama 3.3's reply to every
   connected tab, token by token, and saves the finished reply.
3. Once the reply is saved, the Durable Object starts a `MemoryWorkflow` run, unless one is already running.
   The run:
   1. **load new messages**: asks the session (over Durable Object RPC) for the messages since the last update and the current facts;
   2. **extract memories**: has Llama 3.3 in JSON mode decide which facts to `add`, `update` or `remove`.
      The answer is checked: unknown ids, duplicates and oversized changes are dropped;
   3. **save memories**: writes the changes in one SQLite transaction and pushes the new list to every tab;
   4. **summarize older messages**: once more than 24 messages are unsummarized, folds the older ones into
      the rolling summary, so prompts stay well inside the model's 24k-token window;
   5. **finish**: hands back control. If more messages arrived during the run, the session starts the next run.
4. The memory panel shows the status live (*Updating memory…*, then *Up to date*), and new facts glow briefly.

**Coordination details**

- **One writer at a time.** The session records the id of the active run before creating the Workflow instance
  (the instance id is the same id). Every RPC the Workflow makes checks that id, so a run made obsolete by
  *Forget everything*, or one that has stalled for more than 10 minutes, can't write anything.
- **Safe retries.** A Workflow can repeat a step, so the save steps are idempotent: the session remembers which
  run it last applied.
- **Failure handling.** If the model keeps failing after its retries, the run reports *Last update failed*
  and the memory position isn't advanced. The next exchange starts a new run that covers both the missed and the
  new messages. A failed summary never fails the run.
- **JSON mode fallback.** If Workers AI answers "JSON Mode couldn't be met", the extraction asks again without
  JSON mode and digs the JSON out of the text instead.
- **Cheap idle connections.** WebSockets use the Durable Object hibernation API. Keep-alive pings are answered by
  `setWebSocketAutoResponse`, so an idle tab never wakes the object.

## Run it locally

**Requirements:** Node.js 22.12 or newer and a Cloudflare account. The free plan includes Workers AI,
Durable Objects with SQLite, and Workflows.

```bash
npm install
```

```bash
npx wrangler login
```

```bash
npm run dev
```

Open http://localhost:8787.

`wrangler dev` runs the Worker, the Durable Object, the Workflow and the static assets on your machine.
**Workers AI always runs on Cloudflare's network**, even during local development, so you need to be logged in.
Model calls count against your account's Workers AI usage. The free daily allocation is plenty to try the app.

## Deploy

```bash
npm run deploy
```

Wrangler creates the Worker, the Durable Object class (migration `v1`) and the Workflow, then prints the
`https://cf-ai-recall.<your-subdomain>.workers.dev` URL.

## Try each component

1. **Chat + LLM:** click *Introduce yourself*. The reply streams in token by token.
2. **Workflow:** watch the memory panel switch to *Updating memory…* and fill with facts. On a narrow screen, open it with the *Memory* button.
   After deploying, you can follow each run step by step in the Workflows section of the Cloudflare dashboard (`cf-ai-recall-memory`),
   or with `npx wrangler workflows instances list cf-ai-recall-memory`.
3. **Memory:** reload the page, or ask *"What do you remember about me?"*. Then say *"Actually I moved to Porto"* and watch the
   fact update in place. Say *"Forget where I live"*, or click × on a fact, to delete it.
4. **Voice:** click the mic, speak, and click it again. Whisper puts the text in the input box so you can check it before sending.
5. **State across tabs:** open a second tab on the same URL. Both show the same conversation, live.
6. **Long conversations:** after about a dozen exchanges, a *Summary of earlier messages* section appears in the panel.
7. **Forget everything** clears the conversation, the facts and the summary for your session.

## Tests

```bash
npm test
```

```bash
npm run check
```

`npm test` runs the unit tests for the pure modules in `src/lib`: SSE stream parsing, tolerant JSON parsing,
checking the model's memory changes, prompt building and base64 encoding. `npm run check` adds the TypeScript
check and a `wrangler deploy --dry-run`.

During development the full flow was also tested under `wrangler dev`, with `env.AI` replaced by a scripted
fake. 35 end-to-end checks passed: streaming to a second tab, extraction, updates and deletions, the JSON-mode
fallback, input checks, summaries, a simulated model outage and recovery, reconnecting, reset, and separate
sessions staying separate. That harness isn't part of this repository.

## Project layout

```
public/                 chat UI (no build step)
  index.html  styles.css  app.js
src/
  index.ts              Worker: static assets, /api/ws, /api/transcribe, /api/health
  session.ts            ChatSession Durable Object: SQLite tables, WebSockets, streaming, coordination, RPC for the Workflow
  memory-workflow.ts    MemoryWorkflow: extract, save, summarize, finish
  ai.ts                 every Workers AI call (models, JSON mode with fallback, Whisper)
  lib/
    prompts.ts          system prompts, the JSON schema for memory changes, history budgeting
    memory.ts           checks and de-duplicates the model's memory changes
    sse.ts              parser for the Workers AI SSE stream
    json.ts             tolerant JSON parsing for model output
    protocol.ts         types shared by the Worker, Durable Object, Workflow and client
    base64.ts
test/lib.test.ts        unit tests
wrangler.jsonc          bindings: AI, Durable Object (SQLite), Workflow, static assets
```

## Limitations and next steps

- **No accounts.** The random session id in `localStorage` is the only key, so anyone who has it can read that
  session. A real product would add authentication, for example Cloudflare Access.
- **No rate limiting.** Next would be the Workers Rate Limiting binding, and AI Gateway for caching, analytics
  and limits on model calls.
- **All facts go into every prompt** (capped at 200). For large memories, storing them in **Vectorize** and
  fetching only the relevant ones would scale better.
- **Voice is press-to-record**, not a real-time conversation. Cloudflare Realtime with streaming speech in and out
  would be the next step.
- The chat page renders only a small, safe subset of Markdown: code, bold and italics.

## AI assistance

This project was built with AI-assisted coding (Claude Code). The prompts used are in [PROMPTS.md](PROMPTS.md).
