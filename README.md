# cf_ai_study_buddy

**Study Buddy** is an AI tutor that remembers you. Chat (or speak) with it about anything you're learning. As you go, it builds long-term memory about your goals, background, strengths and weak spots. When you're done, **Wrap up session** runs a durable multi-step Workflow that writes a recap of the session and a 5-question quiz. Questions you miss become memories, and the tutor revisits them in later sessions.

Built entirely on Cloudflare:

| Requirement | How it's met |
| --- | --- |
| **LLM** | **Llama 3.3 70B** (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on **Workers AI**. It streams chat replies token by token and uses JSON-schema mode for structured output (memory extraction, recap, concepts, quiz). |
| **Workflow / coordination** | **Cloudflare Workflows** (`StudySessionWorkflow`) runs a 4-step durable pipeline with per-step retries. The **Agents SDK** `Agent` (a **Durable Object**) coordinates everything: it streams chat, schedules background memory extraction with `this.schedule()`, starts and tracks the Workflow, and receives its progress callbacks. |
| **User input (chat or voice)** | A chat UI served by **Workers Static Assets** (the Workers successor to Pages). It talks to the Agent over a WebSocket. **Voice input** uses the browser's Web Speech API (mic button). |
| **Memory / state** | Each learner gets their own Agent instance. **Short-term memory** is the transcript in the Durable Object's embedded **SQLite**. **Long-term memory** (learner facts, recaps, quizzes, workflow progress) is Agent **state**, which is persisted and synced live to every open tab. |

## Architecture

```
 Browser (Vite + TypeScript, Workers Static Assets)
   │  WebSocket: RPC calls, token streaming, live state sync (agents/client)
   ▼
 Worker ── routeAgentRequest() ──► StudyBuddy Agent (Durable Object, one per learner)
                                     ├─ SQLite: messages (chat transcript)
                                     ├─ state: memories, recaps, quizzes, workflow progress
                                     ├─ chat() ─────────────► Workers AI: Llama 3.3 (streaming)
                                     ├─ schedule(0, "extractMemories") ─► Llama 3.3 (JSON mode)
                                     └─ runWorkflow() ──► StudySessionWorkflow (Cloudflare Workflows)
                                                            1. summarize-session  ─► Llama 3.3
                                                            2. extract-concepts   ─► Llama 3.3
                                                            3. generate-quiz      ─► Llama 3.3
                                                            4. save-to-agent      ─► Agent RPC
                                                         reportProgress() ─► Agent ─► UI progress bar
```

### Request flow

1. **Chat.** The browser calls the streaming method `chat(text)`. The Agent saves the message to SQLite and builds a prompt: a system prompt that includes the learner's long-term memories and last recap, plus the last 20 messages. It then streams Llama 3.3's reply back token by token and saves the reply.
2. **Memory.** After each reply, the Agent schedules `extractMemories` as a durable scheduled task, off the hot path. Llama 3.3 in JSON-schema mode decides whether the exchange revealed anything durable about the learner (a goal, fact, preference, strength or weakness). New items are de-duplicated and written to state, and the sidebar updates live.
3. **Wrap up.** `wrapUpSession()` collects the messages since the last recap and starts `StudySessionWorkflow`. Each LLM step validates its output and throws if the output is malformed, so Workflows retries only that step with exponential backoff. Earlier steps' results are kept. Progress is reported back to the Agent and shown as a progress bar.
4. **Quiz.** The quiz is graded on the server (`submitQuiz`). The concepts behind missed questions are stored as `weakness` memories, so the tutor brings them up next time.

### Project layout

```
src/
  server/
    index.ts      Worker entry: routes /agents/* to the Agent, exports the DO + Workflow classes
    agent.ts      StudyBuddy Agent: chat, memory, quiz grading, Workflow coordination
    workflow.ts   StudySessionWorkflow: summarize → concepts → quiz → save
    llm.ts        Workers AI helpers: SSE token streaming + JSON-schema completions
    prompts.ts    Every system prompt and JSON schema, in one place
  client/
    main.ts       UI logic: AgentClient connection, streaming, memory/recaps panels, quiz, voice
    markdown.ts   Small HTML-escaping Markdown renderer for replies
    styles.css    Light/dark responsive styles
  shared.ts       Types shared by client and server
index.html        App shell
wrangler.jsonc    Bindings: AI, Durable Object, Workflow, static assets
```

## Running it

### Prerequisites

- Node.js 20 or newer
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up). Workers AI always runs on Cloudflare's network, so you need to be logged in even for local development.

### Local development

```bash
git clone <this-repo-url> cf_ai_study_buddy
cd cf_ai_study_buddy
npm install
npx wrangler login        # one-time: opens a browser to authorize wrangler
npm run dev
```

Open the URL Vite prints (usually http://localhost:5173). The Worker, Durable Object and Workflow all run locally in `workerd`. Only the Workers AI calls go to Cloudflare. Workers AI usage counts against your account's free daily allocation.

### Deploy

```bash
npm run deploy
```

This builds the frontend and Worker and deploys both with `wrangler deploy`. Wrangler prints your `*.workers.dev` URL.

### Other scripts

```bash
npm run typecheck   # type-check server and client (separate tsconfigs: Workers vs DOM types)
npm run types       # regenerate worker-configuration.d.ts after editing wrangler.jsonc
npm run build       # production build into dist/
```

## Trying it out

1. Click a suggestion or type something like *"I'm Sam, I'm prepping for a data structures interview. Teach me how hash maps handle collisions."*
2. Watch the **Memory** tab: within a second or two it records your name and goal.
3. Answer the tutor's check question, then ask a follow-up or two.
4. Click **Wrap up session**. The progress bar steps through *summarize → concepts → quiz → save*, then the quiz opens.
5. Get a question wrong on purpose. A "To review" memory appears.
6. Reload the page, or open it in a second tab. Everything persists and stays in sync. Ask *"what should I review?"* and the tutor uses those memories.

## Design notes

- **Why both an Agent and a Workflow?** Chat needs low latency and a live connection, which suits the Agent. The recap is a multi-step LLM pipeline where any call can fail or return malformed JSON. Running it in Workflows gives each step its own retry policy and checkpointing, so a failure in step 3 doesn't redo steps 1 and 2, and the user's chat is never blocked.
- **Memory scope.** Memories describe the *learner*, not the subject matter. This keeps the system prompt small and focused. Memory is capped (40 items, newest first), de-duplicated, and editable: users can delete any memory from the sidebar.
- **Identity.** For simplicity, each browser gets a random learner id (in `localStorage`) that names its Agent instance. A production version would put authentication in front of `/agents/*` and derive the instance name from the authenticated user.
- **Safety.** Model output is HTML-escaped before Markdown rendering. Inputs are length-capped. The quiz is graded on the server, so answers can't be tampered with in the client.
