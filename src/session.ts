import { DurableObject } from "cloudflare:workers";
import { streamChat } from "./ai";
import { MAX_MEMORIES, cleanMemoryText, normalizeMemoryText } from "./lib/memory";
import { buildChatMessages, clip } from "./lib/prompts";
import type {
  ClientEvent,
  ConsolidationInput,
  MemoryOps,
  MemoryState,
  MemoryStatus,
  Role,
  ServerEvent,
  StoredMemory,
  StoredMessage,
  Turn,
} from "./lib/protocol";
import { streamTokens } from "./lib/sse";

const MAX_INPUT_CHARS = 4_000;
/** Newest messages (after the summarized part) sent to the model with each request. */
const HISTORY_LIMIT = 30;
/** Messages a newly connected tab receives. */
const SNAPSHOT_MESSAGES = 100;
/** New messages handed to memory extraction in one run. */
const EXTRACT_WINDOW = 20;
/** Once this many messages are unsummarized, the workflow folds the older ones into the summary... */
const SUMMARIZE_AFTER = 24;
/** ...keeping this many recent messages verbatim... */
const KEEP_RECENT = 12;
/** ...and at most this many per run. */
const SUMMARIZE_BATCH = 40;
/** A run that has not finished after this long no longer blocks new runs. */
const STALE_RUN_MS = 10 * 60_000;

type MessageRow = { id: number; role: Role; content: string; created_at: number };
type MemoryRow = { id: number; text: string; created_at: number; updated_at: number };

/**
 * One instance per chat session (keyed by the browser's session id). It owns the
 * SQLite tables for this session, streams Llama 3.3 replies to every connected
 * tab over hibernatable WebSockets, and coordinates the MemoryWorkflow: at most
 * one run at a time, and only the active run may write.
 */
export class ChatSession extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  /** In memory only: the object cannot hibernate while a reply is streaming. */
  private generating = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    // Keep-alive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------------------------------------------------------------- WebSockets

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify(this.snapshot()));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let event: ClientEvent;
    try {
      event = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return this.send(ws, { type: "error", message: "Malformed message." });
    }
    switch (event?.type) {
      case "chat":
        return this.handleChat(ws, event.text);
      case "delete_memory":
        return this.deleteMemory(event.id);
      case "reset":
        return this.reset(ws);
      default:
        return this.send(ws, { type: "error", message: "Unknown message type." });
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  private send(ws: WebSocket, event: ServerEvent): void {
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // socket went away
    }
  }

  private broadcast(event: ServerEvent): void {
    const data = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {
        // socket went away
      }
    }
  }

  // ---------------------------------------------------------------------- Chat

  private async handleChat(ws: WebSocket, rawText: unknown): Promise<void> {
    const text = typeof rawText === "string" ? rawText.trim() : "";
    if (!text) return this.send(ws, { type: "error", message: "Message is empty." });
    if (text.length > MAX_INPUT_CHARS) {
      return this.send(ws, { type: "error", message: `Messages are limited to ${MAX_INPUT_CHARS} characters.` });
    }
    if (this.generating) {
      return this.send(ws, { type: "error", message: "Recall is still answering. Wait for it to finish." });
    }

    this.generating = true;
    try {
      this.broadcast({ type: "message", message: this.insertMessage("user", text) });

      const prompt = buildChatMessages({
        memories: this.listMemories(),
        summary: this.getMeta("summary") ?? "",
        history: this.recentHistory(),
        now: new Date(),
      });

      this.broadcast({ type: "assistant_start" });
      let reply = "";
      try {
        for await (const token of streamTokens(await streamChat(this.env.AI, prompt))) {
          reply += token;
          this.broadcast({ type: "token", text: token });
        }
      } catch (err) {
        console.error("chat generation failed", err);
        this.broadcast({ type: "assistant_error", message: "The model request failed. Please try again." });
        return;
      }

      reply = reply.trim();
      if (!reply) {
        this.broadcast({ type: "assistant_error", message: "The model returned an empty reply. Please try again." });
        return;
      }
      this.broadcast({ type: "assistant_done", message: this.insertMessage("assistant", reply) });
    } finally {
      this.generating = false;
    }

    await this.maybeStartConsolidation();
  }

  private insertMessage(role: Role, content: string): StoredMessage {
    const createdAt = Date.now();
    const { id } = this.sql
      .exec<{ id: number }>(
        "INSERT INTO messages (role, content, created_at) VALUES (?, ?, ?) RETURNING id",
        role,
        content,
        createdAt,
      )
      .one();
    return { id, role, content, createdAt };
  }

  /** The newest messages not yet folded into the summary, oldest first. */
  private recentHistory(): Turn[] {
    const summarizedThrough = this.getMetaNumber("summarized_through");
    return this.sql
      .exec<MessageRow>(
        "SELECT id, role, content, created_at FROM messages WHERE id > ? ORDER BY id DESC LIMIT ?",
        summarizedThrough,
        HISTORY_LIMIT,
      )
      .toArray()
      .reverse()
      .map(({ role, content }) => ({ role, content }));
  }

  // -------------------------------------------------------------------- Memory

  private listMemories(): StoredMemory[] {
    return this.sql
      .exec<MemoryRow>("SELECT id, text, created_at, updated_at FROM memories ORDER BY id")
      .toArray()
      .map((r) => ({ id: r.id, text: r.text, createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  private memoryState(): MemoryState {
    return {
      memories: this.listMemories(),
      summary: this.getMeta("summary") ?? "",
      memoryStatus: this.memoryStatus(),
    };
  }

  private memoryStatus(): MemoryStatus {
    if (this.activeRun()) return "running";
    return this.getMeta("memory_status") === "error" ? "error" : "idle";
  }

  /** The id of the MemoryWorkflow run that may write, unless it has gone stale. */
  private activeRun(): string | null {
    const runId = this.getMeta("active_run");
    if (!runId) return null;
    if (Date.now() - this.getMetaNumber("active_run_started") > STALE_RUN_MS) return null;
    return runId;
  }

  private snapshot(): ServerEvent {
    const messages = this.sql
      .exec<MessageRow>("SELECT id, role, content, created_at FROM messages ORDER BY id DESC LIMIT ?", SNAPSHOT_MESSAGES)
      .toArray()
      .reverse()
      .map((r) => ({ id: r.id, role: r.role, content: r.content, createdAt: r.created_at }));
    return { type: "state", messages, generating: this.generating, ...this.memoryState() };
  }

  private deleteMemory(rawId: unknown): void {
    const id = Number(rawId);
    if (!Number.isInteger(id)) return;
    this.sql.exec("DELETE FROM memories WHERE id = ?", id);
    this.broadcast({ type: "memories", ...this.memoryState() });
  }

  /** "Forget everything": clears history, memories and summary. A run in flight is orphaned and its writes ignored. */
  private reset(ws: WebSocket): void {
    if (this.generating) {
      return this.send(ws, { type: "error", message: "Wait for the current reply to finish first." });
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM messages");
      this.sql.exec("DELETE FROM memories");
      this.sql.exec("DELETE FROM meta");
    });
    this.broadcast(this.snapshot());
  }

  /**
   * Starts a MemoryWorkflow for messages the memory has not seen yet, unless one
   * is already running (that run starts the next one when it finishes).
   */
  private async maybeStartConsolidation(): Promise<void> {
    if (this.activeRun()) return;
    const latest = this.sql
      .exec<{ id: number; role: Role }>("SELECT id, role FROM messages ORDER BY id DESC LIMIT 1")
      .toArray()[0];
    // Only after a complete exchange, and only if there is something new.
    if (!latest || latest.role !== "assistant" || latest.id <= this.getMetaNumber("memory_cursor")) return;

    // Claim the slot before awaiting, so a concurrent call cannot start a second run.
    const runId = crypto.randomUUID();
    this.setMeta("active_run", runId);
    this.setMeta("active_run_started", String(Date.now()));
    this.broadcast({ type: "memories", ...this.memoryState() });

    try {
      await this.env.MEMORY_WORKFLOW.create({
        id: runId,
        params: { sessionId: this.ctx.id.toString(), runId, throughId: latest.id },
      });
    } catch (err) {
      console.error("could not start the memory workflow", err);
      if (this.getMeta("active_run") === runId) {
        this.setMeta("active_run", "");
        this.setMeta("memory_status", "error");
      }
      this.broadcast({ type: "memories", ...this.memoryState() });
    }
  }

  // ------------------------------------------------ RPC used by MemoryWorkflow
  // Each method checks that the caller is the active run, and is safe to retry.

  getConsolidationInput(runId: string, throughId: number): ConsolidationInput | null {
    if (this.getMeta("active_run") !== runId) return null;

    const newMessages = this.sql
      .exec<MessageRow>(
        "SELECT id, role, content, created_at FROM messages WHERE id > ? AND id <= ? ORDER BY id DESC LIMIT ?",
        this.getMetaNumber("memory_cursor"),
        throughId,
        EXTRACT_WINDOW,
      )
      .toArray()
      .reverse()
      .map(({ role, content }) => ({ role, content }));

    const summarizedThrough = this.getMetaNumber("summarized_through");
    const { count } = this.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM messages WHERE id > ? AND id <= ?",
        summarizedThrough,
        throughId,
      )
      .one();
    const older =
      count > SUMMARIZE_AFTER
        ? this.sql
            .exec<MessageRow>(
              "SELECT id, role, content, created_at FROM messages WHERE id > ? AND id <= ? ORDER BY id LIMIT ?",
              summarizedThrough,
              throughId,
              Math.min(count - KEEP_RECENT, SUMMARIZE_BATCH),
            )
            .toArray()
        : [];

    return {
      memories: this.listMemories().map(({ id, text }) => ({ id, text })),
      newMessages,
      summary: this.getMeta("summary") ?? "",
      toSummarize: older.map(({ role, content }) => ({ role, content: clip(content, 2_000) })),
      summarizeThroughId: older.at(-1)?.id ?? 0,
    };
  }

  applyMemoryOps(runId: string, throughId: number, ops: MemoryOps): { added: number; updated: number; removed: number } {
    const result = { added: 0, updated: 0, removed: 0 };
    if (this.getMeta("active_run") !== runId || this.getMeta("applied_run") === runId) return result;

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      // Re-check against the current list: the user may have deleted memories meanwhile.
      const current = this.listMemories();
      const ids = new Set(current.map((m) => m.id));
      const seen = new Set(current.map((m) => normalizeMemoryText(m.text)));

      for (const id of ops.remove) {
        if (!ids.delete(id)) continue;
        this.sql.exec("DELETE FROM memories WHERE id = ?", id);
        result.removed++;
      }
      for (const { id, text: rawText } of ops.update) {
        const text = cleanMemoryText(rawText);
        if (!text || !ids.has(id)) continue;
        this.sql.exec("UPDATE memories SET text = ?, updated_at = ? WHERE id = ?", text, now, id);
        seen.add(normalizeMemoryText(text));
        result.updated++;
      }
      for (const rawText of ops.add) {
        const text = cleanMemoryText(rawText);
        if (!text || ids.size >= MAX_MEMORIES) continue;
        const key = normalizeMemoryText(text);
        if (seen.has(key)) continue;
        const { id } = this.sql
          .exec<{ id: number }>(
            "INSERT INTO memories (text, created_at, updated_at) VALUES (?, ?, ?) RETURNING id",
            text,
            now,
            now,
          )
          .one();
        ids.add(id);
        seen.add(key);
        result.added++;
      }

      this.setMeta("memory_cursor", String(Math.max(throughId, this.getMetaNumber("memory_cursor"))));
      this.setMeta("applied_run", runId);
    });

    this.broadcast({ type: "memories", ...this.memoryState() });
    return result;
  }

  applySummary(runId: string, summary: string, throughId: number): boolean {
    if (this.getMeta("active_run") !== runId) return false;
    if (throughId <= this.getMetaNumber("summarized_through")) return false;
    this.ctx.storage.transactionSync(() => {
      this.setMeta("summary", clip(summary.trim(), 4_000));
      this.setMeta("summarized_through", String(throughId));
    });
    this.broadcast({ type: "memories", ...this.memoryState() });
    return true;
  }

  async finishConsolidation(runId: string, ok: boolean, error?: string): Promise<void> {
    if (this.getMeta("active_run") !== runId) return;
    this.setMeta("active_run", "");
    this.setMeta("memory_status", ok ? "idle" : "error");
    if (!ok) console.warn(`memory workflow ${runId} failed: ${error ?? "unknown error"}`);
    this.broadcast({ type: "memories", ...this.memoryState() });
    // Catch up on messages that arrived while this run was busy. After a failure,
    // wait for the next exchange instead, so a broken model call cannot loop.
    if (ok) await this.maybeStartConsolidation();
  }

  // ---------------------------------------------------------------------- Meta

  private getMeta(key: string): string | null {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? row.value : null;
  }

  private getMetaNumber(key: string): number {
    const value = Number(this.getMeta(key) ?? 0);
    return Number.isFinite(value) ? value : 0;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }
}
