// Scope: pure, portable rendering and safety checks for OP-EXT-01
// (`chat.slack.notify`). Scrubs secrets, diffs and private paths, escapes Slack
// mrkdwn control syntax on untrusted text, bounds length, and enforces that no
// notification ever carries an interactive action, button, block or attachment.
import { type Outcome, failed, ok } from "../outcome.ts";
import { scrub } from "../redact.ts";
import {
  NOTICE_CAUSES,
  type NoticeDecision,
  type ReadOnlyNotice,
  type ReadOnlySlackWebhookPayload,
} from "./notify-types.ts";

/** Slack's practical incoming-webhook plain-text ceiling (parity with v0.442.5). */
export const SLACK_MAX_TEXT = 3_900;

/** Longest trailing link block kept whole when truncating (parity with v0.442.5). */
const MAX_LINK_TAIL = 500;

const FORBIDDEN_ACTION_KEYS = new Set([
  "actions",
  "blocks",
  "buttons",
  "attachments",
  "actionId",
  "action_id",
  "callbackId",
  "callback_id",
  "interactive",
]);

const ID_TOKEN = /^[A-Za-z0-9._:@/#-]{1,256}$/;

function objectFields(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isWellFormedNonEmpty(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim().length > 0 && value.isWellFormed()
  );
}

/** Escape Slack control sequences (`&`, `<`, `>`) so untrusted text cannot inject mentions or links. */
export function escapeSlackText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function sanitizeText(text: string): string {
  return escapeSlackText(scrub(text));
}

/** Accept only clean `http:` or `https:` URLs without embedded credentials or control characters. */
function safeLink(raw: string | undefined): string | null {
  if (raw === undefined || !raw.isWellFormed()) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /[\r\n\0\t ]/.test(trimmed)) return null;
  if (!URL.canParse(trimmed)) return null;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  // A link names a page, never a credential: drop the query and fragment, and
  // refuse any address the redactor would still rewrite (private paths, tokens).
  parsed.search = "";
  parsed.hash = "";
  const clean = parsed.toString();
  return scrub(clean) === clean ? clean : null;
}

function renderDecision(decision: NoticeDecision): string[] {
  const question =
    decision.question === null
      ? "framed on the pull request"
      : sanitizeText(decision.question);
  const lines = [`- ${sanitizeText(decision.key)}: ${question}`];
  if (decision.digest !== undefined && decision.digest.trim() !== "") {
    lines.push(`  Digest: ${sanitizeText(decision.digest)}`);
  }
  if (decision.recommendation !== null) {
    lines.push(`  Recommended: ${sanitizeText(decision.recommendation)}`);
  }
  for (const option of decision.options) {
    lines.push(
      `  Option: ${sanitizeText(option.name)}${option.recommended ? " (recommended)" : ""}`,
    );
    if (option.changes !== null) {
      lines.push(`    Changes: ${sanitizeText(option.changes)}`);
    }
    if (option.costs !== null) {
      lines.push(`    Costs: ${sanitizeText(option.costs)}`);
    }
  }
  return lines;
}

function collectLinks(notice: ReadOnlyNotice): string[] {
  const links: string[] = [];
  const pr = safeLink(notice.links?.pullRequest);
  const issue = safeLink(notice.links?.issue);
  const dashboard = safeLink(notice.links?.dashboard);
  if (pr !== null) links.push(pr);
  if (issue !== null && !links.includes(issue)) links.push(issue);
  if (dashboard !== null && !links.includes(dashboard)) links.push(dashboard);
  return links.map(escapeSlackText);
}

function sliceWellFormed(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (text.length <= maxLength) return text;
  const code = text.charCodeAt(maxLength - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? maxLength - 1 : maxLength;
  return text.slice(0, end);
}

/** Pack whole links in priority order within `budget`, skipping oversized individual links. */
function selectFittingLinks(links: readonly string[], budget: number): string {
  if (budget <= 0 || links.length === 0) return "";
  const kept: string[] = [];
  let used = 0;
  for (const link of links) {
    const added = kept.length === 0 ? link.length : 1 + link.length;
    if (used + added <= budget) {
      kept.push(link);
      used += added;
    }
  }
  return kept.join("\n");
}

function clampToLimit(
  keyLine: string,
  rest: string,
  links: readonly string[],
): string {
  const body = `${keyLine}${rest}`;
  const fullLinkTail = links.join("\n");
  const combined =
    fullLinkTail.length > 0 ? `${body}\n\n${fullLinkTail}` : body;
  if (combined.length <= SLACK_MAX_TEXT) return combined;

  const marker = "\n…";
  if (keyLine.length <= SLACK_MAX_TEXT - marker.length) {
    const afterKey = SLACK_MAX_TEXT - keyLine.length - marker.length;
    const linkBudget = Math.min(MAX_LINK_TAIL, Math.max(0, afterKey - 2));
    const keptTail = selectFittingLinks(links, linkBudget);
    const suffix = keptTail.length > 0 ? `${marker}\n\n${keptTail}` : marker;
    const restBudget = Math.max(
      0,
      SLACK_MAX_TEXT - keyLine.length - suffix.length,
    );
    const trimmedRest = sliceWellFormed(rest, restBudget).trimEnd();
    return `${keyLine}${trimmedRest}${suffix}`;
  }

  // Oversized key: truncate key explicitly on a code-point boundary while keeping fitting links.
  const keptTail = selectFittingLinks(links, MAX_LINK_TAIL);
  const suffix = keptTail.length > 0 ? `…\n\n${keptTail}` : "…";
  const keyBudget = Math.max(0, SLACK_MAX_TEXT - suffix.length);
  return `${sliceWellFormed(keyLine, keyBudget).trimEnd()}${suffix}`;
}

function hasForbiddenActionKey(fields: Record<string, unknown>): boolean {
  return Object.keys(fields).some(
    (key) => FORBIDDEN_ACTION_KEYS.has(key) && fields[key] !== undefined,
  );
}

const RESERVED_ACTION_PREFIX = "slack-action:";

function isWellFormedString(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed();
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isWellFormedString(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || isWellFormedString(value);
}

function validNoticeStrings(fields: Record<string, unknown>): boolean {
  return (
    isWellFormedNonEmpty(fields.occurrence) &&
    ID_TOKEN.test(fields.occurrence) &&
    isWellFormedNonEmpty(fields.destination) &&
    ID_TOKEN.test(fields.destination) &&
    !fields.destination.startsWith(RESERVED_ACTION_PREFIX) &&
    (fields.repoId === undefined ||
      (isWellFormedNonEmpty(fields.repoId) && ID_TOKEN.test(fields.repoId))) &&
    isWellFormedNonEmpty(fields.target) &&
    isWellFormedNonEmpty(fields.key) &&
    isWellFormedNonEmpty(fields.summary) &&
    isOptionalString(fields.address) &&
    (NOTICE_CAUSES as readonly unknown[]).includes(fields.cause)
  );
}

function validNoticeOption(entry: unknown): boolean {
  const fields = objectFields(entry);
  return (
    fields !== null &&
    isWellFormedNonEmpty(fields.name) &&
    isNullableString(fields.changes) &&
    isNullableString(fields.costs) &&
    typeof fields.recommended === "boolean"
  );
}

function validDecisionEntry(entry: unknown): boolean {
  const fields = objectFields(entry);
  return (
    fields !== null &&
    isWellFormedNonEmpty(fields.key) &&
    isOptionalString(fields.digest) &&
    isNullableString(fields.question) &&
    isNullableString(fields.recommendation) &&
    Array.isArray(fields.options) &&
    fields.options.every(validNoticeOption)
  );
}

function validLinks(value: unknown): boolean {
  if (value === undefined) return true;
  const fields = objectFields(value);
  return (
    fields !== null &&
    isOptionalString(fields.pullRequest) &&
    isOptionalString(fields.issue) &&
    isOptionalString(fields.dashboard)
  );
}

function validOptionalCollections(fields: Record<string, unknown>): boolean {
  if (!validLinks(fields.links)) return false;
  if (
    fields.decisions !== undefined &&
    (!Array.isArray(fields.decisions) ||
      !fields.decisions.every(validDecisionEntry))
  ) {
    return false;
  }
  if (
    fields.acts !== undefined &&
    (!Array.isArray(fields.acts) || !fields.acts.every(isWellFormedNonEmpty))
  ) {
    return false;
  }
  return true;
}

export function validateReadOnlyNotice(
  notice: unknown,
): Outcome<ReadOnlyNotice, "invalid-notice" | "action-forbidden"> {
  const fields = objectFields(notice);
  if (fields === null) return failed("invalid-notice");
  if (hasForbiddenActionKey(fields)) return failed("action-forbidden");
  if (!validNoticeStrings(fields) || !validOptionalCollections(fields)) {
    return failed("invalid-notice");
  }
  return ok(fields as unknown as ReadOnlyNotice);
}

/** Verify at runtime that an outgoing webhook body carries no interactive surface. */
export function assertReadOnlyPayload(
  payload: unknown,
): payload is ReadOnlySlackWebhookPayload {
  const fields = objectFields(payload);
  if (fields === null) return false;
  const keys = Object.keys(fields);
  if (keys.length !== 3) return false;
  for (const key of keys) {
    if (FORBIDDEN_ACTION_KEYS.has(key)) return false;
  }
  return (
    typeof fields.text === "string" &&
    fields.text.length > 0 &&
    fields.text.length <= SLACK_MAX_TEXT &&
    fields.unfurl_links === false &&
    fields.unfurl_media === false
  );
}

/** Render a validated read-only notice into a scrubbed, escaped Slack webhook body. */
export function renderReadOnlySlackNotice(
  input: ReadOnlyNotice,
): Outcome<ReadOnlySlackWebhookPayload, "invalid-notice" | "action-forbidden"> {
  const checked = validateReadOnlyNotice(input);
  if (!checked.ok) return checked;
  const notice = checked.value;

  const keyLine = sanitizeText(notice.key);
  const paragraphs: string[] = [`\n${sanitizeText(notice.summary)}`];
  if (notice.decisions !== undefined && notice.decisions.length > 0) {
    paragraphs.push(
      notice.decisions.flatMap((d) => renderDecision(d)).join("\n"),
    );
  }
  if (notice.acts !== undefined && notice.acts.length > 0) {
    paragraphs.push(
      notice.acts.map((act) => `Command: ${sanitizeText(act)}`).join("\n"),
    );
  }
  if (notice.address !== undefined && notice.address.trim() !== "") {
    paragraphs.push(`Address: ${sanitizeText(notice.address)}`);
  }

  const rest = paragraphs.join("\n\n");
  const links = collectLinks(notice);
  const text = clampToLimit(keyLine, rest, links);
  const payload: ReadOnlySlackWebhookPayload = {
    text,
    unfurl_links: false,
    unfurl_media: false,
  };
  return assertReadOnlyPayload(payload)
    ? ok(payload)
    : failed("invalid-notice");
}
