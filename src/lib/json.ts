/**
 * Accepts a model's JSON answer in whatever form it arrived: Workers AI JSON mode
 * returns an already-parsed object, while a plain completion returns text that may
 * be wrapped in a ```json fence or surrounded by prose. Returns null if no JSON
 * object can be recovered.
 */
export function parseJsonLoose(value: unknown): unknown {
  if (value !== null && typeof value === "object") return value;
  if (typeof value !== "string") return null;

  const text = value
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return JSON.parse(text);
  } catch {
    // fall through to brace extraction
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}
