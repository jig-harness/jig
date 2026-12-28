/**
 * Claims on the forge: the one module that posts, reads back and arbitrates
 * a claim comment on a pull request or issue. Jig makes these kinds of claim
 * there: a driver taking a drive over from another clone's stopped driver
 * (`drive-takeover-claim`), the dispatcher or a person following up a merge
 * (`dispatch-followup`), and a driver announcing that a head is safe to merge
 * (`drive-merge-ready`). Each kind is described by a `ClaimKind`; every one is
 * written, read and decided here.
 *
 * A claim comment opens with its kind's line, holds its record in the records
 * codec's marker form (`envelope.ts`), and ends with text a person reads:
 *
 *   <the kind's opening line>
 *   <!-- <the kind's data marker>
 *   {"kind":"…","v":1,"key":"…","writer":{…},"at":"…",…}
 *   -->
 *   <text for people>
 *
 * The envelope's `key` is what is claimed (`takeover:<generation>`,
 * `followup`, `merge-ready:<head>`), and `generation`, where the kind has one,
 * which round of it. A claim in a form written before this one (no envelope,
 * or an older version of the kind) is read through its kind's `legacy` reader.
 *
 * One rule decides between claims: of the claims weighed on one key and
 * generation, the earliest comment (the lowest id) wins. A rule may name a
 * lapse window, past which a later claim on the same key and generation
 * replaces a winner whose owner never acted on it (the takeover's lease
 * window), measured from the forge's comment creation timestamps rather than
 * the author-controlled `at` field inside the body. A comment counts only
 * when the caller's own forge login wrote it or the forge verifies the author
 * has repository write access (`trusted-authors.ts`); any other is listed as
 * untrusted and ignored. A relevant claim whose author the read cannot settle
 * fails the read closed, since ignoring it could let a competing claim win
 * while its authority is unknown — except a GitHub App bot's, whose permission
 * no other credential can ever read: its claim is listed with its authority
 * unverified and never fails a later read of the pull request, so the reader
 * never acts on it as its own claim. It is weighed for every kind, a one-key
 * kind's included (`weighedClaim`), so its record still holds the key and
 * generation it names against a competing claim until the lapse window, a
 * takeover past the wedged driver it replaces, or a person reconciles it. A
 * claim whose forge creation time does not read is never weighed: the read
 * fails closed rather than ordering it with an unusable time.
 *
 * The forge offers no conditional create for a comment, and its listing can
 * lag behind a post, so a claim is a post followed by a read-back. When the
 * listing does not show the caller's own comment, the read is repeated a
 * bounded number of times with a delay, and the claim is then reported
 * `lost` rather than counted unseen. A caller re-checks its claim before each
 * act outside the pull request (`check`), withdraws its own comment when it
 * lost (`withdraw`), and rewrites its own comment to write a record's end
 * onto it (`amend`).
 *
 * What this cannot close: two posts whose read-backs each lag past the
 * other's comment both read themselves the winner, and a check that lags the
 * same way passes. The rule narrows that window to the read-back and each
 * later check; the earlier comment still wins at the first read that lists
 * both, and each kind says what its callers do then (a driver stands down at
 * its next ledger beat or round boundary, a follow-up stops before its next act and the
 * dispatcher reports two markers, a duplicate announcement is withdrawn).
 *
 * Every forge call goes through `ghCall` (`shared/proc.ts`), under its
 * deadline or a shorter one the caller names (`Deadline`), and every
 * operation returns an `Outcome`
 * ([ADR-0012](../../../docs/adr/ADR-0012-failures-as-values.md)): a forge or
 * parse failure is a value, never a throw.
 */
import { type Clock, systemClock } from "../../../../../plugin/shared/clock.ts";
import { Defect } from "../../../../../plugin/shared/errors.ts";
import { ghRepoEnvFor } from "../../../../../plugin/shared/gh-repo-env.ts";
import { isRecord, valueAt } from "../../../../../plugin/shared/guards.ts";
import {
  failedBy,
  outboundOf,
} from "../../../../../plugin/shared/outbound/failure.ts";
import { ghRunFailure } from "../../../../../plugin/shared/outbound/github.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { ghCall } from "../../../../../plugin/shared/proc.ts";
import { weighedClaim } from "./shared.ts";
import {
  isAppBotLogin,
  isTrustedAuthor,
  repositoryAuthorTrust,
  verifyGitHubComments,
} from "../trusted-authors.ts";
import {
  encodeMarker,
  markerText,
  readEnvelope,
} from "../../../../../plugin/shared/records/envelope.ts";
import { recordKind } from "../../../../../plugin/shared/records/registry.ts";
import type { Writer } from "../../../../../plugin/shared/records/writer.ts";
import {
  currentIso,
  currentMs,
  parseMs,
} from "../../../../../plugin/shared/time.ts";

/** The pull request or issue a claim is made on. */
export interface ClaimTarget {
  /** `owner/name`, or `{owner}/{repo}` for the checkout's own repository, which `gh` fills in. */
  repo: string;
  number: number;
}

/** What one claim says. */
export interface ClaimRecord {
  key: string;
  generation?: number;
  /** When it was made, as an ISO 8601 time; a claim in an earlier form may carry none (`""`). */
  at: string;
  /** Who made it; absent on a claim written before claims carried the envelope. */
  writer?: Writer;
  /** The kind's own fields: data, never a command. */
  payload: Record<string, unknown>;
  /** Read through the kind's `legacy` reader. */
  legacy: boolean;
}

/** How one kind of claim is written and read. */
export interface ClaimKind {
  /** Its name in the records registry, whose version it is written in. */
  name: string;
  /** The line its comment opens with: a comment that does not open with it is no claim of this kind. */
  opens: string;
  /** The opening of the hidden marker its record is written in: `<!-- <name>`. */
  data: string;
  /**
   * The one key the kind claims on each pull request, where it has only one
   * (the follow-up's). A trusted comment of such a kind whose record does not
   * read is taken to claim that key: it holds against every later claim, and
   * a person settles it.
   */
  onlyKey?: string;
  /**
   * Why a record that reads is still not a claim of this kind (its key or
   * payload has the wrong shape, or it names another pull request than
   * `target`), or `null` when it is one.
   */
  shape?: (
    record: ClaimRecord,
    target: ClaimTarget | null,
    body: string,
  ) => string | null;
  /**
   * A claim in a form written before this one: what it says, why it does not
   * read, or `null` when the body is in no form the kind knows.
   */
  legacy?: (
    body: string,
    target: ClaimTarget | null,
  ) => Outcome<ClaimRecord, "unreadable"> | null;
}

/** One comment opening as a claim of a kind, as the forge lists it. */
export interface ListedClaim {
  id: number;
  login: string;
  association: string;
  createdAt: string;
  /** Written by the caller's own login, or by an author the forge vouches for. */
  trusted: boolean;
  /** The forge could not determine whether the author has repository write access. */
  authorityUnverified?: boolean;
  /** What it claims, or why its record does not read. */
  record: Outcome<ClaimRecord, "unreadable">;
}

/** A trusted claim, as the rule weighs it. */
export interface Claim extends ClaimRecord {
  id: number;
  login: string;
  createdAt: string;
  /** Set on a trusted comment of a one-key kind whose record does not read: why. It still claims that key. */
  unreadable?: string;
}

/** What `arbitrate` needs of a claim. */
export interface Arbitrable {
  id: number;
  key: string;
  generation?: number;
  /** When the forge created the comment, as an ISO 8601 time; lapse compares this, never the author-written record's `at`. */
  createdAt: string;
  /** The claim's own fields, for a kind whose lapse window its claims name. */
  payload?: Record<string, unknown>;
}

/** The rule's settings for one kind. */
export interface ClaimRule {
  /** A winner lapses when a later claim on its key and generation was made more than this many milliseconds after it; a function reads the window from the winner. */
  lapseMs?: number | ((winner: Arbitrable) => number);
  /** How many more reads a read-back makes while the listing does not show the caller's own comment. */
  retries?: number;
  /** The wait before each of those reads, in milliseconds. */
  delayMs?: number;
}

/** A claim to post. */
export interface ClaimDraft {
  key: string;
  generation?: number;
  writer: Writer;
  /** When it is made; now when absent. */
  at?: string;
  payload: Record<string, unknown>;
  /** What a person reads, after the record. */
  text: string;
}

/** A claim as its poster made it: what the read-back weighs it as when the listing does not show it. */
export type Posted = Arbitrable;

/** How the caller's claim stands after a read. */
export interface Standing {
  /**
   * `holds`: the caller's own claim wins its key and generation; `lost-to`:
   * another claim does (`winner`); `lost`: the caller holds nothing and no
   * one beat it, because its comment is not listed or no longer reads as a
   * claim on the key (`reason`).
   */
  verdict: "holds" | "lost-to" | "lost";
  /** The claim that holds the key: the caller's own, or the one it lost to. */
  winner: Claim | null;
  /** The caller's own comment as the read lists it, trusted or not; `null` when it is not listed. */
  own: ListedClaim | null;
  reason: string;
  /** Every comment of the kind the read listed, earliest first. */
  listing: ListedClaim[];
}

/** A forge call's deadline: `GH_CALL_TIMEOUT`'s, or `timeoutSec` seconds where that is shorter. */
export interface Deadline {
  timeoutSec?: number;
}

/** The settings a read takes: the caller's own login, the rule, a clock for the read-back's waits, and each call's deadline. */
export interface ReadOptions extends Deadline {
  self?: string | null;
  rule?: ClaimRule;
  clock?: Pick<Clock, "sleep">;
}

/** How often, and how long apart, a read-back reads again by default. */
const RETRIES = 3;
const DELAY_MS = 2_000;
const MAX_RETRIES = 20;
const MAX_DELAY_MS = 60_000;

/** `value` as a whole number from 0 to `max`; `fallback` when it is absent or not a finite number. */
function boundedInt(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(0, Math.trunc(value)));
}

const dataName = (kind: ClaimKind): string => kind.data.replace(/^<!--\s*/, "");

/** The schema version `kind` is written in, from the registry. */
function versionOf(kind: ClaimKind): number {
  const registered = recordKind(kind.name);
  if (registered === undefined || registered.key === undefined)
    throw new Defect(`${kind.name} is not a registered claim kind`);
  return registered.version;
}

/** A draft with its time fixed: now, when it named none. */
function stamped(draft: ClaimDraft): ClaimDraft & { at: string } {
  return { ...draft, at: draft.at ?? currentIso() };
}

/** The comment body for `draft`. A draft that breaks the envelope's strict form is a defect, and throws. */
export function claimBody(kind: ClaimKind, draft: ClaimDraft): string {
  const { key, generation, writer, at, payload, text } = stamped(draft);
  const envelope = {
    kind: kind.name,
    v: versionOf(kind),
    key,
    writer,
    at,
    ...(generation === undefined ? {} : { generation }),
  };
  return [kind.opens, encodeMarker(dataName(kind), envelope, payload), text]
    .join("\n")
    .trimEnd();
}

/** Whether `body` opens with the kind's line; a quotation of it mid-body does not. */
function opensAs(kind: ClaimKind, body: string): boolean {
  return body.replaceAll("\r", "").trimStart().startsWith(kind.opens);
}

/**
 * The record in a claim's data block when it is in this version's form;
 * `null` when it is in an earlier form (no envelope, or an older version).
 */
function currentRecord(
  kind: ClaimKind,
  json: string,
): Outcome<ClaimRecord, "unreadable"> | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return failed("unreadable", "its record is not JSON");
  }
  if (!isRecord(value) || !("kind" in value)) return null;
  const read = readEnvelope(value, kind.name);
  if (!read.ok)
    return failed(
      "unreadable",
      `its record does not read: ${read.failure.reason}`,
    );
  const { envelope, payload } = read.value;
  if (envelope.v < versionOf(kind)) return null;
  return ok({
    key: envelope.key,
    ...(envelope.generation === undefined
      ? {}
      : { generation: envelope.generation }),
    at: envelope.at,
    writer: envelope.writer,
    payload,
    legacy: false,
  });
}

/**
 * What a comment claims: its record, why it does not read, or `null` when it
 * does not open as a claim of `kind`. `target` is the pull request it was read
 * on, for a legacy form that names one.
 */
export function readClaim(
  kind: ClaimKind,
  body: string,
  target: ClaimTarget | null = null,
): Outcome<ClaimRecord, "unreadable"> | null {
  if (!opensAs(kind, body)) return null;
  const text = body.replaceAll("\r", "");
  const data = markerText(text, dataName(kind));
  const read =
    (data.ok ? currentRecord(kind, data.value) : null) ??
    kind.legacy?.(text, target) ??
    failed("unreadable", `it does not read as a ${kind.name} claim`);
  const fault = read.ok
    ? (kind.shape?.(read.value, target, text) ?? null)
    : null;
  return fault === null ? read : failed("unreadable", fault);
}

/**
 * The winners under the rule: of the claims on each key and generation, the
 * earliest comment, unless a later claim on it was made more than the lapse
 * window after it, which then wins in its place. Earliest first.
 */
export function arbitrate<T extends Arbitrable>(
  claims: readonly T[],
  rule: Pick<ClaimRule, "lapseMs"> = {},
): T[] {
  const winners = new Map<string, T>();
  for (const c of [...claims].sort((a, b) => a.id - b.id)) {
    const group = `${c.key}\n${c.generation ?? ""}`;
    const winner = winners.get(group);
    if (winner === undefined || lapsed(winner, c, rule.lapseMs))
      winners.set(group, c);
  }
  return [...winners.values()].sort((a, b) => a.id - b.id);
}

function lapsed(
  winner: Arbitrable,
  later: Arbitrable,
  lapseMs: ClaimRule["lapseMs"],
) {
  if (lapseMs === undefined) return false;
  const window = typeof lapseMs === "function" ? lapseMs(winner) : lapseMs;
  return parseMs(later.createdAt) - parseMs(winner.createdAt) > window;
}

/**
 * A listed comment as the rule weighs it, or `null` when it does not claim
 * anything it can weigh. A claim whose author's authority the read could not
 * settle is weighed like a trusted one for every kind, a one-key kind's
 * included: ignoring it would let a competing credential post and then act
 * on the key and generation an app bot already holds, or run a follow-up
 * beside the app's or again after it. A takeover past the lapse window and
 * a person are how such a claim is reconciled.
 */
function weighed(kind: ClaimKind, c: ListedClaim): Claim | null {
  if (!weighedClaim(c)) return null;
  const who = { id: c.id, login: c.login, createdAt: c.createdAt };
  if (c.record.ok) return { ...c.record.value, ...who };
  if (kind.onlyKey === undefined) return null;
  return {
    ...who,
    key: kind.onlyKey,
    at: c.createdAt,
    payload: {},
    legacy: false,
    unreadable: c.record.failure.reason,
  };
}

/** The weighed claims of a listing on `key` (and `generation`, where given), earliest first. */
function claimsOn(
  kind: ClaimKind,
  listing: readonly ListedClaim[],
  key: string,
  generation?: number,
): Claim[] {
  return listing
    .map((c) => weighed(kind, c))
    .filter(
      (c): c is Claim =>
        c !== null &&
        c.key === key &&
        (generation === undefined || c.generation === generation),
    );
}

/** One `gh` call's output, or why it failed, carrying the call's failure class. */
async function gh(
  args: string[],
  stdin?: string,
  deadline: Deadline = {},
  repo?: string,
): Promise<Outcome<string, "forge">> {
  const began = currentMs();
  const r = await ghCall(args, {
    stderr: "pipe",
    ...(repo === undefined || repo === "{owner}/{repo}"
      ? {}
      : { env: ghRepoEnvFor(repo) }),
    ...(stdin === undefined ? {} : { stdin }),
    ...(deadline.timeoutSec === undefined
      ? {}
      : { timeoutSec: deadline.timeoutSec }),
  });
  if (r.code === 0) return ok(r.stdout);
  const last = r.stderr.trim().split("\n").at(-1) ?? "";
  const reason = [`gh exited ${r.code}`, last].filter(Boolean).join(": ");
  const outbound = ghRunFailure(r, currentMs() - began);
  return outbound === null
    ? failed("forge", reason)
    : failedBy("forge", outbound, reason);
}

const textOf = (v: unknown): string => (typeof v === "string" ? v : "");

/** Whether `v` is a forge creation time the rule can order claims by. */
function readableCreatedAt(v: unknown): v is string {
  return typeof v === "string" && v !== "" && Number.isFinite(parseMs(v));
}

/** The login the forge names a comment's author by, or `""` when it names none. */
function authorLogin(c: unknown): string {
  if (!isRecord(c)) return "";
  const user = isRecord(c.user) ? c.user : undefined;
  return user === undefined ? "" : textOf(user.login);
}

/** One comment of a listing page, when it opens as a claim of `kind`. */
function listed(
  kind: ClaimKind,
  c: unknown,
  target: ClaimTarget,
  self: string | null,
): ListedClaim | null {
  if (!isRecord(c) || typeof c.id !== "number") return null;
  const record = readClaim(kind, textOf(c.body), target);
  if (record === null) return null;
  const login = authorLogin(c);
  const association = textOf(c.author_association);
  return {
    id: c.id,
    login,
    association,
    createdAt: textOf(c.created_at),
    trusted: isTrustedAuthor(
      login,
      association,
      self,
      c.authorRepositoryWriter === true,
    ),
    ...(c.authorRepositoryWriter === null ? { authorityUnverified: true } : {}),
    record,
  };
}

/** The comments of `--paginate --slurp` pages, or why they are not a listing. */
function pagesOf(stdout: string): Outcome<unknown[], "unreadable"> {
  let pages: unknown;
  try {
    pages = JSON.parse(stdout);
  } catch {
    return failed("unreadable", "the comment listing is not JSON");
  }
  const all = Array.isArray(pages) ? pages : [pages];
  if (!all.every(Array.isArray))
    return failed("unreadable", "the comment listing is not a list");
  return ok(all.flat());
}

/**
 * The comments of a listing already read (the forge's issue-comment
 * objects) that open as a claim of `kind`, trusted or not, earliest first:
 * for a reader that reads a pull request's comments once and shares them
 * between several kinds.
 */
function listedFrom(
  kind: ClaimKind,
  comments: readonly unknown[],
  target: ClaimTarget,
  self: string | null = null,
): ListedClaim[] {
  return comments
    .map((c) => listed(kind, c, target, self))
    .filter((c): c is ListedClaim => c !== null)
    .sort((a, b) => a.id - b.id);
}

/**
 * Every comment on `target`, as the forge's issue-comment objects, or why
 * they could not be read.
 */
async function listComments(
  target: ClaimTarget,
  deadline: Deadline = {},
): Promise<Outcome<unknown[], "unreadable">> {
  const r = await gh(
    [
      "api",
      "--paginate",
      "--slurp",
      `repos/${target.repo}/issues/${target.number}/comments?per_page=100`,
    ],
    undefined,
    deadline,
    target.repo,
  );
  if (!r.ok) {
    const reason = `the comments could not be read (${r.failure.reason})`;
    const outbound = outboundOf(r.failure);
    return outbound === null
      ? failed("unreadable", reason)
      : failedBy("unreadable", outbound, reason);
  }
  return pagesOf(r.value);
}

/** Every comment on `target` that opens as a claim of `kind`, trusted or not, earliest first; or why they could not be read. */
export async function list(
  target: ClaimTarget,
  kind: ClaimKind,
  self: string | null = null,
  deadline: Deadline = {},
): Promise<Outcome<ListedClaim[], "unreadable">> {
  const comments = await listComments(target, deadline);
  if (!comments.ok) return comments;
  const verified = await verifyGitHubComments(
    comments.value,
    repositoryAuthorTrust(target.repo, deadline),
    (c) => isRecord(c) && readClaim(kind, textOf(c.body), target) !== null,
    self,
  );
  // A relevant claim whose writer could not be verified is not the same as
  // an untrusted claim.  Ignoring it would let a competing claim win while
  // the authority of the first one is unknown.
  // An app bot's permission can never be read by a credential other than its
  // own, so failing on its claim would leave the pull request's claims
  // unreadable to every other credential for good. Its claim stays listed
  // with its authority unverified, weighed for the key it names but never
  // acted on as another reader's own.
  const relevant = verified.filter(
    (comment) =>
      isRecord(comment) &&
      readClaim(kind, textOf(comment.body), target) !== null,
  );
  if (
    relevant.some(
      (comment) =>
        isRecord(comment) &&
        comment.authorRepositoryWriter === null &&
        !isAppBotLogin(authorLogin(comment)),
    )
  )
    return failed(
      "unreadable",
      "a relevant claim author's repository permission could not be verified",
    );
  // A claim with no readable creation time cannot be ordered against another:
  // ignoring it would let a later claim win unseen, and ordering it as though
  // its time were zero would let an abandoned winner hold the key forever.
  if (
    relevant.some(
      (comment) => !readableCreatedAt(valueAt(comment, "created_at")),
    )
  )
    return failed(
      "unreadable",
      "a relevant claim's forge creation time could not be read",
    );
  return ok(listedFrom(kind, verified, target, self));
}

/**
 * How the claim `posted` stands in `listing`. The rule weighs the caller's
 * claim as it was posted whether or not the listing shows it, so a claim
 * that beat it is seen at once; the caller holds the key only when the
 * listing shows its comment as a trusted claim on it.
 */
export function standing(
  kind: ClaimKind,
  listing: ListedClaim[],
  posted: Posted,
  rule: ClaimRule = {},
): Standing {
  const own = listing.find((c) => c.id === posted.id) ?? null;
  const rivals = claimsOn(kind, listing, posted.key, posted.generation);
  const mine = rivals.find((c) => c.id === posted.id) ?? null;
  const pool: Arbitrable[] = [
    ...rivals.filter((c) => c.id !== posted.id),
    mine ?? posted,
  ];
  const [first] = arbitrate(pool, rule);
  const beaten = rivals.find((c) => c.id === first?.id && c.id !== posted.id);
  const base = { own, listing, reason: "" };
  if (beaten !== undefined)
    return { ...base, verdict: "lost-to", winner: beaten };
  if (mine !== null) return { ...base, verdict: "holds", winner: mine };
  return {
    ...base,
    verdict: "lost",
    winner: null,
    reason:
      own === null
        ? `the listing does not show comment ${posted.id}`
        : `comment ${posted.id} no longer reads as a trusted ${kind.name} claim on ${posted.key}`,
  };
}

/**
 * Read the claims back after posting `posted`: how it stands, reading again
 * up to the rule's retries, its delay apart, while the listing does not show
 * the caller's comment and no other claim has beaten it. A read that fails
 * is why the standing is unknown.
 */
export async function readBack(
  target: ClaimTarget,
  kind: ClaimKind,
  posted: Posted,
  opts: ReadOptions = {},
): Promise<Outcome<Standing, "unreadable">> {
  const rule = opts.rule ?? {};
  const retries = boundedInt(rule.retries, RETRIES, MAX_RETRIES);
  const delayMs = boundedInt(rule.delayMs, DELAY_MS, MAX_DELAY_MS);
  const clock = opts.clock ?? systemClock;
  for (let attempt = 0; ; attempt++) {
    const listing = await list(target, kind, opts.self ?? null, opts);
    if (!listing.ok) return listing;
    const now = standing(kind, listing.value, posted, rule);
    if (now.verdict !== "lost" || now.own !== null || attempt >= retries)
      return ok(now);
    await clock.sleep(delayMs);
  }
}

/**
 * Why a post failed: `not-posted` when the forge refused it, `no-comment-id`
 * when it answered without naming the comment or a readable creation time,
 * so the comment may then stand but cannot be weighed.
 */
export type PostCode = "not-posted" | "no-comment-id";

/** The id, address and forge creation time of a comment just posted, or that the forge did not name it. */
function postedComment(
  stdout: string,
): Outcome<{ id: number; url: string; createdAt: string }, PostCode> {
  let posted: unknown;
  try {
    posted = JSON.parse(stdout);
  } catch {
    posted = null;
  }
  const id = isRecord(posted) ? posted.id : undefined;
  if (
    !isRecord(posted) ||
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0
  )
    return failed(
      "no-comment-id",
      "the forge answered the post without a usable comment id",
    );
  if (!readableCreatedAt(posted.created_at))
    return failed(
      "no-comment-id",
      "the forge answered the post without a usable comment creation time",
    );
  return ok({
    id,
    url: textOf(posted.html_url),
    createdAt: posted.created_at,
  });
}

/** A claim posted, before its read-back: its comment, and the claim the read-back weighs. */
export interface Published {
  id: number;
  url: string;
  posted: Posted;
}

/**
 * Post the claim `draft` as a comment on `target`, without reading it back:
 * for a caller with its own checks between the post and the read-back, which
 * it then makes with `readBack`. Every other caller uses `post`.
 */
export async function publish(
  target: ClaimTarget,
  kind: ClaimKind,
  draft: ClaimDraft,
  deadline: Deadline = {},
): Promise<Outcome<Published, PostCode>> {
  const claim = stamped(draft);
  const r = await gh(
    [
      "api",
      `repos/${target.repo}/issues/${target.number}/comments`,
      "--input",
      "-",
    ],
    JSON.stringify({ body: claimBody(kind, claim) }),
    deadline,
  );
  if (!r.ok) return failed("not-posted", r.failure.reason);
  const comment = postedComment(r.value);
  if (!comment.ok) return comment;
  const { key, generation } = claim;
  return ok({
    id: comment.value.id,
    url: comment.value.url,
    posted: {
      id: comment.value.id,
      key,
      createdAt: comment.value.createdAt,
      ...(generation === undefined ? {} : { generation }),
    },
  });
}

/** A claim posted and read back: its comment, and how it stands or why that is unknown. */
export interface PostedClaim extends Published {
  standing: Outcome<Standing, "unreadable">;
}

/** Post the claim `draft` on `target` and read it back. */
export async function post(
  target: ClaimTarget,
  kind: ClaimKind,
  draft: ClaimDraft,
  opts: ReadOptions = {},
): Promise<Outcome<PostedClaim, PostCode>> {
  const published = await publish(target, kind, draft, opts);
  if (!published.ok) return published;
  return ok({
    ...published.value,
    standing: await readBack(target, kind, published.value.posted, opts),
  });
}

/**
 * The re-read before an act outside the pull request: how the caller's claim,
 * comment `ownId` on `key` (and `generation`, where given), stands now. One
 * read: by now the listing shows a comment that still exists.
 */
export async function check(
  target: ClaimTarget,
  kind: ClaimKind,
  key: string,
  ownId: number,
  opts: ReadOptions & { generation?: number } = {},
): Promise<Outcome<Standing, "unreadable">> {
  const listing = await list(target, kind, opts.self ?? null, opts);
  if (!listing.ok) return listing;
  const own = listing.value.find((c) => c.id === ownId);
  const mine = claimsOn(kind, listing.value, key, opts.generation).find(
    (c) => c.id === ownId,
  );
  // A comment that is no claim on the key is weighed as one made when it was
  // posted, so a claim earlier than it is still reported as the winner.
  const posted: Posted = mine ?? {
    id: ownId,
    key,
    createdAt: own?.createdAt ?? "",
    ...(opts.generation === undefined ? {} : { generation: opts.generation }),
  };
  return ok(standing(kind, listing.value, posted, opts.rule));
}

/**
 * Rewrite the caller's own claim, comment `ownId` on `target`'s repository,
 * as `draft`: for a record whose end is written onto the claim itself, so the
 * record and its end are one comment. Its key, generation and time stay what
 * the draft carries, which the caller takes from the claim as it reads.
 */
export async function amend(
  target: Pick<ClaimTarget, "repo">,
  kind: ClaimKind,
  ownId: number,
  draft: ClaimDraft,
  deadline: Deadline = {},
): Promise<Outcome<void, "not-amended">> {
  const r = await gh(
    [
      "api",
      "-X",
      "PATCH",
      `repos/${target.repo}/issues/comments/${ownId}`,
      "--input",
      "-",
    ],
    JSON.stringify({ body: claimBody(kind, draft) }),
    deadline,
  );
  return r.ok ? ok(undefined) : failed("not-amended", r.failure.reason);
}

/** Delete the caller's own claim, comment `ownId` on `target`'s repository; or why it could not be. */
export async function withdraw(
  target: Pick<ClaimTarget, "repo">,
  ownId: number,
  deadline: Deadline = {},
): Promise<Outcome<void, "not-withdrawn" | "not-found">> {
  const r = await ghCall(
    [
      "api",
      "--include",
      "-X",
      "DELETE",
      `repos/${target.repo}/issues/comments/${ownId}`,
    ],
    {
      stderr: "pipe",
      ...(deadline.timeoutSec === undefined
        ? {}
        : { timeoutSec: deadline.timeoutSec }),
    },
  );
  if (r.code === 0) return ok(undefined);
  return failed(
    /^HTTP\/\S+ 404(?: |\r?$)/m.test(r.stdout) ? "not-found" : "not-withdrawn",
    `gh exited ${r.code}: ${r.stderr.trim()}`,
  );
}
