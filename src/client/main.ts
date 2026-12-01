import { AgentClient } from "agents/client";
import type { ChatMessage, Memory, Quiz, QuizResult, SessionRecap, StudyState } from "../shared";
import { renderMarkdown } from "./markdown";

// ------------------------------------------------------------------ setup

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const el = {
  messages: $("messages"),
  empty: $("empty"),
  composer: $<HTMLFormElement>("composer"),
  input: $<HTMLTextAreaElement>("input"),
  send: $<HTMLButtonElement>("send"),
  mic: $<HTMLButtonElement>("mic"),
  status: $("status"),
  greeting: $("greeting"),
  wrapUp: $<HTMLButtonElement>("wrapUp"),
  workflow: $("workflow"),
  workflowMessage: $("workflowMessage"),
  workflowStep: $("workflowStep"),
  workflowBar: $("workflowBar"),
  sidebar: $("sidebar"),
  sidebarToggle: $<HTMLButtonElement>("sidebarToggle"),
  memoryList: $("memoryList"),
  memoryEmpty: $("memoryEmpty"),
  memoryCount: $("memoryCount"),
  recapList: $("recapList"),
  recapEmpty: $("recapEmpty"),
  recapCount: $("recapCount"),
  reset: $<HTMLButtonElement>("reset"),
  quiz: $<HTMLDialogElement>("quiz"),
  quizTitle: $("quizTitle"),
  quizBody: $("quizBody"),
  quizScore: $("quizScore"),
  quizSubmit: $<HTMLButtonElement>("quizSubmit"),
  toast: $("toast")
};

/** Each browser gets its own learner id, and so its own Agent instance with its own memory. */
function learnerId(): string {
  const key = "study-buddy:learner-id";
  try {
    const existing = localStorage.getItem(key);
    if (existing) return existing;
    const id = crypto.randomUUID();
    localStorage.setItem(key, id);
    return id;
  } catch {
    return crypto.randomUUID(); // storage blocked: memory lasts for this tab only
  }
}

let state: StudyState | undefined;
let streaming = false;
let historyLoaded = false;

const agent = new AgentClient<StudyState>({
  agent: "StudyBuddy",
  name: learnerId(),
  host: window.location.host,
  onStateUpdate: (next) => {
    state = next;
    renderState();
  }
});

agent.addEventListener("open", () => {
  setStatus("online");
  void loadHistory();
});
agent.addEventListener("close", () => setStatus("offline"));

// ------------------------------------------------------------------ chat

async function loadHistory() {
  if (streaming) return;
  try {
    await agent.ready;
    const history = (await agent.call("getHistory")) as ChatMessage[];
    el.messages.querySelectorAll(".msg").forEach((n) => n.remove());
    history.forEach((m) => appendMessage(m.role, m.content));
    historyLoaded = true;
    updateEmpty();
    scrollToBottom(true);
  } catch (err) {
    toast(errorText(err));
  }
}

function appendMessage(role: "user" | "assistant", content: string): HTMLElement {
  const row = document.createElement("div");
  row.className = `msg msg-${role}`;
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (role === "assistant") bubble.innerHTML = renderMarkdown(content);
  else bubble.textContent = content;
  row.append(bubble);
  el.messages.append(row);
  updateEmpty();
  return bubble;
}

async function sendMessage(text: string) {
  const content = text.trim();
  if (!content || streaming) return;
  streaming = true;
  setComposerBusy(true);

  appendMessage("user", content);
  const bubble = appendMessage("assistant", "");
  bubble.classList.add("typing");
  scrollToBottom(true);

  let reply = "";
  let streamError: string | null = null;
  try {
    await agent.call("chat", [content], {
      timeout: 180_000,
      stream: {
        onChunk: (chunk) => {
          if (typeof chunk !== "string") return;
          reply += chunk;
          bubble.classList.remove("typing");
          bubble.innerHTML = renderMarkdown(reply);
          scrollToBottom();
        },
        onDone: (final) => {
          const saved = final as ChatMessage | undefined;
          if (saved?.content) bubble.innerHTML = renderMarkdown(saved.content);
        },
        onError: (message) => {
          streamError = message;
        }
      }
    });
    if (streamError) throw new Error(streamError);
  } catch (err) {
    bubble.classList.remove("typing");
    bubble.classList.add("error");
    bubble.textContent = errorText(err);
  } finally {
    bubble.classList.remove("typing");
    streaming = false;
    setComposerBusy(false);
    el.input.focus();
  }
}

el.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = el.input.value;
  el.input.value = "";
  autosize();
  void sendMessage(text);
});

el.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    el.composer.requestSubmit();
  }
});
el.input.addEventListener("input", autosize);

el.messages.addEventListener("click", (e) => {
  const chip = (e.target as HTMLElement).closest<HTMLButtonElement>(".chip");
  if (chip) void sendMessage(chip.textContent ?? "");
});

function autosize() {
  el.input.style.height = "auto";
  el.input.style.height = `${Math.min(el.input.scrollHeight, 200)}px`;
}

function setComposerBusy(busy: boolean) {
  el.send.disabled = busy;
  el.send.textContent = busy ? "…" : "Send";
}

function updateEmpty() {
  el.empty.hidden = !historyLoaded || el.messages.querySelector(".msg") !== null;
}

function scrollToBottom(force = false) {
  const m = el.messages;
  const nearBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 120;
  if (force || nearBottom) m.scrollTop = m.scrollHeight;
}

// ------------------------------------------------------------------ voice input

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start(): void;
  stop(): void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
};

const SpeechRecognitionCtor = (window as unknown as Record<string, unknown>).SpeechRecognition ??
  (window as unknown as Record<string, unknown>).webkitSpeechRecognition;

if (typeof SpeechRecognitionCtor === "function") {
  el.mic.hidden = false;
  let recognition: SpeechRecognitionLike | null = null;

  el.mic.addEventListener("click", () => {
    if (recognition) {
      recognition.stop();
      return;
    }
    recognition = new (SpeechRecognitionCtor as new () => SpeechRecognitionLike)();
    recognition.lang = navigator.language || "en-US";
    recognition.interimResults = true;
    recognition.continuous = false;
    const before = el.input.value ? `${el.input.value.trimEnd()} ` : "";
    recognition.onresult = (e) => {
      const spoken = Array.from(e.results, (r) => r[0].transcript).join("");
      el.input.value = before + spoken;
      autosize();
    };
    recognition.onerror = (e) => {
      if (e.error !== "aborted" && e.error !== "no-speech") toast(`Voice input error: ${e.error}`);
    };
    recognition.onend = () => {
      recognition = null;
      el.mic.classList.remove("listening");
      el.input.focus();
    };
    el.mic.classList.add("listening");
    recognition.start();
  });
}

// ------------------------------------------------------------------ state → UI

function renderState() {
  if (!state) return;
  el.greeting.textContent = state.learnerName
    ? `Welcome back, ${state.learnerName}`
    : "An AI tutor that remembers what you're learning";
  renderMemories(state.memories);
  renderRecaps(state.recaps, state.quizzes);
  renderWorkflow();
}

const KIND_LABEL: Record<Memory["kind"], string> = {
  goal: "Goal",
  fact: "About you",
  preference: "Preference",
  strength: "Strength",
  weakness: "To review"
};

function renderMemories(memories: Memory[]) {
  el.memoryCount.textContent = String(memories.length);
  el.memoryEmpty.hidden = memories.length > 0;
  el.memoryList.replaceChildren(
    ...memories.map((m) => {
      const li = document.createElement("li");
      li.className = "memory";
      li.dataset.kind = m.kind;
      const tag = document.createElement("span");
      tag.className = "tag";
      tag.textContent = KIND_LABEL[m.kind] ?? m.kind;
      const text = document.createElement("span");
      text.className = "memory-text";
      text.textContent = m.text;
      const forget = document.createElement("button");
      forget.className = "btn btn-icon btn-small";
      forget.type = "button";
      forget.title = "Forget this";
      forget.setAttribute("aria-label", `Forget: ${m.text}`);
      forget.textContent = "✕";
      forget.addEventListener("click", () => void agent.call("forgetMemory", [m.id]).catch((e) => toast(errorText(e))));
      li.append(tag, text, forget);
      return li;
    })
  );
}

function renderRecaps(recaps: SessionRecap[], quizzes: Quiz[]) {
  el.recapCount.textContent = String(recaps.length);
  el.recapEmpty.hidden = recaps.length > 0;
  el.recapList.replaceChildren(
    ...recaps.map((r) => {
      const quiz = quizzes.find((q) => q.id === r.quizId);
      const li = document.createElement("li");
      li.className = "recap";

      const head = document.createElement("div");
      head.className = "recap-head";
      const title = document.createElement("h3");
      title.textContent = r.title;
      const date = document.createElement("time");
      date.dateTime = new Date(r.createdAt).toISOString();
      date.textContent = new Date(r.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
      head.append(title, date);

      const summary = document.createElement("p");
      summary.textContent = r.summary;

      const concepts = document.createElement("div");
      concepts.className = "concepts";
      concepts.append(
        ...r.concepts.map((c) => {
          const s = document.createElement("span");
          s.className = "concept";
          s.textContent = c;
          return s;
        })
      );

      li.append(head, summary, concepts);
      if (quiz) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = quiz.answers ? "btn btn-ghost btn-small" : "btn btn-primary btn-small";
        btn.textContent = quiz.answers
          ? `Review quiz · ${quiz.score}/${quiz.questions.length}`
          : `Take quiz · ${quiz.questions.length} questions`;
        btn.addEventListener("click", () => openQuiz(quiz.id));
        li.append(btn);
      }
      return li;
    })
  );
}

let hideWorkflowTimer: number | undefined;
let lastWorkflowStatus: string | undefined;

function renderWorkflow() {
  const wf = state?.workflow;
  const running = wf?.status === "running";
  el.wrapUp.disabled = running;
  el.wrapUp.textContent = running ? "Recapping…" : "Wrap up session";
  if (!wf) {
    el.workflow.hidden = true;
    return;
  }

  window.clearTimeout(hideWorkflowTimer);
  el.workflow.hidden = false;
  el.workflow.dataset.status = wf.status;
  el.workflowMessage.textContent = wf.message;
  el.workflowStep.textContent = running ? `step: ${wf.step}` : "";
  el.workflowBar.style.width = `${Math.round(wf.percent * 100)}%`;

  if (wf.status === "complete") {
    // Only celebrate a recap that finished while this page was open.
    if (lastWorkflowStatus !== "running") el.workflow.hidden = true;
    if (lastWorkflowStatus === "running") {
      selectTab("recaps");
      const latest = state?.recaps[0];
      if (latest) openQuiz(latest.quizId);
    }
    hideWorkflowTimer = window.setTimeout(() => (el.workflow.hidden = true), 4000);
  }
  lastWorkflowStatus = wf.status;
}

el.wrapUp.addEventListener("click", async () => {
  el.wrapUp.disabled = true;
  try {
    await agent.call("wrapUpSession");
  } catch (err) {
    toast(errorText(err));
    el.wrapUp.disabled = false;
  }
});

el.reset.addEventListener("click", async () => {
  if (!confirm("Erase your chat history, memories, recaps and quizzes?")) return;
  try {
    await agent.call("resetEverything");
    el.messages.querySelectorAll(".msg").forEach((n) => n.remove());
    updateEmpty();
  } catch (err) {
    toast(errorText(err));
  }
});

// ------------------------------------------------------------------ tabs & sidebar

function selectTab(name: "memory" | "recaps") {
  for (const t of ["memory", "recaps"] as const) {
    $(`tab-${t}`).setAttribute("aria-selected", String(t === name));
    $(`panel-${t}`).hidden = t !== name;
  }
}
$("tab-memory").addEventListener("click", () => selectTab("memory"));
$("tab-recaps").addEventListener("click", () => selectTab("recaps"));

el.sidebarToggle.addEventListener("click", () => {
  const open = el.sidebar.classList.toggle("open");
  el.sidebarToggle.setAttribute("aria-expanded", String(open));
});

// ------------------------------------------------------------------ quiz dialog

let openQuizId: string | null = null;

function openQuiz(quizId: string) {
  const quiz = state?.quizzes.find((q) => q.id === quizId);
  if (!quiz) return;
  openQuizId = quizId;
  el.quizTitle.textContent = quiz.title;
  renderQuiz(quiz);
  if (!el.quiz.open) el.quiz.showModal();
}

function renderQuiz(quiz: Quiz) {
  const graded = Boolean(quiz.answers);
  el.quizBody.replaceChildren(
    ...quiz.questions.map((q, qi) => {
      const fieldset = document.createElement("fieldset");
      fieldset.className = "question";
      const legend = document.createElement("legend");
      legend.textContent = `${qi + 1}. ${q.question}`;
      fieldset.append(legend);

      q.options.forEach((opt, oi) => {
        const label = document.createElement("label");
        label.className = "option";
        const input = document.createElement("input");
        input.type = "radio";
        input.name = `q${qi}`;
        input.value = String(oi);
        input.disabled = graded;
        input.checked = graded && quiz.answers![qi] === oi;
        if (graded) {
          if (oi === q.answerIndex) label.classList.add("correct");
          else if (quiz.answers![qi] === oi) label.classList.add("wrong");
        }
        const span = document.createElement("span");
        span.textContent = opt;
        label.append(input, span);
        fieldset.append(label);
      });

      if (graded && q.explanation) {
        const exp = document.createElement("p");
        exp.className = "explanation";
        exp.textContent = q.explanation;
        fieldset.append(exp);
      }
      return fieldset;
    })
  );
  el.quizSubmit.hidden = graded;
  el.quizScore.textContent = graded ? `You scored ${quiz.score}/${quiz.questions.length}` : "";
}

el.quizSubmit.addEventListener("click", async () => {
  const quiz = state?.quizzes.find((q) => q.id === openQuizId);
  if (!quiz) return;
  const answers = quiz.questions.map((_, qi) => {
    const picked = el.quizBody.querySelector<HTMLInputElement>(`input[name="q${qi}"]:checked`);
    return picked ? Number(picked.value) : -1;
  });
  if (answers.includes(-1)) {
    toast("Answer every question first.");
    return;
  }
  el.quizSubmit.disabled = true;
  try {
    const result = (await agent.call("submitQuiz", [quiz.id, answers])) as QuizResult;
    // State sync will also arrive; render now so feedback is instant.
    renderQuiz({ ...quiz, answers, score: result.score });
    if (result.score < result.total) toast("Missed concepts were added to your memory for review.");
  } catch (err) {
    toast(errorText(err));
  } finally {
    el.quizSubmit.disabled = false;
  }
});

// ------------------------------------------------------------------ misc

function setStatus(s: "online" | "offline") {
  el.status.dataset.state = s;
  el.status.textContent = s === "online" ? "Online" : "Reconnecting…";
}

let toastTimer: number | undefined;
function toast(message: string) {
  el.toast.textContent = message;
  el.toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.toast.hidden = true), 4500);
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error:\s*/, "") || "Something went wrong.";
}

el.input.focus();
