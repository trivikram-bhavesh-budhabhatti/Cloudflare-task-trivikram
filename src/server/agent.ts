import { Agent, callable, type StreamingResponse } from "agents";
import {
  INITIAL_STATE,
  type ChatMessage,
  type Memory,
  type MemoryKind,
  type Quiz,
  type QuizResult,
  type Role,
  type SessionRecap,
  type StudyState,
  type WorkflowProgress
} from "../shared";
import { completeJSON, streamChat, type LlmMessage } from "./llm";
import {
  MEMORY_SCHEMA,
  MEMORY_SYSTEM_PROMPT,
  formatTranscript,
  memoryUserPrompt,
  tutorSystemPrompt
} from "./prompts";
import type { RecapParams } from "./workflow";

const HISTORY_FOR_PROMPT = 20; // messages of short-term context sent to the LLM
const MAX_MEMORIES = 40;
const MAX_RECAPS = 10;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TRANSCRIPT_CHARS = 16000;

type MessageRow = { id: string; role: string; content: string; created_at: number };
type MemoryPayload = { userText: string; assistantText: string };

/**
 * One StudyBuddy instance (a SQLite-backed Durable Object) exists per learner.
 *  - Short-term memory: the chat transcript, in the DO's SQLite database.
 *  - Long-term memory: facts about the learner, recaps and quizzes, in Agent
 *    state, which is persisted and pushed live to every connected browser.
 *  - Coordination: streams chat replies, schedules background memory extraction,
 *    and starts and tracks the recap Workflow.
 */
export class StudyBuddy extends Agent<Env, StudyState> {
  initialState: StudyState = INITIAL_STATE;

  async onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`;
  }

  // ---------------------------------------------------------------- chat

  @callable({ description: "Return the stored chat transcript" })
  getHistory(): ChatMessage[] {
    return this.sql<MessageRow>`SELECT * FROM messages ORDER BY created_at ASC`.map(toMessage);
  }

  @callable({ streaming: true, description: "Send a message and stream the tutor's reply" })
  async chat(stream: StreamingResponse, text: string) {
    const content = String(text ?? "").trim().slice(0, MAX_MESSAGE_CHARS);
    if (!content) {
      stream.error("Message is empty");
      return;
    }

    this.saveMessage("user", content);
    const history = this.sql<MessageRow>`
      SELECT * FROM (SELECT * FROM messages ORDER BY created_at DESC LIMIT ${HISTORY_FOR_PROMPT})
      ORDER BY created_at ASC`;

    const messages: LlmMessage[] = [
      { role: "system", content: tutorSystemPrompt(this.state) },
      ...history.map((m) => ({ role: m.role as Role, content: m.content }))
    ];

    let reply = "";
    try {
      for await (const token of streamChat(this.env.AI, messages)) {
        reply += token;
        stream.send(token);
      }
    } catch (err) {
      console.error("chat stream failed", err);
      stream.error("The model is unavailable right now. Please try again.");
      return;
    }

    reply = reply.trim() || "Sorry, I couldn't come up with a reply. Could you rephrase that?";
    const saved = this.saveMessage("assistant", reply);
    stream.end(saved);

    // Update long-term memory off the hot path. schedule() is durable, so this
    // still runs if the browser disconnects right after the reply.
    await this.schedule<MemoryPayload>(0, "extractMemories", {
      userText: content,
      assistantText: reply
    });
  }

  /** Scheduled task: ask the LLM whether the last exchange revealed anything worth remembering. */
  async extractMemories(payload: MemoryPayload) {
    type Extracted = {
      learner_name?: string | null;
      memories?: { kind: MemoryKind; text: string }[];
    };
    let extracted: Extracted;
    try {
      extracted = await completeJSON<Extracted>(
        this.env.AI,
        MEMORY_SYSTEM_PROMPT,
        memoryUserPrompt(this.state.memories, payload.userText, payload.assistantText),
        MEMORY_SCHEMA,
        { maxTokens: 400 }
      );
    } catch (err) {
      console.warn("memory extraction skipped", err);
      return;
    }

    const fresh = (extracted.memories ?? [])
      .filter((m) => isMemoryKind(m?.kind) && typeof m.text === "string" && m.text.trim())
      .map((m) => ({ kind: m.kind, text: m.text.trim().slice(0, 200) }));
    this.addMemories(fresh);

    const name = extracted.learner_name?.trim();
    if (name && name.length <= 40 && name !== this.state.learnerName) {
      this.setState({ ...this.state, learnerName: name });
    }
  }

  // ---------------------------------------------------------------- memory

  @callable({ description: "Delete one long-term memory" })
  forgetMemory(id: string) {
    this.setState({ ...this.state, memories: this.state.memories.filter((m) => m.id !== id) });
  }

  @callable({ description: "Erase the transcript, memories, recaps and quizzes" })
  resetEverything() {
    this.sql`DELETE FROM messages`;
    this.setState({ ...INITIAL_STATE });
  }

  // ---------------------------------------------------------------- recap workflow

  @callable({ description: "Start the Workflow that turns this session into a recap and quiz" })
  async wrapUpSession(): Promise<string> {
    if (this.state.workflow?.status === "running") {
      throw new Error("A recap is already being generated.");
    }

    const since = this.state.lastRecapAt;
    const messages = this.sql<MessageRow>`
      SELECT * FROM messages WHERE created_at > ${since} ORDER BY created_at ASC`.map(toMessage);
    if (messages.filter((m) => m.role === "user").length < 1 || messages.length < 2) {
      throw new Error("Chat for a bit first. There's nothing new to recap yet.");
    }

    // Keep the most recent part of a very long session.
    let transcript = formatTranscript(messages);
    if (transcript.length > MAX_TRANSCRIPT_CHARS) transcript = transcript.slice(-MAX_TRANSCRIPT_CHARS);

    const workflowId = crypto.randomUUID();
    // Publish "running" before starting so the UI can't miss early progress events.
    this.setWorkflow({
      id: workflowId,
      status: "running",
      step: "queued",
      message: "Starting your recap…",
      percent: 0.02
    });

    try {
      await this.runWorkflow<RecapParams>(
        "STUDY_SESSION_WORKFLOW",
        {
          recapId: crypto.randomUUID(),
          quizId: crypto.randomUUID(),
          transcript,
          coversUntil: messages[messages.length - 1].createdAt
        },
        { id: workflowId }
      );
    } catch (err) {
      this.setWorkflow(null);
      throw err;
    }
    return workflowId;
  }

  /** Called by the Workflow (over RPC) once the recap and quiz are ready. */
  async saveRecap(recap: SessionRecap, quiz: Quiz, coversUntil: number) {
    if (this.state.recaps.some((r) => r.id === recap.id)) return; // idempotent on retry
    this.setState({
      ...this.state,
      recaps: [recap, ...this.state.recaps].slice(0, MAX_RECAPS),
      quizzes: [quiz, ...this.state.quizzes].slice(0, MAX_RECAPS),
      lastRecapAt: Math.max(this.state.lastRecapAt, coversUntil)
    });
  }

  async onWorkflowProgress(_name: string, workflowId: string, progress: unknown) {
    const p = progress as Partial<WorkflowProgress>;
    if (this.state.workflow?.id !== workflowId) return;
    this.setWorkflow({
      ...this.state.workflow,
      step: p.step ?? this.state.workflow.step,
      message: p.message ?? this.state.workflow.message,
      percent: p.percent ?? this.state.workflow.percent
    });
  }

  async onWorkflowComplete(_name: string, workflowId: string) {
    if (this.state.workflow?.id !== workflowId) return;
    this.setWorkflow({
      ...this.state.workflow,
      status: "complete",
      step: "done",
      message: "Recap and quiz are ready.",
      percent: 1
    });
  }

  async onWorkflowError(_name: string, workflowId: string, error: string) {
    console.error("recap workflow failed", workflowId, error);
    if (this.state.workflow?.id !== workflowId) return;
    this.setWorkflow({
      ...this.state.workflow,
      status: "error",
      message: "Couldn't build the recap. Please try again."
    });
  }

  // ---------------------------------------------------------------- quizzes

  @callable({ description: "Grade a quiz and update memory with what to review" })
  submitQuiz(quizId: string, answers: number[]): QuizResult {
    const quiz = this.state.quizzes.find((q) => q.id === quizId);
    if (!quiz) throw new Error("Quiz not found");
    if (quiz.answers) return { quizId, score: quiz.score ?? 0, total: quiz.questions.length };
    if (!Array.isArray(answers) || answers.length !== quiz.questions.length) {
      throw new Error("Answer every question before submitting");
    }

    const score = quiz.questions.reduce((n, q, i) => n + (answers[i] === q.answerIndex ? 1 : 0), 0);
    const missed = [
      ...new Set(quiz.questions.filter((q, i) => answers[i] !== q.answerIndex).map((q) => q.concept))
    ];

    this.setState({
      ...this.state,
      quizzes: this.state.quizzes.map((q) => (q.id === quizId ? { ...q, answers, score } : q))
    });
    // Close the loop: quiz mistakes become memories the tutor will revisit.
    this.addMemories(missed.map((c) => ({ kind: "weakness" as const, text: `Needs to review: ${c}` })));

    return { quizId, score, total: quiz.questions.length };
  }

  // ---------------------------------------------------------------- helpers

  private saveMessage(role: Role, content: string): ChatMessage {
    const message: ChatMessage = { id: crypto.randomUUID(), role, content, createdAt: Date.now() };
    this.sql`INSERT INTO messages (id, role, content, created_at)
      VALUES (${message.id}, ${role}, ${content}, ${message.createdAt})`;
    return message;
  }

  private addMemories(items: { kind: MemoryKind; text: string }[]) {
    const seen = new Set(this.state.memories.map((m) => normalize(m.text)));
    const added: Memory[] = [];
    for (const item of items) {
      const key = normalize(item.text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      added.push({ id: crypto.randomUUID(), kind: item.kind, text: item.text, createdAt: Date.now() });
    }
    if (!added.length) return;
    this.setState({
      ...this.state,
      memories: [...added, ...this.state.memories].slice(0, MAX_MEMORIES)
    });
  }

  private setWorkflow(workflow: WorkflowProgress | null) {
    this.setState({ ...this.state, workflow });
  }
}

const MEMORY_KINDS: MemoryKind[] = ["goal", "fact", "preference", "strength", "weakness"];
const isMemoryKind = (k: unknown): k is MemoryKind => MEMORY_KINDS.includes(k as MemoryKind);
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
const toMessage = (r: MessageRow): ChatMessage => ({
  id: r.id,
  role: r.role as Role,
  content: r.content,
  createdAt: r.created_at
});
