// Thin wrapper around Llama 3.3 on Workers AI: token streaming for chat, and
// JSON-schema mode for the structured steps (memory extraction, recap, quiz).

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export type LlmMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

type RunInput = Record<string, unknown>;
// The overloads on `Ai.run` are keyed by model and are awkward to satisfy with
// streaming and JSON mode, so one narrow, typed cast lives here.
const run = (ai: Ai, input: RunInput) =>
  (ai.run as (model: string, input: RunInput) => Promise<unknown>)(MODEL, input);

/** Stream the model's reply token by token. Workers AI streams Server-Sent Events. */
export async function* streamChat(
  ai: Ai,
  messages: LlmMessage[],
  opts: { maxTokens?: number; temperature?: number } = {}
): AsyncGenerator<string> {
  const body = (await run(ai, {
    messages,
    stream: true,
    max_tokens: opts.maxTokens ?? 1024,
    temperature: opts.temperature ?? 0.6
  })) as ReadableStream<Uint8Array>;

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") return;
        try {
          const chunk = JSON.parse(data) as { response?: unknown };
          if (typeof chunk.response === "string" && chunk.response) yield chunk.response;
        } catch {
          // Ignore keep-alives or partial frames.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Ask for a JSON object that matches `schema`. Throws if the model returns nothing usable. */
export async function completeJSON<T>(
  ai: Ai,
  system: string,
  user: string,
  schema: Record<string, unknown>,
  opts: { maxTokens?: number } = {}
): Promise<T> {
  const result = (await run(ai, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user }
    ],
    response_format: { type: "json_schema", json_schema: schema },
    max_tokens: opts.maxTokens ?? 1500,
    temperature: 0.2
  })) as { response?: unknown };

  const response = result?.response;
  if (response && typeof response === "object") return response as T;
  if (typeof response === "string") return parseJsonLoose<T>(response);
  throw new Error("Model returned an empty response");
}

/** Parse JSON even when the model wraps it in prose or a code fence. */
export function parseJsonLoose<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1)) as T;
    throw new Error("Model did not return valid JSON");
  }
}
