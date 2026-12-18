// Workers AI streams text generation as Server-Sent Events:
//   data: {"response":"Hel"}
//   data: {"response":"lo"}
//   data: [DONE]
// Chunks from the network can split a line anywhere, so lines are buffered.

/** Pulls the text token out of one SSE `data:` payload, or null if it carries none. */
export function extractToken(data: string): string | null {
  if (data === "[DONE]") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const payload = parsed as {
    response?: unknown;
    choices?: Array<{ delta?: { content?: unknown } }>;
  };
  if (typeof payload.response === "string") return payload.response;
  // OpenAI-compatible shape, used by some newer Workers AI models.
  const content = payload.choices?.[0]?.delta?.content;
  return typeof content === "string" ? content : null;
}

function tokenFromLine(line: string): string | null {
  if (!line.startsWith("data:")) return null;
  return extractToken(line.slice(5).trim());
}

/** Yields the non-empty text tokens of a Workers AI SSE byte stream, in order. */
export async function* streamTokens(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        const token = tokenFromLine(line);
        if (token) yield token;
      }
    }
    buffer += decoder.decode();
    const token = tokenFromLine(buffer.replace(/\r$/, ""));
    if (token) yield token;
  } finally {
    reader.releaseLock();
  }
}
