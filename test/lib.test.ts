import { describe, expect, it } from "vitest";
import { bytesToBase64 } from "../src/lib/base64";
import { parseJsonLoose } from "../src/lib/json";
import { MAX_OPS_PER_KIND, cleanMemoryText, normalizeMemoryText, sanitizeMemoryOps } from "../src/lib/memory";
import { buildChatMessages, buildMemoryExtractionMessages, fitHistory } from "../src/lib/prompts";
import { extractToken, streamTokens } from "../src/lib/sse";

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<string[]> {
  const tokens: string[] = [];
  for await (const token of streamTokens(stream)) tokens.push(token);
  return tokens;
}

describe("sse", () => {
  it("reads Workers AI and OpenAI-style payloads", () => {
    expect(extractToken('{"response":"Hi"}')).toBe("Hi");
    expect(extractToken('{"choices":[{"delta":{"content":"there"}}]}')).toBe("there");
    expect(extractToken("[DONE]")).toBeNull();
    expect(extractToken("not json")).toBeNull();
  });

  it("joins tokens across arbitrary chunk boundaries", async () => {
    const tokens = await collect(
      streamOf('data: {"respon', 'se":"Hel"}\n\ndata: {"response":"lo"}\r\n', '\ndata: {"response":"","usage":{}}\n\ndata: [DONE]\n\n'),
    );
    expect(tokens).toEqual(["Hel", "lo"]);
  });

  it("handles a final line without a trailing newline", async () => {
    expect(await collect(streamOf('data: {"response":"end"}'))).toEqual(["end"]);
  });

  it("decodes multi-byte characters split across chunks", async () => {
    const bytes = new TextEncoder().encode('data: {"response":"café ☕"}\n');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 23)); // splits the two bytes of "é"
        controller.enqueue(bytes.slice(23));
        controller.close();
      },
    });
    expect(await collect(stream)).toEqual(["café ☕"]);
  });
});

describe("parseJsonLoose", () => {
  it("passes objects through (JSON mode)", () => {
    const obj = { add: [] };
    expect(parseJsonLoose(obj)).toBe(obj);
  });

  it("parses plain, fenced and prose-wrapped JSON", () => {
    expect(parseJsonLoose('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonLoose('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonLoose('Sure! Here you go: {"a":1} Hope that helps.')).toEqual({ a: 1 });
  });

  it("returns null when there is no JSON", () => {
    expect(parseJsonLoose("nothing to see")).toBeNull();
    expect(parseJsonLoose(undefined)).toBeNull();
    expect(parseJsonLoose("{broken")).toBeNull();
  });
});

describe("memory ops", () => {
  const existing = [
    { id: 1, text: "User's name is Sam." },
    { id: 2, text: "User lives in Lisbon." },
  ];

  it("normalizes text for duplicate detection", () => {
    expect(normalizeMemoryText("  User's  name is SAM. ")).toBe(normalizeMemoryText("user's name is sam"));
    expect(cleanMemoryText("- User likes tea.")).toBe("User likes tea.");
    expect(cleanMemoryText("ok")).toBeNull();
    expect(cleanMemoryText(42)).toBeNull();
  });

  it("keeps valid changes and drops unknown ids, duplicates and no-ops", () => {
    const ops = sanitizeMemoryOps(
      {
        add: ["User is vegetarian.", "user's name is sam", "User is vegetarian", { text: "User has a dog named Pixel." }, 7],
        update: [
          { id: 2, text: "User lives in Porto." },
          { id: 1, text: "User's name is Sam" },
          { id: 99, text: "Ghost memory." },
        ],
        remove: [99, "1", 1],
      },
      existing,
    );
    expect(ops).toEqual({
      add: ["User is vegetarian.", "User has a dog named Pixel."],
      update: [{ id: 2, text: "User lives in Porto." }],
      remove: [1],
    });
  });

  it("does not update a memory that is also being removed", () => {
    const ops = sanitizeMemoryOps({ add: [], update: [{ id: 2, text: "User lives in Rome." }], remove: [2] }, existing);
    expect(ops).toEqual({ add: [], update: [], remove: [2] });
  });

  it("tolerates garbage and caps each list", () => {
    expect(sanitizeMemoryOps(null, existing)).toEqual({ add: [], update: [], remove: [] });
    expect(sanitizeMemoryOps({ add: "nope", update: 3 }, existing)).toEqual({ add: [], update: [], remove: [] });
    const many = Array.from({ length: 25 }, (_, i) => `User fact number ${i}.`);
    expect(sanitizeMemoryOps({ add: many }, []).add).toHaveLength(MAX_OPS_PER_KIND);
  });
});

describe("prompts", () => {
  it("keeps the newest turns that fit the budget", () => {
    const history = [
      { role: "user" as const, content: "a".repeat(50) },
      { role: "assistant" as const, content: "b".repeat(50) },
      { role: "user" as const, content: "c".repeat(50) },
    ];
    expect(fitHistory(history, 120).map((t) => t.content[0])).toEqual(["b", "c"]);
    // The newest turn survives even if it alone exceeds the budget.
    expect(fitHistory(history, 10)).toHaveLength(1);
  });

  it("puts memories and summary into the system prompt", () => {
    const messages = buildChatMessages({
      memories: [{ id: 1, text: "User's name is Sam." }],
      summary: "They discussed marathon training.",
      history: [{ role: "user", content: "Hi" }],
      now: new Date("2026-12-18T10:00:00Z"),
    });
    expect(messages[0]!.role).toBe("system");
    expect(messages[0]!.content).toContain("- User's name is Sam.");
    expect(messages[0]!.content).toContain("They discussed marathon training.");
    expect(messages[0]!.content).toContain("2026-12-18");
    expect(messages.at(-1)).toEqual({ role: "user", content: "Hi" });
  });

  it("lists memory ids for the extraction model", () => {
    const [, user] = buildMemoryExtractionMessages([{ id: 4, text: "User likes tea." }], [
      { role: "user", content: "Actually I prefer coffee now." },
    ]);
    expect(user!.content).toContain("[4] User likes tea.");
    expect(user!.content).toContain("User: Actually I prefer coffee now.");
  });
});

describe("bytesToBase64", () => {
  it("encodes known values", () => {
    expect(bytesToBase64(new TextEncoder().encode("hello"))).toBe("aGVsbG8=");
    expect(bytesToBase64(new Uint8Array())).toBe("");
  });

  it("round-trips inputs larger than one chunk", () => {
    const bytes = new Uint8Array(100_000).map((_, i) => (i * 31) % 256);
    const decoded = Uint8Array.from(atob(bytesToBase64(bytes)), (c) => c.charCodeAt(0));
    expect(decoded).toEqual(bytes);
  });
});
