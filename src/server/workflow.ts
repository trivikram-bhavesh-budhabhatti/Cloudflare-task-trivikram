import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import type { Quiz, QuizQuestion, SessionRecap } from "../shared";
import type { StudyBuddy } from "./agent";
import { completeJSON } from "./llm";
import {
  CONCEPTS_SCHEMA,
  CONCEPTS_SYSTEM_PROMPT,
  QUIZ_SCHEMA,
  QUIZ_SYSTEM_PROMPT,
  SUMMARY_SCHEMA,
  SUMMARY_SYSTEM_PROMPT
} from "./prompts";

export type RecapParams = {
  recapId: string;
  quizId: string;
  transcript: string;
  /** createdAt of the newest message in the transcript. */
  coversUntil: number;
};

// Every LLM step retries with backoff. If the model returns malformed JSON, the
// step throws and Workflows retries just that step; earlier results are kept.
const LLM_STEP = {
  retries: { limit: 3, delay: "3 seconds", backoff: "exponential" },
  timeout: "2 minutes"
} as const;

/**
 * Durable, multi-step pipeline that turns a study session into a recap and a quiz:
 *   1. summarize the session
 *   2. extract the key concepts
 *   3. generate a 5-question quiz grounded in those concepts
 *   4. save everything back to the learner's Agent (which syncs it to the UI)
 */
export class StudySessionWorkflow extends AgentWorkflow<StudyBuddy, RecapParams> {
  async run(event: AgentWorkflowEvent<RecapParams>, step: AgentWorkflowStep) {
    const { recapId, quizId, transcript, coversUntil } = event.payload;

    await this.reportProgress({ step: "summarize", message: "Summarizing your session…", percent: 0.15 });
    const summary = await step.do("summarize-session", LLM_STEP, async () => {
      const out = await completeJSON<{ title?: string; summary?: string }>(
        this.env.AI,
        SUMMARY_SYSTEM_PROMPT,
        `Transcript:\n\n${transcript}`,
        SUMMARY_SCHEMA,
        { maxTokens: 500 }
      );
      if (!out.title?.trim() || !out.summary?.trim()) throw new Error("Incomplete summary");
      return { title: out.title.trim().slice(0, 80), summary: out.summary.trim() };
    });

    await this.reportProgress({ step: "concepts", message: "Pulling out key concepts…", percent: 0.4 });
    const concepts = await step.do("extract-concepts", LLM_STEP, async () => {
      const out = await completeJSON<{ concepts?: unknown[] }>(
        this.env.AI,
        CONCEPTS_SYSTEM_PROMPT,
        `Transcript:\n\n${transcript}`,
        CONCEPTS_SCHEMA,
        { maxTokens: 300 }
      );
      const list = [
        ...new Set((out.concepts ?? []).filter((c): c is string => typeof c === "string").map((c) => c.trim()))
      ].filter(Boolean);
      if (!list.length) throw new Error("No concepts extracted");
      return list.slice(0, 6);
    });

    await this.reportProgress({ step: "quiz", message: "Writing your quiz…", percent: 0.65 });
    const questions = await step.do("generate-quiz", LLM_STEP, async () => {
      const out = await completeJSON<{ questions?: RawQuestion[] }>(
        this.env.AI,
        QUIZ_SYSTEM_PROMPT,
        `Concepts:\n${concepts.map((c) => `- ${c}`).join("\n")}\n\nTranscript:\n\n${transcript}`,
        QUIZ_SCHEMA,
        { maxTokens: 2000 }
      );
      const valid = (out.questions ?? []).map(toQuestion).filter((q): q is QuizQuestion => q !== null);
      if (valid.length < 3) throw new Error(`Only ${valid.length} valid quiz questions`);
      return valid.slice(0, 5);
    });

    await this.reportProgress({ step: "save", message: "Saving to your study log…", percent: 0.9 });
    await step.do("save-to-agent", async () => {
      const now = Date.now();
      const recap: SessionRecap = { id: recapId, createdAt: now, ...summary, concepts, quizId };
      const quiz: Quiz = { id: quizId, title: summary.title, createdAt: now, questions };
      await this.agent.saveRecap(recap, quiz, coversUntil);
    });

    await step.reportComplete({ recapId, quizId });
    return { recapId, quizId };
  }
}

type RawQuestion = {
  question?: unknown;
  options?: unknown;
  answer_index?: unknown;
  explanation?: unknown;
  concept?: unknown;
};

/** Validate one model-generated question; drop anything malformed. */
function toQuestion(raw: RawQuestion): QuizQuestion | null {
  const options = Array.isArray(raw.options)
    ? raw.options.filter((o): o is string => typeof o === "string" && o.trim() !== "")
    : [];
  const answerIndex = Number(raw.answer_index);
  if (typeof raw.question !== "string" || !raw.question.trim()) return null;
  if (options.length < 2 || options.length > 6) return null;
  if (!Number.isInteger(answerIndex) || answerIndex < 0 || answerIndex >= options.length) return null;
  return {
    question: raw.question.trim(),
    options: options.map((o) => o.trim()),
    answerIndex,
    explanation: typeof raw.explanation === "string" ? raw.explanation.trim() : "",
    concept: typeof raw.concept === "string" && raw.concept.trim() ? raw.concept.trim() : "General"
  };
}
