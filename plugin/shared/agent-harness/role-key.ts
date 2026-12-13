/**
 * Bounded, printable, deterministic role keys for subagent and delegation
 * accounting (`pass_usage.subagent_roles`, `pass_usage.route_agent`,
 * `pass_usage.delegated_role`).
 *
 * Rules:
 * - Non-string values, empty strings and whitespace-only strings carry no role
 *   and return `null` (which pass-usage accounting records under `unknown` for
 *   subagent spend).
 * - Plain, safe role names — at most `ROLE_KEY_MAX` characters matching
 *   `SAFE_ROLE` (`[\w.:@/-]` with optional single interior ASCII spaces, such
 *   as `"general-purpose"`, `"__proto__"` or `"Backend Agent"`) — are kept
 *   verbatim. A subagent whose metadata literally names `"unknown"` keeps
 *   `"unknown"` and therefore shares the `unknown` bucket with subagents that
 *   recorded no role or had unreadable metadata.
 * - Any other non-blank string (control characters, multiple/edge spaces,
 *   punctuation outside the safe set, non-ASCII text, or names longer than
 *   `ROLE_KEY_MAX` characters) is normalized to `<prefix>~<12-hex-sha256>`:
 *   `prefix` replaces runs of unsafe characters with `_`, trims edge `_`, falls
 *   back to `"role"` when empty, and is truncated so the whole key stays at
 *   most `ROLE_KEY_MAX` characters; the 12-hex-character SHA-256 digest of the
 *   raw UTF-8 string keeps distinct raw roles apart. Because `~` is outside
 *   `SAFE_ROLE`, a normalized key never collides with an unchanged safe key.
 */
import { createHash } from "node:crypto";

/** Maximum length of a recorded role key, in UTF-16 code units (all output is ASCII). */
export const ROLE_KEY_MAX = 100;

/** Characters kept verbatim when at most `ROLE_KEY_MAX` long: identifier characters and single interior spaces. */
const SAFE_ROLE = /^[\w.:@/-]+(?: [\w.:@/-]+)*$/;

/** Length of the hex SHA-256 suffix appended whenever normalization alters or truncates the raw string. */
const HASH_HEX = 12;

/** Maximum length of the human-readable prefix before `~<hash>`. */
const PREFIX_MAX = ROLE_KEY_MAX - 1 - HASH_HEX;

/** Normalize a raw role/agent name into a bounded, printable, deterministic key; `null` when absent or blank. */
export function normalizeRoleKey(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  if (value.length <= ROLE_KEY_MAX && SAFE_ROLE.test(value)) return value;
  const digest = createHash("sha256")
    .update(value, "utf8")
    .digest("hex")
    .slice(0, HASH_HEX);
  const cleaned = value
    .replace(/[^\w.:@/-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, PREFIX_MAX)
    .replace(/_+$/g, "");
  const prefix = cleaned === "" ? "role" : cleaned;
  return `${prefix}~${digest}`;
}
