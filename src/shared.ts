// Types shared by the Worker (server) and the browser (client).

export type Role = "user" | "assistant";

export type ChatMessage = {
  id: string;
  role: Role;
  content: string;
  createdAt: number;
};

export type MemoryKind = "goal" | "fact" | "preference" | "strength" | "weakness";

/** A long-term fact about the learner that the tutor carries across sessions. */
export type Memory = {
  id: string;
  kind: MemoryKind;
  text: string;
  createdAt: number;
};

export type QuizQuestion = {
  question: string;
  options: string[];
  answerIndex: number;
  explanation: string;
  concept: string;
};

export type Quiz = {
  id: string;
  title: string;
  createdAt: number;
  questions: QuizQuestion[];
  /** Set once the learner submits answers. */
  answers?: number[];
  score?: number;
};

export type SessionRecap = {
  id: string;
  createdAt: number;
  title: string;
  summary: string;
  concepts: string[];
  quizId: string;
};

export type WorkflowProgress = {
  id: string;
  status: "running" | "complete" | "error";
  step: string;
  message: string;
  percent: number;
};

/** State synced in real time to every connected browser tab. */
export type StudyState = {
  learnerName: string | null;
  memories: Memory[];
  recaps: SessionRecap[];
  quizzes: Quiz[];
  workflow: WorkflowProgress | null;
  /** Timestamp of the last message included in a recap. */
  lastRecapAt: number;
};

export const INITIAL_STATE: StudyState = {
  learnerName: null,
  memories: [],
  recaps: [],
  quizzes: [],
  workflow: null,
  lastRecapAt: 0
};

export type QuizResult = {
  quizId: string;
  score: number;
  total: number;
};
