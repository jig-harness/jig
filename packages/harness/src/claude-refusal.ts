// Scope: what Claude Code's last result line says of the model account when
// the agent left no usable result. The service's refusal comes as a status
// where Claude Code passes one on, and otherwise only as the text of the
// result: a request to sign in again, or a limit notice. Only the whole text
// is matched, so an agent's own final words that quote such a phrase say
// nothing of the account; the vendor's words are never kept, only the class
// and a reset time.
import { signInPhrase } from "./shared/sign-in-phrase.ts";
import {
  DATED_RESET_CLAUSE_RE,
  parseDatedResetClause,
  parseResetClause,
  RESET_CLAUSE_RE,
} from "./skills/drive-pr/lib/quota/wallclock.ts";
import { type Fields, fields, parseJson, whole } from "./shape.ts";

/** What the account did to the run. */
export type ClaudeAccountRefusal =
  | { readonly kind: "sign-in" }
  | { readonly kind: "limit"; readonly resetsAtMs: number | undefined };

const SIGN_IN = { kind: "sign-in" } as const;

/** A short first part, then Claude Code's request to sign in again. */
const LOGIN_REQUEST_RE = /^[^\n]{0,120}?[·.:]\s*please run \/login\.?$/i;

/** The session and weekly notices, anchored end to end on their reset clause. */
const SESSION_NOTICE_RE = new RegExp(
  `^you(?:'|’)ve hit your (?:session|5-hour) limit\\s*[·∙]\\s*${RESET_CLAUSE_RE.source}$`,
  "i",
);
const WEEKLY_NOTICE_RE = new RegExp(
  `^you(?:'|’)ve hit your weekly limit\\s*[·∙]\\s*${DATED_RESET_CLAUSE_RE.source}$`,
  "i",
);
/** A notice that names a limit, with a reset this reader cannot place, or none. */
const LIMIT_NOTICE_RE =
  /^(?:you(?:'|’)ve (?:hit|reached) your (?:session |5-hour |weekly |usage |opus )?limit|(?:claude ai )?usage limit reached|(?:5-hour|session|weekly) limit reached|credit balance is too low)(?:\s*[·∙.:].{0,80})?$/i;
/** The older notice, with the reset in seconds since the epoch. */
const EPOCH_NOTICE_RE = /^claude ai usage limit reached\|(\d{9,11})$/i;

/** The furthest ahead a named reset may lie: a week and a day. */
const RESET_MAX_MS = 8 * 24 * 60 * 60 * 1000;

const status = whole(0);

/** The last result line Claude Code printed, or nothing. */
function resultLine(stdout: string): Fields | undefined {
  for (const text of stdout.trimEnd().split("\n").reverse()) {
    const line = parseJson(text, fields, "line");
    if (line.ok && line.value.type === "result") return line.value;
  }
  return undefined;
}

/** A reset in the coming week and a day, else unknown. */
function plausible(resetsAtMs: number | undefined, nowMs: number) {
  return resetsAtMs !== undefined &&
    resetsAtMs > nowMs &&
    resetsAtMs - nowMs <= RESET_MAX_MS
    ? resetsAtMs
    : undefined;
}

/** The limit a whole notice names, or undefined when the text is none. */
function limitOf(
  text: string,
  nowMs: number,
): ClaudeAccountRefusal | undefined {
  const now = Temporal.Instant.fromEpochMilliseconds(nowMs);
  const epoch = EPOCH_NOTICE_RE.exec(text);
  if (epoch !== null)
    return {
      kind: "limit",
      resetsAtMs: plausible(Number(epoch[1]) * 1000, nowMs),
    };
  if (SESSION_NOTICE_RE.test(text))
    return {
      kind: "limit",
      resetsAtMs: plausible(
        parseResetClause(text, now)?.at.epochMilliseconds,
        nowMs,
      ),
    };
  if (WEEKLY_NOTICE_RE.test(text))
    return {
      kind: "limit",
      resetsAtMs: plausible(
        parseDatedResetClause(text, now)?.at.epochMilliseconds,
        nowMs,
      ),
    };
  return LIMIT_NOTICE_RE.test(text)
    ? { kind: "limit", resetsAtMs: undefined }
    : undefined;
}

/** What the last result line says of the account, or undefined when it says nothing of it. */
export function claudeAccountRefusal(
  stdout: string,
  nowMs: number,
): ClaudeAccountRefusal | undefined {
  const line = resultLine(stdout);
  if (line === undefined) return undefined;
  const code = status(line.api_error_status, "status");
  if (code.ok && code.value === 401) return SIGN_IN;
  if (code.ok && (code.value === 402 || code.value === 429))
    return { kind: "limit", resetsAtMs: undefined };
  if (typeof line.result !== "string") return undefined;
  const text = line.result.trim();
  if (text.includes("\n")) return undefined;
  if (
    LOGIN_REQUEST_RE.test(text) ||
    signInPhrase(text) === text.replace(/[.:]$/, "")
  )
    return SIGN_IN;
  return limitOf(text, nowMs);
}
