/**
 * One text for equal values, and the digest of it. A manifest, a frozen
 * response and a piece of evidence are compared by their digests, so the text
 * behind a digest may depend on nothing but the value: object keys are sorted
 * by code unit, and whatever JSON would drop or write as something else (an
 * undefined field, a number that is not finite, a class instance) is a defect
 * rather than a silent change.
 */
import { createHash } from "node:crypto";
import { byCodeUnit } from "../../plugin/dispatch/lib/progress-review-digest.ts";
import { isMapping } from "../../plugin/shared/config-layers.ts";
import { Defect } from "../../plugin/shared/outcome.ts";

/** The most levels a value may nest, so a cycle or a very deep value is refused alike on every machine instead of exhausting one's stack. */
const MOST_LEVELS = 100;

function writeObject(value: Record<string, unknown>, levels: number): string {
  if (Object.getOwnPropertySymbols(value).length > 0)
    throw new Defect("canonical JSON has no text for a symbol key");
  const fields = Object.keys(value)
    .sort(byCodeUnit)
    .map((key) => `${JSON.stringify(key)}:${write(value[key], levels)}`);
  return `{${fields.join(",")}}`;
}

function write(value: unknown, levels: number): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (levels === 0)
    throw new Defect(`canonical JSON nests at most ${MOST_LEVELS} levels`);
  if (Array.isArray(value))
    return `[${Array.from(value, (item) => write(item, levels - 1)).join(",")}]`;
  if (isMapping(value)) return writeObject(value, levels - 1);
  throw new Defect(`canonical JSON has no text for this ${typeof value}`);
}

/**
 * Whether `value` holds a number that is not finite or nests too deep. Text a
 * person wrote as JSON can parse to either (`1e999`), so data read from
 * outside is asked before `canonicalJson` takes it for a defect.
 */
export function beyondJson(
  value: unknown,
  levels: number = MOST_LEVELS,
): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value !== "object" || value === null) return false;
  return (
    levels === 0 ||
    Object.values(value).some((item) => beyondJson(item, levels - 1))
  );
}

/** `value` as JSON text that equal values share, or a `Defect` for a value JSON cannot hold as it is. */
export function canonicalJson(value: unknown): string {
  return write(value, MOST_LEVELS);
}

/** The SHA-256 of a text's UTF-8 bytes, or of bytes, in lowercase hexadecimal. */
export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The SHA-256 of `value`'s canonical JSON. */
export function digestOf(value: unknown): string {
  return sha256(canonicalJson(value));
}
