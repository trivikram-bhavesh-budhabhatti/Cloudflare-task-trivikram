# AI prompts used

This project was built with AI-assisted coding (Claude Code, model Claude Opus 5.5), as the assignment encourages. This file has two parts:

1. **Development prompts**: what I asked the coding assistant, and what it did in response.
2. **Runtime prompts**: the prompts the app itself sends to Llama 3.3. The source of truth is [`src/server/prompts.ts`](src/server/prompts.ts).

---

## 1. Development prompts

### Prompt 1

> We plan to fast track candidates who complete an assignment to build a type of AI-powered application on Cloudflare. An AI-powered application should include the following components:
> LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice
> Workflow / coordination (recommend using Workflows, Workers or Durable Objects)
> User input via chat or voice (recommend using Pages or Realtime)
> Memory or state
> Find additional documentation here.
> Note: AI-assisted coding is encouraged, but you have to submit prompt history.
>
> help with this
> https://agents.cloudflare.com

**What the assistant did:**

- Proposed the app concept: a tutor that remembers the learner, plus a durable "wrap up session" pipeline that produces a recap and a quiz. Quiz mistakes feed back into memory.
- Installed `agents@0.34.1`, `wrangler`, `vite` and `@cloudflare/vite-plugin`. Read the Agents SDK documentation that ships in `node_modules/agents/docs`, and its type definitions, to confirm the current APIs: `@callable({ streaming: true })`, `this.schedule()`, `runWorkflow()`, `AgentWorkflow`, `step.reportComplete()`, `onWorkflowProgress()` and `AgentClient`.
- Checked the Workers AI type definitions for Llama 3.3's input schema, including `response_format` JSON-schema mode.
- Wrote the Worker, the Agent, the Workflow, the prompts and the vanilla-TypeScript frontend.
- Fixed type errors by splitting `tsconfig` into server (Workers runtime types) and client (DOM types) configs, which conflict when combined.
- Tested end to end in a throwaway copy of the project with a stubbed LLM, because Workers AI needs a logged-in Cloudflare account. A scripted `AgentClient` verified streaming chat, background memory extraction, the 4-step Workflow, the duplicate-recap guard, quiz grading with weakness memories, forget, and reset.
- Took headless-Chrome screenshots of desktop, dark-mode and mobile layouts. Fixed a title that wrapped on phones, a clipped placeholder, and a completed-recap banner that reappeared on reload.
- Wrote this README and PROMPTS.md.

<!--
  Add each further prompt you give an AI assistant below, in the same format.
  The complete raw transcript of the Claude Code session is stored locally at
  ~/.claude/projects/<project>/<session-id>.jsonl if you want to attach it.
-->

---

## 2. Runtime prompts (sent to Llama 3.3 by the app)

All prompts live in [`src/server/prompts.ts`](src/server/prompts.ts). In summary:

| Prompt | Used by | Purpose | Output |
| --- | --- | --- | --- |
| `tutorSystemPrompt(state)` | `StudyBuddy.chat` | Tutor persona. Injects the learner's long-term memories and most recent recap, and sets teaching rules: Socratic check questions, revisit weaknesses, be concise, admit uncertainty. | Streamed Markdown |
| `MEMORY_SYSTEM_PROMPT` | `StudyBuddy.extractMemories` (scheduled after each reply) | Extract only *durable facts about the learner* (goal, fact, preference, strength or weakness) that aren't already remembered. Usually returns nothing. | JSON (`MEMORY_SCHEMA`) |
| `SUMMARY_SYSTEM_PROMPT` | Workflow step `summarize-session` | Session title and a second-person summary. | JSON (`SUMMARY_SCHEMA`) |
| `CONCEPTS_SYSTEM_PROMPT` | Workflow step `extract-concepts` | 3 to 6 quizzable concepts. | JSON (`CONCEPTS_SCHEMA`) |
| `QUIZ_SYSTEM_PROMPT` | Workflow step `generate-quiz` | 5 multiple-choice questions grounded in the transcript. Distractors reflect common misconceptions, and the correct-answer position varies. | JSON (`QUIZ_SCHEMA`) |

### Tutor system prompt (template)

```text
You are Study Buddy, a patient, encouraging tutor who helps one learner master any subject.

## What you remember about this learner
Name: {learnerName}
- [goal] ...
- [weakness] ...

## Their most recent study session
"{title}": {summary}

## How to teach
- Use what you remember: build on their goals, avoid re-explaining their strengths, and revisit anything marked [weakness].
- Explain clearly and concisely. Prefer short paragraphs, bullet points and small concrete examples. Use Markdown, and fenced code blocks for code.
- Teach Socratically when it helps: after explaining something new, end with one short question that checks understanding.
- If the learner answers a check question, tell them plainly whether they're right and why.
- If you don't know something or it's outside what you can verify, say so rather than guessing.
- Keep replies under about 250 words unless the learner asks for depth.
- When the learner seems done with a topic, suggest they press "Wrap up session" to get a recap and a quiz.
```

### Memory extraction prompt

```text
You maintain long-term memory for a tutoring app.
Read the newest exchange between a learner and their tutor, plus what is already remembered.
Extract ONLY durable facts about the LEARNER that will still matter in future sessions:
- goal / fact / preference / strength / weakness
Rules:
- Do NOT store facts about the subject matter itself, only about the learner.
- Do NOT repeat anything already remembered, even if worded differently.
- Each memory is one short sentence in the third person.
- Return an empty list when nothing new and durable was revealed. That is the common case.
- Set learner_name only if the learner explicitly states their name; otherwise null.
```

The recap, concept and quiz prompts are in `prompts.ts` alongside their JSON schemas.
