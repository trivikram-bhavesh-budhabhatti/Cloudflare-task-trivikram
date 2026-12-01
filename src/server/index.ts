import { routeAgentRequest } from "agents";

// Durable Object and Workflow classes must be exported from the Worker entry point.
export { StudyBuddy } from "./agent";
export { StudySessionWorkflow } from "./workflow";

export default {
  async fetch(request, env) {
    // WebSocket + HTTP traffic for /agents/study-buddy/<learner-id>
    const agentResponse = await routeAgentRequest(request, env);
    if (agentResponse) return agentResponse;

    // Everything else is the static chat UI (Workers Static Assets).
    return new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;
