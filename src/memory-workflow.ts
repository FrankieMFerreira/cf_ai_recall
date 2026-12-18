import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { extractMemoryOps, summarizeConversation } from "./ai";
import type { ConsolidationInput, MemoryOps, MemoryWorkflowParams } from "./lib/protocol";

// Model calls can hit capacity limits, so they retry with backoff. Calls back into
// the Durable Object are cheap and idempotent, so they retry quickly.
const MODEL_STEP = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;
const SESSION_STEP = {
  retries: { limit: 5, delay: "1 second", backoff: "exponential" },
  timeout: "30 seconds",
} as const;

/**
 * Runs after a chat exchange, off the request path:
 *   1. load the new messages and current memories from the session
 *   2. ask Llama 3.3 which memories to add / update / remove
 *   3. save those changes (the session pushes them to open tabs)
 *   4. if the history is long, fold older messages into a rolling summary
 *   5. tell the session the run is over, so it can start the next one
 * Each step's result is persisted, so a retry or restart never repeats finished work.
 */
export class MemoryWorkflow extends WorkflowEntrypoint<Env, MemoryWorkflowParams> {
  async run(event: WorkflowEvent<MemoryWorkflowParams>, step: WorkflowStep) {
    const { sessionId, runId, throughId } = event.payload;
    const session = () => this.env.CHAT_SESSION.get(this.env.CHAT_SESSION.idFromString(sessionId));

    try {
      const input = await step.do(
        "load new messages",
        SESSION_STEP,
        async (): Promise<ConsolidationInput | null> => session().getConsolidationInput(runId, throughId),
      );
      // The session was reset or a newer run took over: nothing to do.
      if (!input) return { status: "superseded" };

      const ops = await step.do(
        "extract memories",
        MODEL_STEP,
        async (): Promise<MemoryOps> => extractMemoryOps(this.env.AI, input.memories, input.newMessages),
      );

      const saved = await step.do("save memories", SESSION_STEP, async () => {
        const { added, updated, removed } = await session().applyMemoryOps(runId, throughId, ops);
        return { added, updated, removed };
      });

      let summarized = false;
      if (input.toSummarize.length > 0) {
        // A failed summary is not worth failing the run for: the chat keeps working
        // with a longer history, and the next run tries again.
        try {
          const summary = await step.do(
            "summarize older messages",
            MODEL_STEP,
            async (): Promise<string> => summarizeConversation(this.env.AI, input.summary, input.toSummarize),
          );
          summarized = await step.do(
            "save summary",
            SESSION_STEP,
            async (): Promise<boolean> => session().applySummary(runId, summary, input.summarizeThroughId),
          );
        } catch (err) {
          console.warn("summary failed", err);
        }
      }

      await step.do("finish", SESSION_STEP, async () => {
        await session().finishConsolidation(runId, true);
      });
      return { status: "complete", ...saved, summarized };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await step.do("report failure", SESSION_STEP, async () => {
        await session().finishConsolidation(runId, false, message);
      });
      throw err;
    }
  }
}
