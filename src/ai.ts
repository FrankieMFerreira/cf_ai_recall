// Every Workers AI call the app makes lives here.

import { bytesToBase64 } from "./lib/base64";
import { parseJsonLoose } from "./lib/json";
import { emptyOps, sanitizeMemoryOps } from "./lib/memory";
import {
  MEMORY_OPS_SCHEMA,
  buildMemoryExtractionMessages,
  buildSummaryMessages,
  type ChatMessage,
} from "./lib/prompts";
import type { MemoryOps, MemoryRef, Turn } from "./lib/protocol";

export const CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const TRANSCRIBE_MODEL = "@cf/openai/whisper-large-v3-turbo";

/** Streams the assistant's reply as a Workers AI SSE byte stream (see lib/sse.ts). */
export async function streamChat(ai: Ai, messages: ChatMessage[]): Promise<ReadableStream<Uint8Array>> {
  const result: unknown = await ai.run(CHAT_MODEL, {
    messages,
    stream: true,
    max_tokens: 1024,
    temperature: 0.6,
  });
  if (!(result instanceof ReadableStream)) throw new Error("Workers AI did not return a stream");
  return result as ReadableStream<Uint8Array>;
}

async function completeText(ai: Ai, messages: ChatMessage[], maxTokens: number): Promise<unknown> {
  const result = (await ai.run(CHAT_MODEL, { messages, max_tokens: maxTokens, temperature: 0.1 })) as {
    response?: unknown;
  };
  return result.response;
}

/**
 * Asks Llama 3.3 (in JSON mode) which memories to add, update or remove given the
 * newest messages, then sanitizes the answer against the existing list.
 * Throws when no JSON can be recovered, so the Workflow step retries.
 */
export async function extractMemoryOps(ai: Ai, memories: MemoryRef[], newMessages: Turn[]): Promise<MemoryOps> {
  if (newMessages.length === 0) return emptyOps();
  const messages = buildMemoryExtractionMessages(memories, newMessages);

  let raw: unknown;
  try {
    const result = (await ai.run(CHAT_MODEL, {
      messages,
      max_tokens: 800,
      temperature: 0.1,
      response_format: { type: "json_schema", json_schema: MEMORY_OPS_SCHEMA },
    })) as { response?: unknown };
    raw = result.response;
  } catch (err) {
    // JSON mode can fail with "JSON Mode couldn't be met". Fall back to a plain
    // completion and parse leniently; any other error goes to the step's retry.
    if (!String(err).includes("JSON")) throw err;
    raw = await completeText(ai, messages, 800);
  }

  const parsed = parseJsonLoose(raw);
  if (parsed === null) throw new Error("Memory extraction did not return JSON");
  return sanitizeMemoryOps(parsed, memories);
}

/** Folds older messages into the rolling conversation summary. */
export async function summarizeConversation(ai: Ai, previousSummary: string, olderMessages: Turn[]): Promise<string> {
  const response = await completeText(ai, buildSummaryMessages(previousSummary, olderMessages), 500);
  const summary = typeof response === "string" ? response.trim() : "";
  if (!summary) throw new Error("Summary was empty");
  return summary;
}

/** Speech to text with Whisper large v3 turbo. Accepts the bytes the browser's MediaRecorder produced. */
export async function transcribeAudio(ai: Ai, audio: Uint8Array): Promise<string> {
  const result = (await ai.run(TRANSCRIBE_MODEL, {
    audio: bytesToBase64(audio),
    task: "transcribe",
    vad_filter: true,
  })) as { text?: unknown };
  return typeof result.text === "string" ? result.text.trim() : "";
}
