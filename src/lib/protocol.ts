// Shapes shared by the Worker, the ChatSession Durable Object, the MemoryWorkflow
// and (by convention) the browser client in public/app.js.

export type Role = "user" | "assistant";

export interface Turn {
  role: Role;
  content: string;
}

export interface StoredMessage extends Turn {
  id: number;
  createdAt: number;
}

export interface StoredMemory {
  id: number;
  text: string;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryRef {
  id: number;
  text: string;
}

/** idle: up to date. running: a MemoryWorkflow is processing new messages. error: the last run failed. */
export type MemoryStatus = "idle" | "running" | "error";

export interface MemoryState {
  memories: StoredMemory[];
  summary: string;
  memoryStatus: MemoryStatus;
}

/** Messages the browser sends over the WebSocket. */
export type ClientEvent =
  | { type: "chat"; text: string }
  | { type: "delete_memory"; id: number }
  | { type: "reset" };

/** Messages the Durable Object sends to every connected tab. */
export type ServerEvent =
  | ({ type: "state"; messages: StoredMessage[]; generating: boolean } & MemoryState)
  | ({ type: "memories" } & MemoryState)
  | { type: "message"; message: StoredMessage }
  | { type: "assistant_start" }
  | { type: "token"; text: string }
  | { type: "assistant_done"; message: StoredMessage }
  /** The reply being streamed failed; nothing was saved for it. */
  | { type: "assistant_error"; message: string }
  /** A request from this tab was rejected (empty message, busy, ...). */
  | { type: "error"; message: string };

/** Parameters of one MemoryWorkflow instance. */
export interface MemoryWorkflowParams {
  /** Durable Object id (hex string) of the ChatSession that started the run. */
  sessionId: string;
  /** Also the Workflow instance id. Only the session's active run may write. */
  runId: string;
  /** Highest message id this run covers. */
  throughId: number;
}

/** What the workflow needs from the session, read in one step. */
export interface ConsolidationInput {
  memories: MemoryRef[];
  /** Messages since the last successful memory update (capped). */
  newMessages: Turn[];
  summary: string;
  /** Oldest messages to fold into the rolling summary; empty when history is still short. */
  toSummarize: Turn[];
  /** Id of the last message in toSummarize (0 when empty). */
  summarizeThroughId: number;
}

export interface MemoryOps {
  add: string[];
  update: MemoryRef[];
  remove: number[];
}
