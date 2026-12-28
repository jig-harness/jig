/**
 * Open blockers on a plain claim, and a person's recorded decision to start
 * ahead of them.
 *
 * An item with an open `blocked_by` relation waits on that blocker: one
 * whose state is not completed, canceled or duplicate, or one that cannot be
 * read, since an unreadable blocker is not known to be finished. A plain
 * claim (`tracker.ts claim` without `--work-batch`) refuses such an item
 * with nothing written (`"why": "blockers"`, the blockers and the
 * consequence statement in its JSON), in a drive's pass as in an interactive
 * session: whatever started the session says nothing about the item.
 *
 * A person who knowingly decides to start the work anyway passes
 * `--override-blockers "<reason>"` (`claim-options.ts` refuses it outside an
 * interactive session). It clears that refusal and a preflight refusal its
 * command tagged `kind: blockers` (`preflight.ts`), nothing else: every other
 * refusal of the claim still stands. Before the claim writes, the open
 * blockers and the consequence statement are printed on stderr; once the
 * claim lands, Jig tries to post the override comment and add the configured
 * `do_item.override_label`. With `do_item.claim_marker`, the claim marker
 * also records the override (`claim-marker.ts`).
 *
 * Persistent records (the override comment and the claim marker) include a
 * blocker's metadata only when the tracker adapter proves
 * readers of the claimed item share visibility with the blocker
 * (`Tracker.sharesVisibility`); otherwise they keep only the blocker's key.
 * Each override attempt carries a stable attempt id in its hidden marker
 * (`<!-- jig:blocker-override {"attempt":"..."} -->`), and posting checks
 * existing trusted comments first to avoid a blind retry after a lost response.
 */
import { randomUUID } from "node:crypto";
import { OutboundError } from "../../../../../plugin/shared/outbound/failure.ts";
import { oneLine } from "../../../../../plugin/shared/repo-command.ts";
import { claimLockKey, withClaimLock } from "./claim-lock.ts";
import type { ClaimResult } from "./claim.ts";
import type { MarkerOverride } from "./claim-marker.ts";
import { UsageError } from "../../../../../plugin/shared/pickup/cli.ts";
import {
  type PoolIssue,
  type Tracker,
  TrackerRequestError,
} from "../../../../../plugin/shared/tracker/port.ts";

/** The hidden marker each blocker-override comment carries for idempotency. */
const OVERRIDE_MARKER = "jig:blocker-override";

const OVERRIDE_MARKER_START =
  /^<!--[ \t]*jig:blocker-override(?=[ \t:{]|-->|$)/;
const OVERRIDE_MARKER_LINE =
  /^<!--[ \t]*jig:blocker-override[ \t]+\{[ \t]*"attempt"[ \t]*:[ \t]*"([\w.-]+)"[ \t]*\}[ \t]*-->[ \t]*$/;

/** The state types in which a blocker no longer holds an item back. */
const FINISHED = ["completed", "canceled", "duplicate"];

/** Whether a blocker still holds its item back: open, or unreadable. */
function blockerHolds(issue: PoolIssue | null): boolean {
  return issue === null || !FINISHED.includes(issue.state.type);
}

/** One open blocker as the claim read it; an unreadable one has only its key. */
export interface OpenBlocker {
  key: string;
  title: string | null;
  /** The tracker's name for its state; `null` when it could not be read. */
  state: string | null;
  assignee: string | null;
  /**
   * True when the tracker adapter proved readers of the claimed item can
   * also see this blocker; absent or false means persistent records keep
   * only `key` and redact its metadata.
   */
  sharedVisibility?: boolean;
}

/** What an override records: who started the item, why, and what it was started ahead of. */
export interface BlockerOverride {
  /** Stable id for this override attempt, carried in the comment marker for idempotent retries. */
  attempt?: string;
  reason: string;
  /** The tracker identity the claim acts as: in an interactive session, the person's. */
  person: string;
  blockers: OpenBlocker[];
  /** The preflight command's blocker refusal the override cleared, when it refused. */
  preflight?: string;
}

/** Whether the override comment landed, definitely did not, or cannot be confirmed safely. */
export type OverrideCommentOutcome =
  | { status: "posted"; posted: true; attempt: string; alreadyPresent?: true }
  | {
      status: "not_posted";
      posted: false;
      attempt: string;
      marker: string;
      reason: string;
    }
  | {
      status: "indeterminate";
      posted: false;
      attempt: string;
      marker: string;
      reason: string;
    };

/** What the claim's JSON says of an override, once the claim landed. */
export interface OverrideReport extends BlockerOverride {
  attempt: string;
  comment: OverrideCommentOutcome;
  label?:
    | { name: string; added: true }
    | { name: string; added: false; reason: string };
}

/** The one statement of what starting ahead of open blockers risks. */
export const OVERRIDE_CONSEQUENCE =
  "Starting ahead of open blockers: the work may depend on changes that do not exist yet or may still change, may need rework when they land, and may not be safe to merge before them.";

type BlockerTracker = Pick<
  Tracker,
  "listRelations" | "poolIssue" | "sharesVisibility"
>;

/** Text safe to display in a terminal or Markdown record. */
const plain = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();

/** The hidden marker line for one override attempt id. */
export function overrideMarkerLine(attempt: string): string {
  return `<!-- ${OVERRIDE_MARKER} ${JSON.stringify({ attempt: plain(attempt) })} -->`;
}

/**
 * A marker is a single footer line. Inline mentions, quotations and examples
 * with following prose are ordinary comment text.
 */
export function overrideAttemptInBody(body: string): string | null {
  const lines = body.trimEnd().split(/\r?\n/);
  const footer = lines.at(-1) ?? "";
  if (!OVERRIDE_MARKER_START.test(footer)) return null;
  const attempt = OVERRIDE_MARKER_LINE.exec(footer)?.[1];
  if (
    attempt === undefined ||
    lines.filter((line) => OVERRIDE_MARKER_START.test(line)).length !== 1
  )
    throw new UsageError(
      `the comment body carries a malformed or repeated ${OVERRIDE_MARKER} footer; end the comment with one line of the form ${overrideMarkerLine("attempt-id")}`,
    );
  return attempt;
}

/** The item's open and unreadable blockers, in the order its relations list them. */
export async function openBlockers(
  tracker: BlockerTracker,
  key: string,
): Promise<OpenBlocker[]> {
  const out: OpenBlocker[] = [];
  for (const relation of await tracker.listRelations(key)) {
    if (relation.type !== "blocked_by") continue;
    const blocker = await tracker.poolIssue(relation.issue);
    if (!blockerHolds(blocker)) continue;
    const sharedVisibility =
      tracker.sharesVisibility?.(key, relation.issue) === true;
    out.push({
      key: relation.issue,
      title: blocker?.title ?? null,
      state: blocker?.state.name ?? null,
      assignee: blocker?.assignee?.name ?? null,
      sharedVisibility,
    });
  }
  return out;
}

const named = (b: OpenBlocker) =>
  b.state === null
    ? `${plain(b.key)} (unreadable)`
    : `${plain(b.key)} (${plain(b.state)})`;

/** The refusal of a plain claim of an item with open blockers: nothing was written. */
function blockersRefusal(
  key: string,
  blockers: OpenBlocker[],
  interactive: boolean,
): ClaimResult {
  const waits = `${plain(key)} waits on ${blockers.map(named).join(", ")}`;
  return {
    outcome: "refused",
    issue: key,
    why: "blockers",
    ...(interactive ? { overridable: true as const } : {}),
    reason: interactive
      ? `${waits}: a person may start it ahead of them with --override-blockers "<reason>"`
      : `${waits}: only a person in an interactive session may start it ahead of them`,
    blockers,
    consequence: OVERRIDE_CONSEQUENCE,
  };
}

/** Inline code keeps references, mentions and Markdown punctuation literal. */
function literal(text: string): string {
  const line = plain(text);
  if (line === "") return "";
  const longest = (line.match(/`+/g) ?? []).reduce(
    (max, run) => Math.max(max, run.length),
    0,
  );
  const delimiter = "`".repeat(longest + 1);
  return longest === 0
    ? `${delimiter}${line}${delimiter}`
    : `${delimiter} ${line} ${delimiter}`;
}

/** One line describing a blocker, using the renderer of the destination. */
function blockerLine(b: OpenBlocker, render = plain): string {
  const key = render(b.key);
  if (b.state === null) return `${key}: could not be read`;
  const title = b.title === null ? "" : ` "${render(oneLine(plain(b.title)))}"`;
  const who =
    b.assignee === null ? "unassigned" : `assigned to ${render(b.assignee)}`;
  return `${key}${title}: ${render(b.state)}, ${who}`;
}

/** A persistent comment limits metadata to blockers with shared visibility. */
function persistentBlockerLine(b: OpenBlocker): string {
  return b.sharedVisibility === true ? blockerLine(b, literal) : literal(b.key);
}

/** What the claim prints on stderr before an overridden claim writes. */
export function overrideStatement(
  key: string,
  override: BlockerOverride,
): string {
  return [
    `${plain(key)} will be claimed ahead of its blockers on ${plain(override.person)}'s decision: ${plain(override.reason)}`,
    ...override.blockers.map((b) => `  blocked by ${blockerLine(b)}`),
    ...(override.preflight === undefined
      ? []
      : [`  the repository's preflight check: ${plain(override.preflight)}`]),
    OVERRIDE_CONSEQUENCE,
  ].join("\n");
}

/** The comment that records the override on the item. */
export function overrideComment(
  key: string,
  override: BlockerOverride,
  attempt: string = override.attempt ?? randomUUID(),
): string {
  return [
    "## Blocker override",
    "",
    `${literal(override.person)} started ${literal(key)} ahead of its open blockers: ${literal(override.reason)}`,
    "",
    ...override.blockers.map((b) => `- ${persistentBlockerLine(b)}`),
    ...(override.preflight === undefined
      ? []
      : [
          `- the repository's preflight check refused the claim on blockers (its message is not recorded)`,
        ]),
    "",
    OVERRIDE_CONSEQUENCE,
    "",
    overrideMarkerLine(attempt),
    "",
  ].join("\n");
}

/** The claim marker's payload fields for an override: none without one. */
export function markerOverride(override: BlockerOverride | null): {
  override?: MarkerOverride;
} {
  if (override === null) return {};
  return {
    override: {
      ...(override.attempt === undefined ? {} : { attempt: override.attempt }),
      reason: override.reason,
      person: override.person,
      blockers: override.blockers.map((b) => ({
        key: b.key,
        state: b.sharedVisibility === true ? b.state : null,
      })),
      ...(override.preflight === undefined ? {} : { preflight: "blockers" }),
    },
  };
}

export type BlockerGate =
  | { refusal: ClaimResult }
  | { override: BlockerOverride | null };

export interface GateInput {
  /** The claim reads blockers at all: a plain claim, not a work-batch member's. */
  applies: boolean;
  /**
   * A person is there to override a refusal: an interactive session
   * (`JIG_LAUNCH` unset). Elsewhere the refusal stands and is not marked
   * overridable.
   */
  interactive: boolean;
  /** `--override-blockers`' reason, when the person gave one. */
  reason: string | undefined;
  /** The preflight command's blocker refusal the reason clears, when it refused. */
  preflight: string | null;
  /** The identity the override is recorded under, read only for an override. */
  person: () => Promise<string>;
  /**
   * The refusal the claim would meet before it writes whatever its blockers
   * (`claim.ts`'s `refusalBeforeWrite`), read only when it has open
   * blockers and no override, so a refusal is offered for override only
   * when the override could succeed.
   */
  admission: () => Promise<ClaimResult | null>;
  say?: (line: string) => void;
}

/**
 * Before the claim lock and any write: refuse a plain claim of an item with
 * open blockers, unless the person overrides them, in which
 * case the blockers and the consequence are printed and the override
 * returned for the claim to record. A refusal the claim would meet anyway
 * (the item in progress, in `pr_open`, outside `do_item.claim_from`, or
 * someone else's) is returned instead of the blockers', so an overridable
 * refusal is one an override clears.
 */
export async function blockerGate(
  tracker: BlockerTracker,
  key: string,
  input: GateInput,
): Promise<BlockerGate> {
  if (!input.applies) return { override: null };
  const blockers = await openBlockers(tracker, key);
  if (input.reason === undefined) {
    if (blockers.length === 0) return { override: null };
    const anyway = await input.admission();
    return {
      refusal: anyway ?? blockersRefusal(key, blockers, input.interactive),
    };
  }
  if (blockers.length === 0 && input.preflight === null) {
    (input.say ?? console.error)(
      `${plain(key)} has no open blockers: --override-blockers overrides nothing, and the claim goes on as any other`,
    );
    return { override: null };
  }
  const override: BlockerOverride = {
    attempt: randomUUID(),
    reason: input.reason.trim(),
    person: await input.person(),
    blockers,
    ...(input.preflight === null ? {} : { preflight: input.preflight }),
  };
  (input.say ?? console.error)(overrideStatement(key, override));
  return { override };
}

/**
 * A preflight refusal as the claim returns it. One the command tagged as for
 * blockers alone stays overridable only where the gate applies, in an
 * interactive session, and the
 * claim would not refuse anyway; elsewhere the override cannot clear it, so
 * it is not marked.
 */
export async function preflightRefusal(
  refusal: ClaimResult,
  input: Pick<GateInput, "applies" | "interactive" | "admission">,
): Promise<ClaimResult> {
  if (refusal.outcome !== "refused" || refusal.overridable !== true)
    return refusal;
  if (!input.applies || !input.interactive) {
    const { overridable: _dropped, ...unmarked } = refusal;
    return unmarked;
  }
  return (await input.admission()) ?? refusal;
}

const reasonOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Whether an error proves the comment write never reached the tracker. */
function isDefinitelyUnsent(error: unknown): boolean {
  if (error instanceof TrackerRequestError) return true;
  if (error instanceof OutboundError && !error.sent)
    return (
      error.code === "rate-limited" ||
      error.code === "unauthorized" ||
      error.code === "not-found"
    );
  return false;
}

/** Whether a trusted comment on `key` already carries `attempt`. */
async function hasTrustedAttempt(
  tracker: Pick<Tracker, "issueComments">,
  key: string,
  attempt: string,
): Promise<boolean> {
  const { comments } = await tracker.issueComments(key);
  for (const comment of comments) {
    if (!comment.trusted) continue;
    try {
      if (overrideAttemptInBody(comment.body) === attempt) return true;
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      console.error(
        "Ignoring a malformed blocker override footer in a trusted tracker comment.",
      );
    }
  }
  return false;
}

/**
 * Post an override comment for `attempt`: read trusted comments
 * first to skip an existing record, refuse to post
 * when comments cannot be read (`indeterminate`), and reconcile against
 * trusted comments when a post fails ambiguously after sending.
 */
export async function ensureOverrideComment(
  tracker: Pick<Tracker, "issueComments" | "postComment">,
  key: string,
  body: string,
  attempt: string,
): Promise<OverrideCommentOutcome> {
  const marker = overrideMarkerLine(attempt);
  try {
    if (await hasTrustedAttempt(tracker, key, attempt))
      return { status: "posted", posted: true, attempt, alreadyPresent: true };
  } catch (error) {
    return {
      status: "indeterminate",
      posted: false,
      attempt,
      marker,
      reason: `could not inspect existing trusted comments before posting attempt ${attempt}: ${reasonOf(error)}`,
    };
  }
  try {
    await tracker.postComment(key, body);
    return { status: "posted", posted: true, attempt };
  } catch (error) {
    const writeReason = reasonOf(error);
    if (isDefinitelyUnsent(error))
      return {
        status: "not_posted",
        posted: false,
        attempt,
        marker,
        reason: writeReason,
      };
    try {
      if (await hasTrustedAttempt(tracker, key, attempt))
        return {
          status: "posted",
          posted: true,
          attempt,
          alreadyPresent: true,
        };
      return {
        status: "indeterminate",
        posted: false,
        attempt,
        marker,
        reason: `${writeReason} (the comment may have landed before its response was lost; attempt ${attempt} was not seen among trusted comments)`,
      };
    } catch (readError) {
      return {
        status: "indeterminate",
        posted: false,
        attempt,
        marker,
        reason: `${writeReason} (could not inspect trusted comments to verify attempt ${attempt}: ${reasonOf(readError)})`,
      };
    }
  }
}

/** Retry an override under the same local issue lock as the initial write. */
export async function retryOverrideComment(
  tracker: Pick<Tracker, "adapter" | "team" | "issueComments" | "postComment">,
  key: string,
  body: string,
  attempt: string,
): Promise<OverrideCommentOutcome> {
  const result = await withClaimLock(
    claimLockKey(tracker, key),
    key,
    async () => ({
      outcome: "checked" as const,
      comment: await ensureOverrideComment(tracker, key, body, attempt),
    }),
  );
  return result.outcome === "checked"
    ? result.comment
    : {
        status: "indeterminate",
        posted: false,
        attempt,
        marker: overrideMarkerLine(attempt),
        reason: result.reason,
      };
}

/**
 * Record a landed claim's override on the item: an attempt-marked comment, then
 * the repository's override label where it sets one. Neither undoes the claim
 * when it fails; the report says what was not recorded.
 */
export async function recordOverride(
  tracker: Pick<Tracker, "issueComments" | "postComment" | "updateIssue">,
  key: string,
  override: BlockerOverride,
  label: string | null,
): Promise<OverrideReport> {
  const attempt = override.attempt ?? randomUUID();
  const body = overrideComment(key, override, attempt);
  const comment = await ensureOverrideComment(tracker, key, body, attempt);
  const recorded = { ...override, attempt };
  if (label === null) return { ...recorded, comment };
  try {
    await tracker.updateIssue(key, { addLabels: [label] });
    return { ...recorded, comment, label: { name: label, added: true } };
  } catch (error) {
    return {
      ...recorded,
      comment,
      label: { name: label, added: false, reason: reasonOf(error) },
    };
  }
}

/** The claim's result with what it recorded of an override; unchanged without one. */
export async function withOverrideRecorded<R extends ClaimResult>(
  tracker: Pick<Tracker, "issueComments" | "postComment" | "updateIssue">,
  result: R,
  override: BlockerOverride | null,
  label: string | null,
  say: (line: string) => void = console.error,
): Promise<R | (R & { override: OverrideReport })> {
  if (override === null || result.outcome !== "claimed") return result;
  const report = await recordOverride(tracker, result.issue, override, label);
  if (!report.comment.posted)
    say(
      report.comment.status === "indeterminate"
        ? `the override comment for ${plain(result.issue)} (attempt ${report.attempt}) could not be confirmed: ${plain(report.comment.reason)}`
        : `the override of ${plain(result.issue)}'s blockers was not recorded in a comment (attempt ${report.attempt}): ${plain(report.comment.reason)}`,
    );
  if (report.label !== undefined && !report.label.added)
    say(
      `the label ${plain(report.label.name)} was not added to ${plain(result.issue)}: ${plain(report.label.reason)}`,
    );
  return { ...result, override: report };
}
