import type { MemoryRef, Turn } from "./protocol";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** Llama 3.3 on Workers AI has a 24k-token window; keep chat history well inside it (~4 chars per token). */
export const HISTORY_CHAR_BUDGET = 48_000;

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Drops the oldest turns until the history fits the budget. The newest turn is always kept. */
export function fitHistory(history: Turn[], maxChars = HISTORY_CHAR_BUDGET): Turn[] {
  let total = 0;
  const kept: Turn[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i]!;
    total += turn.content.length;
    if (total > maxChars && kept.length > 0) break;
    kept.unshift(turn);
  }
  return kept;
}

function formatTranscript(turns: Turn[], perMessageChars: number): string {
  return turns
    .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${clip(t.content, perMessageChars)}`)
    .join("\n\n");
}

export function buildChatMessages(opts: {
  memories: MemoryRef[];
  summary: string;
  history: Turn[];
  now: Date;
}): ChatMessage[] {
  const memoryBlock = opts.memories.length
    ? opts.memories.map((m) => `- ${m.text}`).join("\n")
    : "(nothing yet)";
  const summaryBlock = opts.summary.trim()
    ? `\n\nSummary of the earlier part of this conversation:\n${opts.summary.trim()}`
    : "";

  const system = `You are Recall, a warm, concise assistant with long-term memory.
Today is ${opts.now.toISOString().slice(0, 10)} (UTC).

What you remember about the user from earlier messages (it may be incomplete):
${memoryBlock}${summaryBlock}

Guidelines:
- Use what you remember when it is relevant, without reciting the list.
- If the user asks what you remember, answer honestly from the list above.
- Never invent memories. If you don't know something about the user, say so or ask.
- If the user corrects something, accept the correction. Your memory updates automatically after each reply, so don't claim you can't remember things.
- If the user asks you to forget something, confirm briefly; it will be removed from memory.
- Keep answers short and practical unless asked for detail. Use Markdown only where it helps.`;

  return [{ role: "system", content: system }, ...fitHistory(opts.history)];
}

/** JSON schema for Workers AI JSON mode: the changes to make to the memory list. */
export const MEMORY_OPS_SCHEMA = {
  type: "object",
  properties: {
    add: { type: "array", items: { type: "string" } },
    update: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "integer" }, text: { type: "string" } },
        required: ["id", "text"],
      },
    },
    remove: { type: "array", items: { type: "integer" } },
  },
  required: ["add", "update", "remove"],
} as const;

export const MEMORY_SYSTEM_PROMPT = `You maintain the long-term memory of a personal assistant: a short list of durable facts about the user.

You get the EXISTING MEMORIES (each with an id) and the NEW MESSAGES of the conversation. Decide which changes to make.

Remember: stable facts and preferences the USER stated about themselves: name, where they live, work, studies, projects, goals, plans with dates, people and pets in their life, likes and dislikes, dietary needs, how they like answers.
Do not remember: small talk, one-off questions or tasks, things the assistant said or suggested, general knowledge, passwords, card or account numbers, or other secrets.

Rules:
- Each memory is one short, self-contained sentence in the third person, e.g. "User's name is Sam." or "User is training for a half marathon in March 2027."
- Use "update" (with the existing id) when new information refines or contradicts a memory.
- Use "remove" when the user says something is no longer true or asks to forget it.
- Never add a fact that is already covered by an existing memory.
- If nothing is worth changing, return empty lists.

Answer with JSON only, in this shape:
{"add": ["..."], "update": [{"id": 1, "text": "..."}], "remove": [2]}`;

export function buildMemoryExtractionMessages(memories: MemoryRef[], newMessages: Turn[]): ChatMessage[] {
  const existing = memories.length
    ? memories.map((m) => `[${m.id}] ${m.text}`).join("\n")
    : "(none)";
  return [
    { role: "system", content: MEMORY_SYSTEM_PROMPT },
    {
      role: "user",
      content: `EXISTING MEMORIES:\n${existing}\n\nNEW MESSAGES:\n${formatTranscript(newMessages, 2_000)}`,
    },
  ];
}

export const SUMMARY_SYSTEM_PROMPT = `You keep a running summary of a long conversation between a user and an assistant, so the assistant can drop old messages from its context.

Merge the PREVIOUS SUMMARY and the OLDER MESSAGES into one updated summary:
- At most 200 words, plain prose, no headings.
- Keep topics discussed, decisions made, open questions and anything the user asked to follow up on.
- Leave out greetings and filler.
Answer with the summary text only.`;

export function buildSummaryMessages(previousSummary: string, olderMessages: Turn[]): ChatMessage[] {
  return [
    { role: "system", content: SUMMARY_SYSTEM_PROMPT },
    {
      role: "user",
      content: `PREVIOUS SUMMARY:\n${previousSummary.trim() || "(none)"}\n\nOLDER MESSAGES:\n${formatTranscript(olderMessages, 1_500)}`,
    },
  ];
}
