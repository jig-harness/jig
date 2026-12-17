/**
 * The hub's copy of a target as a host reads it from a `read` answer
 * (`plugin/hub/core/world-host-read.ts`): the copy of each target the answer
 * names, confirmed no earlier than the bound the reader asked with, and the
 * facts every reader of a copy takes apart the same way. The dispatcher's
 * tick (`plugin/dispatch/lib/hub-tick.ts`) and a drive pass
 * (`plugin/skills/drive-pr/scripts/lib/status/hub-copy.ts`) both read
 * through it.
 */
import { isMapping } from "../../shared/config-layers.ts";
import { isRecord } from "../../shared/guards.ts";
import { CHECK_SUMMARY_LIMIT } from "../../shared/reviewer-profiles.ts";
import type { CheckRun as HeldCheckRun } from "../../skills/drive-pr/scripts/lib/status/commit-observations.ts";
import { READ_DEFERRED, READ_OVERSIZED } from "../core/host-read-size.ts";
import { PULL_READ_INCOMPLETE } from "../core/world-operations.ts";

export type { HeldCheckRun };

/** One fact of the hub's copy as `read` answers it. */
export interface HubHeldFact {
  value: unknown;
  version?: number;
  /**
   * When the copy wrote the fact's current value; absent from a fixture or a
   * hub that does not say. A webhook write replaces a value without a new
   * `confirmedAt`, so only equal `copiedAt` says the current value came from
   * the read that confirmed it, and one that does not say is not served.
   */
  copiedAt?: number | null;
  confirmedAt: number | null;
}

/** One target of the hub's copy as `read` answers it. */
export interface HubHeld {
  target: string;
  open: boolean;
  confirmedAt: number | null;
  /**
   * Whether the hub's world view holds the target active (a `drive` label,
   * or a drive a host reported recently); absent from a hub that does not say.
   */
  active?: boolean;
  facts: Record<string, HubHeldFact>;
}

export type HubReadSlot =
  | HubHeld
  | null
  | typeof READ_DEFERRED
  | typeof READ_OVERSIZED;

/** A whole number of milliseconds, a version or an index, as the hub writes one. */
export function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Whether the hub holds `value`'s target active, where its answer says. */
const activeOf = (value: Record<string, unknown>): { active?: boolean } =>
  typeof value.active === "boolean" ? { active: value.active } : {};

function heldTarget(value: unknown, notOlderThan: number): HubHeld | null {
  if (
    !isMapping(value) ||
    typeof value.target !== "string" ||
    typeof value.open !== "boolean" ||
    !isMapping(value.facts)
  )
    return null;
  const confirmedAt = validRevision(value.confirmedAt)
    ? value.confirmedAt
    : null;
  if (confirmedAt === null || confirmedAt < notOlderThan) return null;
  const facts: Record<string, HubHeldFact> = {};
  for (const [name, fact] of Object.entries(value.facts)) {
    if (!isMapping(fact) || !("value" in fact)) return null;
    facts[name] = {
      value: fact.value,
      ...(validRevision(fact.version) ? { version: fact.version } : {}),
      copiedAt: validRevision(fact.copiedAt) ? fact.copiedAt : null,
      confirmedAt: validRevision(fact.confirmedAt) ? fact.confirmedAt : null,
    };
  }
  return {
    target: value.target,
    open: value.open,
    confirmedAt,
    ...activeOf(value),
    facts,
  };
}

/**
 * The slots of a read's answer `body` naming `count` targets: each held copy
 * confirmed since `notOlderThan`, null for one not held or older, and the
 * deferred and oversized markers as given; null when the body does not read.
 */
export function readSlots(
  body: unknown,
  count: number,
  notOlderThan: number,
): HubReadSlot[] | null {
  if (
    !isMapping(body) ||
    !Array.isArray(body.targets) ||
    body.targets.length !== count
  )
    return null;
  return body.targets.map((slot: unknown) =>
    slot === READ_DEFERRED || slot === READ_OVERSIZED
      ? slot
      : heldTarget(slot, notOlderThan),
  );
}

/** The value of `held`'s fact `name`; `undefined` when it holds none. */
export const heldFact = (held: HubHeld, name: string): unknown =>
  held.facts[name]?.value;

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** The facts under `prefix` with a value, keyed by what follows it; null when one does not read as a record. */
export function heldFamily(
  held: HubHeld,
  prefix: string,
): Array<[string, Record<string, unknown>]> | null {
  const out: Array<[string, Record<string, unknown>]> = [];
  for (const [name, entry] of Object.entries(held.facts)) {
    if (!name.startsWith(prefix) || entry.value === null) continue;
    if (!isRecord(entry.value)) return null;
    out.push([name.slice(prefix.length), entry.value]);
  }
  return out;
}

/** Why the hub held its last read of `held` at its limits; null when it held it whole. */
export function heldIncomplete(held: HubHeld): string | null {
  const hold = heldFact(held, PULL_READ_INCOMPLETE);
  return typeof hold === "string" ? hold : null;
}

/**
 * Complete conversation comments, oldest first, in the comment listing's
 * shape; null for a copy the hub read at its limits, whose comments an
 * earlier read may have left behind, one that holds none of them
 * (`commentsHeld` not true) or one that holds a comment without its link.
 * The reader verifies repository permissions using its own credential: the
 * copy's association is the App's view, never the reader's.
 */
export function heldComments(held: HubHeld): Record<string, unknown>[] | null {
  if (heldIncomplete(held) !== null || heldFact(held, "commentsHeld") !== true)
    return null;
  const out: Record<string, unknown>[] = [];
  for (const [name, entry] of Object.entries(held.facts)) {
    if (!name.startsWith("comment:") || entry.value === null) continue;
    const comment = listedComment(name, entry.value);
    if (comment === null) return null;
    out.push(comment);
  }
  return out.sort((a, b) => (a.id as number) - (b.id as number));
}

/** Why a family the copy holds in part or malformed cannot be served. */
export type HeldFamilyWhy = "fields-missing" | "not-whole" | "malformed";

/** What the copy says of one family: the value, or why it is not held. */
export type HeldFamily<T> =
  | { ok: true; value: T }
  | { ok: false; why: HeldFamilyWhy };

const isText = (value: unknown): value is string => typeof value === "string";
const isFlag = (value: unknown): value is boolean => typeof value === "boolean";
const holds = (value: Record<string, unknown>, fields: readonly string[]) =>
  fields.every((field) => field in value);

const CHECK_FIELDS = [
  "name",
  "status",
  "conclusion",
  "url",
  "suite",
  "app",
  "title",
  "summary",
  "summaryGaveUp",
  "startedAt",
  "completedAt",
] as const;

function checkRunOf(
  id: string,
  check: Record<string, unknown>,
): HeldCheckRun | HeldFamilyWhy {
  if (!holds(check, CHECK_FIELDS)) return "fields-missing";
  const number = Number(id);
  const suite = check.suite === null ? null : Number(check.suite);
  if (
    !Number.isSafeInteger(number) ||
    !isText(check.name) ||
    !isText(check.status) ||
    (suite !== null && !Number.isSafeInteger(suite)) ||
    (check.summary !== null && !isText(check.summary)) ||
    !isFlag(check.summaryGaveUp)
  )
    return "malformed";
  return {
    name: check.name,
    status: check.status,
    conclusion: text(check.conclusion),
    app: text(check.app) ?? "",
    title: text(check.title) ?? "",
    ...(isText(check.summary) && check.summary.trim() !== ""
      ? { summary: check.summary.slice(0, CHECK_SUMMARY_LIMIT) }
      : {}),
    ...(check.summaryGaveUp ? { summaryGaveUp: true as const } : {}),
    id: number,
    started: text(check.startedAt),
    completed: text(check.completedAt),
    suiteId: suite,
  };
}

/**
 * The check runs on `head`, the latest of each name in each suite (the
 * highest id, as GitHub numbers a re-run), which is what the forge's
 * listing gives by default; not held when one lacks a field this release
 * keeps, or two of one name have no suite to tell a re-run from another
 * check.
 */
export function heldCheckRuns(
  held: HubHeld,
  head: string,
): HeldFamily<HeldCheckRun[]> {
  if (heldIncomplete(held) !== null) return { ok: false, why: "not-whole" };
  const checks = heldFamily(held, "check:");
  if (checks === null) return { ok: false, why: "malformed" };
  const latest = new Map<string, HeldCheckRun>();
  for (const [id, check] of checks) {
    if (check.head !== head) continue;
    const run = checkRunOf(id, check);
    if (typeof run === "string") return { ok: false, why: run };
    const key = JSON.stringify([run.suiteId, run.name]);
    const known = latest.get(key);
    if (run.suiteId === null && known !== undefined)
      return { ok: false, why: "not-whole" };
    if (known === undefined || known.id < run.id) latest.set(key, run);
  }
  return { ok: true, value: [...latest.values()].sort((a, b) => a.id - b.id) };
}

/**
 * Every submitted review in the reviews listing's shape, oldest first; not
 * held when the copy was held at its limits, one lacks a field this release
 * keeps, or its state or submission time is not a string, or its commit or
 * text is neither a string nor null.
 */
export function heldReviews(
  held: HubHeld,
): HeldFamily<Record<string, unknown>[]> {
  if (heldIncomplete(held) !== null) return { ok: false, why: "not-whole" };
  const listed = heldFamily(held, "review:");
  if (listed === null) return { ok: false, why: "malformed" };
  const out: Record<string, unknown>[] = [];
  for (const [id, review] of listed) {
    if (!holds(review, ["state", "author", "commit", "submittedAt", "body"]))
      return { ok: false, why: "fields-missing" };
    const number = Number(id);
    const state = text(review.state);
    if (
      !Number.isSafeInteger(number) ||
      state === null ||
      state === "" ||
      (review.commit !== null && !isText(review.commit)) ||
      !isText(review.submittedAt) ||
      (review.body !== null && !isText(review.body))
    )
      return { ok: false, why: "malformed" };
    out.push({
      id: number,
      // A review whose author is gone is no one's, as the forge lists it.
      user: { login: text(review.author) ?? "ghost" },
      state: state.toUpperCase(),
      commit_id: review.commit,
      submitted_at: review.submittedAt,
      body: review.body ?? "",
    });
  }
  return {
    ok: true,
    value: out.sort((a, b) => (a.id as number) - (b.id as number)),
  };
}

/** One held comment (`comment:<id>`) in the comment listing's shape; null when it is not served (`heldComments`). */
function listedComment(
  name: string,
  comment: unknown,
): Record<string, unknown> | null {
  const id = Number(name.slice("comment:".length));
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    !isRecord(comment) ||
    typeof comment.body !== "string" ||
    !("url" in comment)
  )
    return null;
  const strings: Record<string, string> = {};
  for (const [from, to] of [
    ["association", "author_association"],
    ["createdAt", "created_at"],
    ["updatedAt", "updated_at"],
    ["url", "html_url"],
    ["body", "body"],
  ] as const) {
    const value = text(comment[from]);
    if (value !== null) strings[to] = value;
  }
  return { id, user: { login: text(comment.author) ?? "ghost" }, ...strings };
}
