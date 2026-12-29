/**
 * What an exported telemetry line may carry
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)).
 *
 * An event, a metric, a span or a log line carries codes, ids, counts,
 * durations, target names and versions. It never carries a request's or a
 * delivery's body, a header, a token, a URL's credentials or comment text,
 * and a failure's `cause` leaves as its class and code only. The core's
 * emission points already keep to codes and ids; this is the adapter's
 * last check before a line leaves the process, so a mistake at one
 * emission point still exports nothing it must not:
 *
 * - a field whose name says it holds text or a secret (`body`, `headers`,
 *   `token`, `comment`, `cause`, ...) is dropped;
 * - a token, a bearer credential, a signed JSON Web Token or a long random
 *   run of letters and digits is replaced by `[redacted]`, and a URL's
 *   credentials by `[redacted]@`;
 * - a value with whitespace in it is prose, never a code or an id, so it is
 *   replaced by `[text]`;
 * - every value is cut to `MAX_VALUE` characters.
 *
 * A failure's `reason`, the sentence the hub writes for a person, is the
 * one exception: the local log keeps it (`local`), scrubbed of secrets and
 * cut short, and an export to a collector never carries it.
 */
import type { Field } from "./observability.ts";

/** The longest value a line carries. */
export const MAX_VALUE = 200;

/** Field names that hold text or a secret, never a code or an id. */
const DENIED =
  /^(body|bodies|payload|headers?|token|tokens|secret|secrets|password|authorization|cookie|signature|comment|comments|text|title|message|cause|stack|url|ownerClaims|(?:owner)?challenges?)$/i;

/** The field the local log keeps, scrubbed: a failure's reason. */
const REASON = "reason";

const SECRET_PATTERNS: readonly RegExp[] = [
  // Code-host and tracker tokens by their published prefixes.
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  // A bearer or basic credential as a header writes it.
  /\b(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // A signed JSON Web Token.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

/** A URL's user and password, before its host. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;

/**
 * A long run of letters, digits, `-` and `_` with both cases in it: a
 * random credential (the host credential is 43 such characters). A commit
 * hash or a delivery id is lower-case hex and stays.
 */
const RANDOM_RUN = /[A-Za-z0-9_-]{40,}/g;

function mixedCase(run: string): boolean {
  return /[a-z]/.test(run) && /[A-Z]/.test(run);
}

/** `text` with every secret it holds replaced, cut to `max` characters. */
export function scrubText(text: string, max = MAX_VALUE): string {
  let out = text.replace(URL_CREDENTIALS, "$1[redacted]@");
  for (const pattern of SECRET_PATTERNS)
    out = out.replace(pattern, "[redacted]");
  out = out.replace(RANDOM_RUN, (run) => (mixedCase(run) ? "[redacted]" : run));
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** One value as a line may carry it: a code, an id, a count or a flag. */
function safeValue(value: Field): Field {
  if (typeof value !== "string")
    return Number.isFinite(value) || typeof value === "boolean" ? value : 0;
  const scrubbed = scrubText(value);
  return /\s/.test(scrubbed) ? "[text]" : scrubbed;
}

/** Where a line goes: the local log keeps a scrubbed reason; an export never does. */
export type LineTarget = "local" | "export";

/** The fields a line may carry, for `target`. */
export function safeFields(
  fields: Readonly<Record<string, Field>>,
  target: LineTarget,
): Record<string, Field> {
  const kept: Record<string, Field> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === REASON) {
      if (target === "local" && typeof value === "string")
        kept[key] = scrubText(value);
      continue;
    }
    if (DENIED.test(key)) continue;
    kept[key] = safeValue(value);
  }
  return kept;
}

/** A metric's labels as a line may carry them. */
export function safeLabels(
  labels: Readonly<Record<string, string>>,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    if (DENIED.test(key) || key === REASON) continue;
    kept[key] = String(safeValue(value));
  }
  return kept;
}

/** A name or a code as a line may carry it: never prose, never a secret. */
export function safeName(name: string): string {
  return String(safeValue(name));
}
