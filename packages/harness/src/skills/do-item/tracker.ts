/**
 * Tracker operations from the command line, through the consumer's tracker
 * (`issue_tracker` in `.config/jig.yaml`).
 *
 * Usage:
 *     jig skill do-item tracker children <issue-key>
 *     jig skill do-item tracker transition <issue-key> <canonical-state> [--post-merge]
 *     jig skill do-item tracker post-merge                   # where the post-merge rule stops
 *     jig skill do-item tracker claim <issue-key> [--override-blockers <reason> | --override-blockers-file <path>] [--work-batch]
 *     jig skill do-item tracker comment <issue-key> --body-file body.md
 *     jig skill do-item tracker states                       # canonical → tracker names
 *     jig skill do-item tracker issue-states                 # item keys on stdin → open/closed
 *     jig skill do-item tracker labels                       # label role → tracker labels
 *     jig skill do-item tracker create --input issue.json
 *     jig skill do-item tracker update <issue-key> --input patch.json
 *     jig skill do-item tracker search [--include-closed] [--] <text>
 *     jig skill do-item tracker relations <issue-key>
 *     jig skill do-item tracker relate <issue-key> <blocks|related|duplicate> <target-key>
 *     jig skill do-item tracker unrelate <issue-key> blocks <target-key>
 *     jig skill do-item tracker migrate-relations [--dry-run]
 *     jig skill do-item tracker sync-plan-blocks <epic-key> [--dry-run]
 *     jig skill do-item tracker available-labels             # every label issues can carry
 *     jig skill do-item tracker facet-stores                 # where type, priority and size are kept
 *     jig skill do-item tracker footprint <issue-key> [--input prediction.json]
 *     jig skill do-item tracker attachments <issue-key>      # the files attached to an issue
 *     jig skill do-item tracker attach <issue-key> --input attachment.json
 *     jig skill do-item tracker fetch-attachment <issue-key> <attachment-id> --out <file>
 *
 * `issue-states` reads item keys, one per line, and prints each key's
 * current state as `open`, `closed` (completed, canceled or duplicate) or
 * `not_found`: the live half of M4's deferral check reads it. A key the
 * tracker answers without a state category, or with one that is neither open
 * (triage, backlog, unstarted, started) nor closed, is an error, never `open`.
 *
 * `claim` starts an issue for the identity the tracker's credential acts
 * as: it refuses an issue already in `in_progress`, in `pr_open` or
 * `blocked`, or assigned to anyone else (exit 3, nothing written), assigns it to that identity and moves it
 * to `in_progress`, then reads it again and stands down (exit 4) when
 * another claim landed first. The reason is printed on stderr and in the
 * JSON on stdout. Claim lock contention exits 12 with `"why": "lock"` and no write.
 *
 * Where the branch the item's work merges into (the base the default
 * branch's `pull_requests.base_rules` choose for its labels, else the
 * integration branch) sets `do_item.preflight_command`,
 * `claim` first runs it, before the claim lock and any write, with the
 * issue's `get_issue.ts` JSON on standard input: exit 0 goes on; exit 3
 * refuses (exit 3 here, the command's first line of output the reason,
 * an `updatedAt` in the JSON); any other
 * exit, or a run past its deadline, refuses too. Where the repository sets
 * `do_item.claim_from`, an item in a state outside it, or in a status that
 * maps to no canonical state, is refused (exit 3, `"why": "state"`). With
 * `do_item.claim_marker`, the claim posts the claim marker
 * (`shared/pickup/claim-marker.ts`) before it writes, and of the markers on the item
 * the earliest wins (`shared/pickup/claim-token.ts`): a claim that finds an earlier
 * one, or cannot post and read back its own, refuses (exit 3,
 * `"why": "marker"`, nothing written to the item). One that finds an
 * earlier one after it wrote, or no longer finds its own, settles who holds
 * the item from the attempts' outcome records without undoing its writes:
 * `"recovery": "reclaimed"` keeps the claim (exit 0), `"held"` and
 * `"unresolved"` stand it down (exit 4), the last leaving the item for a
 * person. `"marker"` in the JSON says whether the read after the write
 * confirmed it.
 *
 * A claim without `--work-batch` refuses an item with open or unreadable
 * blockers (exit 3, `"why": "blockers"`), in a drive's pass as in an
 * interactive session. In an interactive session (`JIG_LAUNCH` unset or
 * blank) a person's `--override-blockers <reason>` (`=<reason>` for one
 * that begins with `--`) clears that refusal and a preflight refusal tagged `kind: blockers`,
 * and the claim records it (`shared/pickup/blocker-override.ts`, `shared/pickup/claim-options.ts`).
 *
 * Canonical states: backlog, todo, in_progress, in_review, done, canceled,
 * and where the consumer uses them triage, pr_open, blocked, ops_pending,
 * duplicate. A transition to an optional state the consumer leaves unset
 * (`pr_open`, `blocked`) writes nothing and prints `skipped` with the reason.
 *
 * `transition … --post-merge` marks the post-merge rule's move: a move to
 * `done` is refused (exit 3, nothing written) when `do_item.post_merge_state`
 * is not `done`, or while the open issue owes an operator step
 * (`operator-steps.ts`); that refusal names `moveTo`, the state to park it in,
 * and the open `steps`. Without the flag, a person's direct move still works.
 * `post-merge` prints that policy: `{ state, closer, closing }`, `closing`
 * being the closing comment's sentence on who closes the item, or `null`.
 *
 * `create` reads `{ title, description?, labels?, type?, priority?, size?,
 * parent?, project? }`; `update` reads `{ title?, description?, type?,
 * priority?, size?, parent?, project?, addLabels?, removeLabels? }`, where
 * `parent: null` removes the parent and `type: null` or `size: null` the
 * value. Labels and the project are named; priority runs from 0 (none) to
 * 4 (low); a type or a size is a value of its facet, written to the store
 * `issue_tracker.facets` keeps it in. A key either does not know is a usage
 * error.
 *
 * `facet-stores` prints where each facet is kept and why, each named
 * store's health, and what detection and the organization's discovery saw;
 * it reads and changes nothing else.
 *
 * `relate <a> duplicate <b>` records `a` as a duplicate of `b` (the tracker
 * may close `a`). `relations` reports each relation from the issue's side:
 * `blocks`, `blocked_by`, `related`, `duplicate` (it is a duplicate of the
 * other) and `duplicated_by` (the other is a duplicate of it).
 * `unrelate <a> blocks <b>` removes the record that `a` blocks `b` and
 * prints `removed`: `false`, with nothing written, when the tracker holds
 * none, the same on every adapter.
 *
 * `migrate-relations` converts legacy GitHub comment links to native related
 * links, posts separate supersession comments and reports what it converted.
 * `--dry-run` writes nothing and reports how many writes a real run would
 * send (`writes`) and how long their pacing takes (`expectedDurationMs`).
 * A real run spaces writes at least nine seconds apart. A rate-limit refusal
 * stops the run and reports `stopped` with the issue, related keys, comment
 * when known, reason and retry time (`retryAt`) when available.
 *
 * `attach` attaches a file in the form the tracker offers (`form`: Linear
 * and Jira `upload`; GitHub Issues a `comment` carrying a text file that
 * fits one, or a `link` to the `url` the input names), reading
 * `lib/attachment-ops.ts`'s input; with `replace`, it then removes the
 * older attachments with the same file name or title, once the issue lists
 * the new one, and reports any it kept with the reason. A file the tracker
 * can hold in no form is refused (exit 3, nothing written, the reason in
 * `refused`). `fetch-attachment` writes an attachment's bytes to `--out`;
 * one the tracker only links is refused (exit 3).
 *
 * `sync-plan-blocks` writes the dependency edges of an epic's execution plan
 * as `blocks` relations the tracker lacks, so a dependency is stated in both
 * places; run it after a plan the planner did not write. A plan that carries
 * the stamp of `/jig:plan-epic` is skipped, with the reason in the report
 * (`"stamped": true`) and nothing written: run `/jig:plan-epic` on that epic.
 *
 * Output: JSON on stdout. Exit codes: 0 done, 2 usage (usage text), 1 the
 * operation failed (reason on stderr), 3 refused (a well-formed request the
 * tracker or the repository's configuration does not allow; the reason alone
 * on stderr), 4 a `claim` stood down. A failed call to the tracker exits with
 * its failure class (`shared/outbound/failure.ts`, `EXIT_OF_CLASS`), the
 * reason on stderr after the class: 5 `rate-limited` (`RATE-LIMITED until
 * <time>`), 6 `unreachable` (stderr adds "the request may have been applied"
 * when it left), 7 `too-costly`, 8 `server-fault`, 9 `unauthorized`,
 * 10 `not-found`, 11 `invalid`. 5 to 8 clear by waiting. A `create` refused
 * because a hub manages its repository then prints the way to file there
 * instead. A claim refused part way may have written its first step; the
 * dispatcher's stall check then reports the item as claimed with no session.
 */

import { jiraStateMaps } from "../../../../../plugin/shared/tracker/jira/state-maps.ts";
import { readFile } from "node:fs/promises";
import {
  EXIT_OF_CLASS,
  OutboundError,
} from "../../../../../plugin/shared/outbound/failure.ts";
import { ManagedPublication } from "../../../../../plugin/shared/outbound/publication.ts";
import { failureExit } from "../../shared/pickup/failure-exit.ts";

export { EXIT_OF_CLASS };
import {
  CLAIM_EXIT,
  type ClaimCommandResult,
  claimLockKey,
  withClaimLock,
} from "../../shared/pickup/claim-lock.ts";
import { claimIssue, refusalBeforeWrite } from "../../shared/pickup/claim.ts";
import { launchOf } from "../../../../../plugin/shared/launched-session.ts";
import { blockedClaimRefusal } from "./lib/blocked-claim.ts";
import {
  type BlockerGate,
  type BlockerOverride,
  blockerGate,
  overrideAttemptInBody,
  preflightRefusal,
  retryOverrideComment,
  withOverrideRecorded,
} from "../../shared/pickup/blocker-override.ts";
import {
  CLAIM_VALUED_OPTION,
  type ClaimOptions,
  WORK_BATCH_FLAG,
  normalizeClaimOptions,
  resolveClaimOptions,
} from "../../shared/pickup/claim-options.ts";
import { getIssue } from "./get_issue.ts";
import {
  claimPreflightCommand,
  preflightClaim,
  unreadablePreflight,
} from "./lib/preflight.ts";
import {
  type ClaimSettings,
  claimSettingsFromBase,
} from "../../shared/pickup/claim-settings.ts";
import {
  pickupHolder,
  pickupObservation,
  recordPickupHolder,
} from "../../shared/pickup/pickup-holder.ts";
import { claimWithMarkerFor } from "../../shared/pickup/claim-token.ts";
import {
  consumerRoot,
  readOverlay,
} from "../../../../../plugin/shared/consumer.ts";
import {
  formatJson,
  isPrettyJson,
} from "../../../../../plugin/shared/json-out.ts";
import { syncPlanBlocks } from "./lib/plan-blocks.ts";
import { executionPlanBlock } from "../../shared/pickup/execution-plan-block.ts";
import { UsageError } from "../../../../../plugin/shared/pickup/cli.ts";
import { startCommand } from "../../shared/pickup/start-command.ts";
import { ATTACHMENT_OPERATIONS } from "./lib/attachment-ops.ts";
import { RELATION_OPERATIONS } from "./lib/relation-ops.ts";
import { footprintOperations } from "./lib/footprint-ops.ts";
import { ownTrackerConfig } from "../../../../../plugin/shared/tracker/config.ts";
import {
  homeRepo,
  repoFromRemote,
  slug,
} from "../../../../../plugin/shared/tracker/github/refs.ts";
import {
  closerSentence,
  parsePostMerge,
} from "../../shared/pickup/post-merge.ts";
import {
  issueKeysOf,
  ANY_KEY_SOURCE,
} from "../../../../../plugin/shared/tracker/keys.ts";
import {
  CANONICAL_STATES,
  type CanonicalState,
} from "../../shared/tracker/index.ts";
import { openTracker } from "../../shared/tracker/index.ts";
import {
  CLOSED_STATE_TYPES,
  type IssuePatch,
  type NewIssue,
  OPEN_STATE_TYPES,
  RELATION_TYPES,
  type Tracker,
  UNRELATE_TYPES,
  TrackerRequestError,
} from "../../../../../plugin/shared/tracker/port.ts";
import { labelsAsConfig } from "../../../../../plugin/shared/tracker-labels.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import {
  type BranchConfig,
  type MergeTarget,
  type PolicyFailure,
  policySnapshot,
} from "../../../../../plugin/shared/repo-command.ts";
import { reviewedBranchOf } from "../../shared/drive/default-branch.ts";
import { owedBeforeClosing } from "./lib/owed-before-closing.ts";
import { trustedPolicyRemote } from "../../shared/pickup/policy-remote.ts";
import { claimKey, claimTrackerBinding } from "./lib/claim-policy.ts";

const USAGE = `usage:
  jig skill do-item tracker children <issue-key>
  jig skill do-item tracker transition <issue-key> <canonical-state>
  jig skill do-item tracker start <issue-key> ... | --stdin  --to <identity|factory> [--no-wait]
  jig skill do-item tracker claim <issue-key> [--override-blockers <reason> | --override-blockers-file <path>] [--work-batch]
                   (--override-blockers=<reason> for a reason that begins with --)
  jig skill do-item tracker comment <issue-key>   (body on stdin)
  jig skill do-item tracker states
  jig skill do-item tracker issue-states          (item keys on stdin, one per line)
  jig skill do-item tracker labels
  jig skill do-item tracker create                (new issue as JSON on stdin)
  jig skill do-item tracker update <issue-key>    (patch as JSON on stdin)
  jig skill do-item tracker search [--include-closed] [--] <text>   (-- ends the options)
  jig skill do-item tracker relations <issue-key>
  jig skill do-item tracker relate <issue-key> <${RELATION_TYPES.join("|")}> <target-key>
  jig skill do-item tracker unrelate <issue-key> <${UNRELATE_TYPES.join("|")}> <target-key>
  jig skill do-item tracker migrate-relations [--dry-run]
  jig skill do-item tracker sync-plan-blocks <epic-key> [--dry-run]
  jig skill do-item tracker available-labels
  jig skill do-item tracker facet-stores
  jig skill do-item tracker footprint <issue-key> [--input prediction.json]
  jig skill do-item tracker attachments <issue-key>
  jig skill do-item tracker attach <issue-key>    (attachment as JSON on stdin)
  jig skill do-item tracker fetch-attachment <issue-key> <attachment-id> --out <file>`;

async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

function usage(message: string): number {
  console.error(`${message}\n${USAGE}`);
  return 2;
}

export { UsageError };

/** What a JSON field must hold, and how a usage error names it. */
interface Kind {
  ok: (v: unknown) => boolean;
  want: string;
}

const TEXT: Kind = { ok: (v) => typeof v === "string", want: "a string" };
const PRIORITY: Kind = {
  ok: (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 4,
  want: "an integer from 0 (none) to 4 (low)",
};
const LABEL_NAMES: Kind = {
  ok: (v) =>
    Array.isArray(v) && v.every((l) => typeof l === "string" && l !== ""),
  want: "a list of label names",
};
const PARENT: Kind = {
  ok: (v) => v === null || typeof v === "string",
  want: "an issue key or null",
};
const FACET_VALUE: Kind = {
  ok: (v) => typeof v === "string" && v.trim() !== "",
  want: "a nonempty value of the facet",
};
const FACET_CHANGE: Kind = {
  ok: (v) => v === null || FACET_VALUE.ok(v),
  want: "a nonempty value of the facet, or null to remove it",
};

const NEW_ISSUE_FIELDS: Record<string, Kind> = {
  title: TEXT,
  description: TEXT,
  labels: LABEL_NAMES,
  type: FACET_VALUE,
  priority: PRIORITY,
  size: FACET_VALUE,
  parent: TEXT,
  project: TEXT,
};

const PATCH_FIELDS: Record<string, Kind> = {
  title: TEXT,
  description: TEXT,
  type: FACET_CHANGE,
  priority: PRIORITY,
  size: FACET_CHANGE,
  parent: PARENT,
  project: TEXT,
  addLabels: LABEL_NAMES,
  removeLabels: LABEL_NAMES,
};

/** `text` as a JSON object whose keys, and their values' kinds, `fields` allows. */
function parseObject(
  what: string,
  text: string,
  fields: Record<string, Kind>,
): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new UsageError(`${what} on stdin is not JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new UsageError(`${what} on stdin must be a JSON object`);
  for (const [key, v] of Object.entries(value)) {
    const kind = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (kind === undefined)
      throw new UsageError(
        `${what}: unknown key '${key}' (known: ${Object.keys(fields).join(", ")})`,
      );
    if (!kind.ok(v))
      throw new UsageError(`${what}: '${key}' must be ${kind.want}`);
  }
  return value as Record<string, unknown>;
}

/** The new issue `create` reads; an absent description or label list is empty. */
export function parseNewIssue(text: string): NewIssue {
  const obj = parseObject("the new issue", text, NEW_ISSUE_FIELDS);
  if (typeof obj.title !== "string" || obj.title.trim() === "")
    throw new UsageError("the new issue needs a non-empty 'title'");
  return { description: "", labels: [], ...obj, title: obj.title };
}

/** The patch `update` reads; one that changes nothing is refused. */
export function parsePatch(key: string, text: string): IssuePatch {
  const patch = parseObject(`the patch for ${key}`, text, PATCH_FIELDS);
  if (Object.values(patch).every((v) => Array.isArray(v) && v.length === 0))
    throw new UsageError(`the patch for ${key} changes nothing`);
  return patch as IssuePatch;
}

/** A lookup that cannot be answered; the operation fails rather than guess. */
class ItemStateError extends Error {}

/**
 * The shape of an item key on any tracker (`ENG-123`, `#123`), in any case:
 * the keys come from documents, which may predate the configured tracker.
 */
const ITEM_KEY = new RegExp(`^${ANY_KEY_SOURCE}$`, "i");

/** How many keys are looked up at once. */
const LOOKUPS_AT_ONCE = 4;

/** The item keys on `text`, one per line; blank lines are skipped, repeats once. */
export function parseItemKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const line of text.split(/\r\n|\r|\n/)) {
    const key = line.trim();
    if (key === "") continue;
    if (!ITEM_KEY.test(key))
      throw new UsageError(`'${key}' is not an item key like ENG-123 or #123`);
    keys.add(key);
  }
  return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Each key's state as `open`, `closed` or `not_found`. A lookup that fails,
 * or an issue the tracker reports with no state category or one it does not
 * know, fails the whole answer: a partial map would read an unanswered key as
 * a pass, and an unknown category read as open would do the same.
 */
export async function itemStates(
  tracker: Pick<Tracker, "poolIssue">,
  keys: readonly string[],
): Promise<Record<string, "open" | "closed" | "not_found">> {
  const states: Record<string, "open" | "closed" | "not_found"> = {};
  let next = 0;
  async function worker(): Promise<void> {
    while (next < keys.length) {
      const key = keys[next++] as string;
      const issue = await tracker.poolIssue(key);
      if (issue === null) {
        states[key] = "not_found";
        continue;
      }
      const type = issue.state.type;
      if ((CLOSED_STATE_TYPES as readonly string[]).includes(type))
        states[key] = "closed";
      else if ((OPEN_STATE_TYPES as readonly string[]).includes(type))
        states[key] = "open";
      else
        throw new ItemStateError(
          type === ""
            ? `${key}: the tracker reported no state category`
            : `${key}: the tracker reported the state category ${JSON.stringify(type)}, which is neither open nor closed`,
        );
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(LOOKUPS_AT_ONCE, keys.length) }, worker),
  );
  return Object.fromEntries(
    Object.entries(states).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

/** One operation: its positional arguments, its options, what it prints. */
interface Operation {
  /** How many positional arguments it takes, and how usage names them. */
  arity: number;
  takes: string;
  flags?: string[];
  input?: "input" | "body-file" | "out";
  /** Print the result indented, for a person reading a listing. */
  indent?: boolean;
  run: (args: string[], flags: Set<string>, input?: string) => Promise<unknown>;
  /** The exit code for what `run` returned, when it is not always 0. */
  exitOf?: (out: unknown) => number;
}

/** What a claim knows of the base the item's work merges into, and why that no longer holds. */
interface ItemTarget extends MergeTarget {
  /** Why the base read for the item is no longer known to be its base; `null` while it is. */
  moved: () => Promise<string | null>;
}

/**
 * What a claim knows of the base the item's work merges into: the item's
 * labels, read once, for a repository that routes items to bases by label,
 * and the forge's word on whether that base is reviewed. An item that
 * cannot be read leaves that base unknown, so the read fails rather than
 * fall back to the default branch. `moved` reads the labels again where
 * they chose the base: an item relabelled since may merge elsewhere.
 * `bound` checks the settings the labels are read with against the branch
 * that routes by them.
 */
function itemTarget(
  tracker: ReturnType<typeof openTracker>,
  key: string,
  reviewed: ReturnType<typeof reviewedBranchOf>,
  bound: (routing: BranchConfig) => Outcome<void, PolicyFailure>,
): ItemTarget {
  let labels: Promise<Outcome<readonly string[], "unreadable">> | undefined;
  const read = async (): Promise<Outcome<readonly string[], "unreadable">> => {
    try {
      const issue = await tracker.getIssue(key);
      return issue === null
        ? failed("unreadable", `${key} was not found, so its base is unknown`)
        : ok(issue.labels);
    } catch (error) {
      return failed(
        "unreadable",
        `${key} could not be read, so its base is unknown: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  return {
    itemLabels: async (routing) => {
      const checked = bound(routing);
      if (!checked.ok) return checked;
      labels ??= read();
      return labels;
    },
    reviewed,
    moved: async () => {
      const first = await labels;
      if (first === undefined || !first.ok) return null;
      const now = await read();
      if (!now.ok) return now.failure.reason;
      const before = new Set(first.value);
      const after = new Set(now.value);
      return before.size === after.size &&
        [...before].every((label) => after.has(label))
        ? null
        : `${key}'s labels, which choose its base, changed while the claim was checked: claim it again`;
    },
  };
}

/**
 * `claim`: apply the repository's start rules before taking the lock, then
 * write the claim under it.
 */
async function claim(
  key: string,
  { overrideBlockers, workBatch }: ClaimOptions,
): Promise<unknown> {
  const root = consumerRoot();
  const remote = await trustedPolicyRemote(root);
  if (!remote.ok) return unreadablePreflight(key, remote.failure.reason);
  const { name, url } = remote.value;
  const repo = url === null ? null : repoFromRemote(url);
  const remoteRepository = repo === null ? null : slug(repo);
  const config = ownTrackerConfig();
  if (config.adapter === "github" && config.github.repository === null)
    config.github.repository = slug(homeRepo(null, () => url));
  const shape = issueKeysOf(config);
  const named = claimKey(key, config);
  if (!named.ok) return unreadablePreflight(key, named.failure.reason);
  const normalized = named.value;
  const tracker = openTracker(config, root);
  const overlay = readOverlay();
  // A post-merge policy the issue link cannot honour is refused before the claim writes.
  parsePostMerge(overlay);
  const bound = (policy: BranchConfig) =>
    claimTrackerBinding(policy, config, remoteRepository);
  const target = itemTarget(
    tracker,
    normalized,
    reviewedBranchOf(root, remoteRepository),
    bound,
  );
  const policy = await policySnapshot(root, {
    ...target,
    remote: { name, cachedOnly: url === null },
  });
  const checked = policy.ok ? bound(policy.value) : policy;
  if (!checked.ok)
    return unreadablePreflight(normalized, checked.failure.reason);
  const read = claimSettingsFromBase(policy);
  if (!read.ok) return unreadablePreflight(normalized, read.failure.reason);
  const settings = read.value;
  const rules = await startRules(tracker, root, normalized, shape, {
    applies: !workBatch,
    overrideBlockers,
    claimFrom: settings.claimFrom,
    policy,
  });
  if ("refusal" in rules) return rules.refusal;
  return withClaimLock(
    claimLockKey(tracker, normalized),
    normalized,
    async () => {
      const moved = await target.moved();
      if (moved !== null) return unreadablePreflight(normalized, moved);
      const result = await writeNewClaim(
        tracker,
        root,
        normalized,
        rules.override,
        settings,
      );
      return withOverrideRecorded(
        tracker,
        result,
        rules.override,
        settings.overrideLabel,
      );
    },
  );
}

/** Recheck the tracker under the lock before writing a new claim and any required marker. */
async function writeNewClaim(
  tracker: Tracker,
  root: string,
  key: string,
  override: BlockerOverride | null,
  settings: ClaimSettings,
) {
  const blocked = await blockedClaimRefusal(tracker, key);
  if (blocked !== null) return blocked;
  const body = () =>
    claimIssue(tracker, key, { claimFrom: settings.claimFrom ?? null });
  const interactive = launchOf() === null;
  if (settings.claimMarker) {
    const observed = interactive ? await pickupObservation(root) : null;
    return claimWithMarkerFor(tracker, root, key, override, observed, body);
  }
  const result = await body();
  if (result.outcome === "claimed" && interactive) {
    const holder = await pickupHolder(root);
    if (holder.harness !== null) await recordPickupHolder(tracker, key, holder);
  }
  return result;
}

/**
 * The repository's start rules a claim checks before its lock: the
 * preflight command, the `blocked` state, then a plain claim's open
 * blockers, which the person's `--override-blockers` may clear.
 */
async function startRules(
  tracker: ReturnType<typeof openTracker>,
  root: string,
  key: string,
  shape: ReturnType<typeof issueKeysOf>,
  options: {
    applies: boolean;
    overrideBlockers: string | undefined;
    claimFrom: ClaimSettings["claimFrom"];
    policy: Awaited<ReturnType<typeof policySnapshot>>;
  },
): Promise<BlockerGate> {
  const gate = {
    applies: options.applies,
    interactive: launchOf() === null,
    admission: () =>
      refusalBeforeWrite(tracker, key, {
        claimFrom: options.claimFrom ?? null,
      }),
  };
  const command = claimPreflightCommand(options.policy);
  if (!command.ok)
    return { refusal: unreadablePreflight(key, command.failure.reason) };
  const preflight =
    command.value === null
      ? null
      : await preflightClaim(
          root,
          command.value,
          key,
          () => getIssue(key, tracker, shape),
          options.overrideBlockers !== undefined,
        );
  if (preflight !== null && preflight.outcome !== "overridden")
    return { refusal: await preflightRefusal(preflight, gate) };
  const blocked = await blockedClaimRefusal(tracker, key);
  if (blocked !== null) return { refusal: blocked };
  return blockerGate(tracker, key, {
    ...gate,
    reason: options.overrideBlockers,
    preflight: preflight?.reason ?? null,
    person: async () => (await tracker.viewer()).name,
  });
}

/** Resolve the tracker's native state and send a permitted transition. */
async function moveIssue(
  tracker: ReturnType<typeof openTracker>,
  key: string,
  state: CanonicalState,
) {
  const issue = tracker.adapter === "jira" ? await tracker.getIssue(key) : null;
  if (tracker.adapter === "jira" && issue === null)
    throw new TrackerRequestError("unresolved", `issue ${key} does not exist`);
  const name =
    issue === null ? tracker.stateName(state) : tracker.stateName(state, issue);
  if (name === null)
    return {
      issue: key,
      state,
      name,
      skipped: `${issue?.nativeType == null ? "issue_tracker.states" : `issue_tracker.jira.states_by_type.${issue.nativeType}`}.${state} is not set`,
    };
  await tracker.transition(key, state);
  return { issue: key, state, name };
}

/** Ordinary comments use the adapter directly, while recovery uses the claim's canonical key. */
async function comment(key: string, body: string) {
  const attempt = overrideAttemptInBody(body);
  const tracker = openTracker();
  if (attempt === null) {
    await tracker.postComment(key, body);
    return { issue: key, commented: true };
  }
  const normalized = issueKeysOf(ownTrackerConfig())?.normalize(key) ?? key;
  const result = await retryOverrideComment(tracker, normalized, body, attempt);
  return { issue: normalized, commented: result.posted, ...result };
}

const OPERATIONS: Record<string, Operation> = {
  states: {
    arity: 0,
    takes: "no argument",
    indent: true,
    run: async () => {
      const config = ownTrackerConfig();
      const byType =
        config.adapter === "jira"
          ? jiraStateMaps(config.states, config.jira)
          : {};
      return Object.keys(byType).length === 0
        ? config.states
        : { ...config.states, states_by_type: byType };
    },
  },
  "issue-states": {
    arity: 0,
    takes: "no argument; the item keys come on stdin, one per line",
    indent: true,
    run: async () => {
      const keys = parseItemKeys(await readStdin());
      return itemStates(openTracker(), keys);
    },
  },
  labels: {
    arity: 0,
    takes: "no argument",
    indent: true,
    run: async () => labelsAsConfig(ownTrackerConfig().labels),
  },
  children: {
    arity: 1,
    takes: "one issue key",
    indent: true,
    run: ([key]) => openTracker().listChildren(key as string),
  },
  transition: {
    arity: 2,
    takes: "an issue key and a canonical state",
    flags: ["--post-merge"],
    run: async ([key, state], flags) => {
      if (!(CANONICAL_STATES as readonly string[]).includes(state as string))
        throw new UsageError(
          `'${state}' is not a canonical state (${CANONICAL_STATES.join(", ")})`,
        );
      if (flags.has("--post-merge")) {
        const policy = parsePostMerge(readOverlay());
        if (state === "done" && policy.state !== "done") {
          const refused = `do_item.post_merge_state is ${policy.state}: the post-merge rule stops at ${policy.state} and a person closes ${key}`;
          console.error(refused);
          return { issue: key, state, refused };
        }
      }
      const tracker = openTracker();
      if (flags.has("--post-merge") && state === "done") {
        const owed = await owedBeforeClosing(
          tracker,
          key as string,
          readOverlay(),
          ownTrackerConfig().labels.manualOps,
        );
        if (owed) {
          console.error(owed.refused);
          return { issue: key, state, ...owed };
        }
      }
      return await moveIssue(tracker, key as string, state as CanonicalState);
    },
    exitOf: (out) =>
      typeof out === "object" && out !== null && "refused" in out ? 3 : 0,
  },
  "post-merge": {
    arity: 0,
    takes: "no argument",
    run: async () => {
      const policy = parsePostMerge(readOverlay());
      return { ...policy, closing: closerSentence(policy) };
    },
  },
  claim: {
    arity: 1,
    takes: "one issue key",
    flags: [WORK_BATCH_FLAG],
    run: async ([key], flags) =>
      claim(key as string, await resolveClaimOptions(flags)),
    exitOf: (out) => {
      const result = out as ClaimCommandResult;
      if (result.outcome !== "claimed") console.error(result.reason);
      return CLAIM_EXIT[result.outcome];
    },
  },
  comment: {
    arity: 1,
    takes: "one issue key; the body comes on stdin",
    input: "body-file",
    run: async ([key], _flags, input) => {
      const body =
        input === undefined ? await readStdin() : await readFile(input, "utf8");
      if (body.trim() === "") throw new UsageError("the comment body is empty");
      return comment(key as string, body);
    },
    exitOf: (out) => {
      const result = out as { commented: boolean; reason?: string };
      if (!result.commented && result.reason) console.error(result.reason);
      return result.commented ? 0 : 1;
    },
  },
  create: {
    arity: 0,
    takes: "no argument; the issue comes on stdin",
    input: "input",
    run: async (_args, _flags, input) => {
      const issue = parseNewIssue(
        input === undefined ? await readStdin() : await readFile(input, "utf8"),
      );
      return openTracker().createIssue(issue);
    },
  },
  update: {
    arity: 1,
    takes: "one issue key; the patch comes on stdin",
    input: "input",
    run: async ([key], _flags, input) => {
      const patch = parsePatch(
        key as string,
        input === undefined ? await readStdin() : await readFile(input, "utf8"),
      );
      await openTracker().updateIssue(key as string, patch);
      return { issue: key, updated: true };
    },
  },
  search: {
    arity: 1,
    takes: "one non-empty text",
    flags: ["--include-closed"],
    indent: true,
    run: async ([text], flags) => {
      if ((text as string).trim() === "")
        throw new UsageError("search takes one non-empty text");
      return openTracker().searchIssues(text as string, {
        includeClosed: flags.has("--include-closed"),
      });
    },
  },
  "sync-plan-blocks": {
    arity: 1,
    takes: "one epic key",
    flags: ["--dry-run"],
    indent: true,
    run: ([epic], flags) =>
      syncPlanBlocks(openTracker(), epic as string, {
        block: executionPlanBlock(),
        dryRun: flags.has("--dry-run"),
      }),
  },
  "available-labels": {
    arity: 0,
    takes: "no argument",
    indent: true,
    run: () => openTracker().listLabels(),
  },
  "facet-stores": {
    arity: 0,
    takes: "no argument",
    indent: true,
    run: () => openTracker().facetStores(),
  },
  ...RELATION_OPERATIONS,
  ...ATTACHMENT_OPERATIONS,
  ...footprintOperations(),
};

/** Whether an error is the caller's input rather than a failed operation. */
function isUsage(err: unknown): err is Error {
  return (
    err instanceof UsageError ||
    (err instanceof TrackerRequestError && err.code === "invalid")
  );
}

function operationNamed(name: string | undefined): Operation {
  if (name === undefined) throw new UsageError("missing operation");
  if (!Object.hasOwn(OPERATIONS, name))
    throw new UsageError(`unknown operation: ${name}`);
  return OPERATIONS[name] as Operation;
}

/** The separator and everything after it are positional, even flag-like text. */
function optionBoundary(args: string[]): number {
  const separator = args.indexOf("--");
  return separator === -1 ? args.length : separator;
}

function requiredInputPath(path: string | undefined, flag: string): string {
  if (!path || path.startsWith("--"))
    throw new UsageError(`--${flag} requires a path`);
  return path;
}

/** Remove the operation's file option before checking its remaining arguments. */
function inputFile(op: Operation, rest: string[]): string | undefined {
  if (op.input === undefined) return undefined;
  const index = rest.slice(0, optionBoundary(rest)).indexOf(`--${op.input}`);
  if (index === -1) return undefined;
  const path = requiredInputPath(rest[index + 1], op.input);
  rest.splice(index, 2);
  return path;
}

function operationArguments(op: Operation, name: string, rest: string[]) {
  const boundary = optionBoundary(rest);
  const options = rest.slice(0, boundary);
  const flags = options.filter((arg) => arg.startsWith("--"));
  const args = [
    ...options.filter((arg) => !arg.startsWith("--")),
    ...rest.slice(boundary + 1),
  ];
  const allowed = new Set(op.flags);
  const unknown = flags.filter(
    (flag) =>
      !allowed.has(flag) &&
      !(name === "claim" && CLAIM_VALUED_OPTION.test(flag)),
  );
  if (unknown.length)
    throw new UsageError(`unknown option: ${unknown.join(", ")}`);
  if (args.length !== op.arity)
    throw new UsageError(`${name} takes ${op.takes}`);
  return { args, flags: new Set(flags) };
}

/** Handoff for a confirmed managed-target refusal of a GitHub issue filing. */
function managedFiling(repository: string): string {
  return [
    "Hand the draft to the person filing it. Run these read-only checks from this checkout.",
    'Use jig skill or replace jig with bun --no-env-file --config="<plugin-dir>/runtime/bunfig.toml" "<plugin-dir>/runtime/standalone-harness.ts" -- using the installed plugin directory.',
    '- jig skill file-issue validate-labels --check-tracker --input "<draft.json>" checks the full draft, including labels, facets and parent placement.',
    '- jig skill do-item tracker search -- "<text>" finds duplicate candidates. Try alternative phrasings, review plausible hits and add --include-closed before -- when the issue may have been closed.',
    "- jig skill do-item tracker facet-stores shows where to set type, priority and size when applicable.",
    "The person filing creates the issue in the configured repository using",
    `  gh issue create --repo github.com/${repository}`,
    "Attach the validated labels at creation with --label and set applicable facets in their stores.",
    'Then jig skill file-issue check-fields check --issue "<key>" reports missing fields or labels without writing.',
  ].join("\n");
}

function reportFailure(error: unknown, operation?: string): number {
  if (isUsage(error)) return usage(error.message);
  if (error instanceof TrackerRequestError && error.code === "refused") {
    console.error(error.message);
    return 3;
  }
  const { code, line } = failureExit(error);
  console.error(line);
  if (
    operation === "create" &&
    error instanceof OutboundError &&
    error.cause instanceof ManagedPublication &&
    error.cause.repository !== null
  )
    console.error(managedFiling(error.cause.repository));
  return code;
}

export async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv;
  try {
    if (name === "start") return await startCommand(rest, readStdin);
    const op = operationNamed(name);
    if (name === "claim") normalizeClaimOptions(rest);
    const input = inputFile(op, rest);
    const { args, flags } = operationArguments(op, name as string, rest);
    const out = await op.run(args, flags, input);
    console.log(formatJson(out, op.indent === true && isPrettyJson()));
    return op.exitOf?.(out) ?? 0;
  } catch (error) {
    return reportFailure(error, name);
  }
}
