import type { MemoryOps, MemoryRef } from "./protocol";

export const MAX_MEMORIES = 200;
export const MAX_MEMORY_CHARS = 280;
/** Cap on each kind of change from one model answer, so a bad answer cannot wipe or flood memory. */
export const MAX_OPS_PER_KIND = 10;

export function emptyOps(): MemoryOps {
  return { add: [], update: [], remove: [] };
}

export function isEmptyOps(ops: MemoryOps): boolean {
  return ops.add.length === 0 && ops.update.length === 0 && ops.remove.length === 0;
}

/** Key used to spot duplicates: case, spacing and trailing punctuation are ignored. */
export function normalizeMemoryText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?\s]+$/, "")
    .trim();
}

/** Returns a tidy memory sentence, or null if the value is not usable as one. */
export function cleanMemoryText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/\s+/g, " ")
    .replace(/^[-*•\d.)\s]+/, "")
    .trim();
  if (text.length < 3 || text.length > MAX_MEMORY_CHARS) return null;
  return text;
}

function toId(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Turns whatever the model returned into a safe set of changes against the
 * existing memories: unknown ids are dropped, duplicates are skipped, no-op
 * updates are ignored and each list is capped.
 */
export function sanitizeMemoryOps(raw: unknown, existing: MemoryRef[]): MemoryOps {
  const ops = emptyOps();
  if (!raw || typeof raw !== "object") return ops;
  const input = raw as Record<string, unknown>;

  const byId = new Map(existing.map((m) => [m.id, m.text]));
  const seen = new Set(existing.map((m) => normalizeMemoryText(m.text)));

  const removed = new Set<number>();
  for (const value of asArray(input.remove)) {
    const id = toId(value);
    if (id === null || !byId.has(id) || removed.has(id)) continue;
    removed.add(id);
    ops.remove.push(id);
  }

  const updated = new Set<number>();
  for (const value of asArray(input.update)) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const id = toId(entry.id);
    const text = cleanMemoryText(entry.text);
    if (id === null || text === null || removed.has(id) || updated.has(id)) continue;
    const current = byId.get(id);
    if (current === undefined) continue;
    const key = normalizeMemoryText(text);
    if (key === normalizeMemoryText(current)) continue;
    updated.add(id);
    seen.add(key);
    ops.update.push({ id, text });
  }

  for (const value of asArray(input.add)) {
    const candidate =
      typeof value === "string"
        ? value
        : value && typeof value === "object"
          ? (value as Record<string, unknown>).text
          : null;
    const text = cleanMemoryText(candidate);
    if (text === null) continue;
    const key = normalizeMemoryText(text);
    if (seen.has(key)) continue;
    seen.add(key);
    ops.add.push(text);
  }

  ops.add = ops.add.slice(0, MAX_OPS_PER_KIND);
  ops.update = ops.update.slice(0, MAX_OPS_PER_KIND);
  ops.remove = ops.remove.slice(0, MAX_OPS_PER_KIND);
  return ops;
}
