/**
 * Where a merged item ends, and where the steps a person still owes for the
 * merge are tracked: one open item per owed step, never two.
 *
 * A writable item carrying the manual-operations label hosts the steps
 * on its operator checklist and parks in `ops_pending`. An archived one
 * still needs its checklist and a person to resolve it, so it cannot host
 * the steps. Without a writable host the out-of-tree arm files an item for
 * each unchecked step. Other merged items follow the repository's
 * post-merge state (`done` by default).
 *
 * An item that ends short of `done` is left open, and the follow-up's
 * report lists it with its state, what it waits on and who closes it.
 *
 * Only an item the merge closes is planned (`links.ts`): one it only
 * references keeps its state and, if writable, gets a comment. An item
 * whose link is ambiguous is left for a person.
 */
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import { isMapping } from "../../../../../../plugin/shared/config-layers.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import {
  type FailureClass,
  failureOf,
  OutboundError,
} from "../../../../../../plugin/shared/outbound/failure.ts";
import type { PostMergeState } from "../../../shared/pickup/post-merge.ts";
import type { Facts } from "./facts.ts";
import type { ItemLink, LinkKind } from "./links.ts";
import type { RunFile } from "./run.ts";

/** Where the merge's owed out-of-tree steps are tracked. */
export type StepsHome =
  /** The merged item itself, through its operator checklist. */
  | "item"
  /** Each step in an item of its own, filed by the out-of-tree arm. */
  | "own-items"
  /** No step is owed. */
  | "none";

/** What the post-merge rule does with one merged item. */
export interface ItemPlan {
  key: string;
  /** The canonical state the tracker arm moves the item to. */
  state: PostMergeState;
  /** Whether the item stays open after the follow-up. */
  open: boolean;
  stepsHome: StepsHome;
  /** A read-only operator checklist needs a person even if the state matches. */
  archivedChecklist?: true;
  /** The item is already closed as done; still transition to `done` to clear leftover state labels. */
  clearStateLabels?: true;
  /** Whether the out-of-tree arm files the unchecked steps as items of their own. */
  fileSteps: boolean;
  /** The unchecked steps the item waits on while it stays open as their home. */
  waitsOn: string[];
  /** The closing comment's sentence on who closes an item left open; null when it ends done. */
  closing: string | null;
  reason: string;
}

/** What `planItem` reads. */
export interface ItemInput {
  key: string;
  archived?: boolean;
  /** Whether the tracker already reports the item closed as done. */
  closed?: boolean;
  /** Whether the tracker keeps open states in workflow labels (GitHub Issues in label mode). */
  stateLabels?: boolean;
  /** The item's label names. */
  labels: readonly string[];
  /** The repository's manual-operations label. */
  manualOpsLabel: string;
  /** The merged pull request's out-of-tree section. */
  outOfTree: Facts["outOfTree"];
  /** `do_item.post_merge_state` and `do_item.post_merge_closer`. */
  policy: { state: PostMergeState; closer: string | null };
  operatorRefusal?: OperatorRefusal;
}

/** Whether `labels` holds `label`, ignoring case. */
function carries(labels: readonly string[], label: string): boolean {
  const want = label.trim().toLowerCase();
  return labels.some((l) => l.trim().toLowerCase() === want);
}

/** The sentence naming who closes an item the follow-up leaves open. */
function closingOf(
  state: PostMergeState,
  closer: string | null,
  home: boolean,
): string | null {
  if (state === "done") return null;
  const who = closer ?? "A person";
  return home
    ? `${who} closes this item once every step it waits on is recorded done.`
    : `${who} closes this item once its completion is verified.`;
}

function checklistPlan(input: ItemInput, unchecked: string[]): ItemPlan {
  const state = input.operatorRefusal?.state ?? "ops_pending";
  if (input.archived)
    return {
      key: input.key,
      state,
      open: true,
      archivedChecklist: true,
      stepsHome: unchecked.length > 0 ? "own-items" : "none",
      fileSteps: unchecked.length > 0,
      waitsOn: ["a person to resolve its read-only operator checklist"],
      closing: closingOf(state, input.policy.closer, true),
      reason: `${input.key} is archived and cannot receive its operator checklist. Record the tracker arm as unread.`,
    };
  return {
    key: input.key,
    state,
    open: true,
    stepsHome: "item",
    fileSteps: false,
    waitsOn: unchecked.length > 0 ? unchecked : ["its operator checklist"],
    closing: closingOf(state, input.policy.closer, true),
    reason:
      input.operatorRefusal?.reason ??
      `${input.key} carries ${input.manualOpsLabel}: it is the home of the steps a person owes, so it parks in ops_pending and the out-of-tree arm files no item of its own for them`,
  };
}

/** Where `input`'s item ends after its merge, and where its owed steps are tracked. */
export function planItem(input: ItemInput): ItemPlan {
  const unchecked = input.outOfTree.steps
    .filter((s) => !s.done)
    .map((s) => s.text);
  if (input.operatorRefusal)
    return checklistPlan(input, [
      ...new Set([...unchecked, ...input.operatorRefusal.steps]),
    ]);
  if (carries(input.labels, input.manualOpsLabel))
    return checklistPlan(input, unchecked);
  const state = input.policy.state;
  const owed = unchecked.length > 0;
  const clearStateLabels =
    input.closed === true && input.stateLabels === true && state === "done";
  const doneMove = clearStateLabels
    ? `${input.key} is already closed as done, so transition it to done to clear any leftover workflow state labels without reopening it`
    : `it moves to ${state}${owed && state === "done" ? " and is never reopened" : ""}`;
  return {
    key: input.key,
    state,
    open: state !== "done",
    ...(clearStateLabels ? { clearStateLabels: true as const } : {}),
    stepsHome: owed ? "own-items" : "none",
    fileSteps: owed,
    waitsOn: [],
    closing: closingOf(state, input.policy.closer, false),
    reason: owed
      ? `${unchecked.length} unchecked out-of-tree step${unchecked.length === 1 ? "" : "s"} ${unchecked.length === 1 ? "is" : "are"} each filed as an item of its own, so none keeps ${input.key} open: ${doneMove}`
      : `no out-of-tree step is owed and ${input.key} carries no ${input.manualOpsLabel}: ${doneMove}`,
  };
}

/**
 * The plans of a merge's items, read together: when one item is the home of
 * the owed steps, the others leave them to it, so a batch tracks each step
 * once.
 */
export function planItems(inputs: readonly ItemInput[]): ItemPlan[] {
  const plans = inputs.map(planItem);
  const home = plans.find((p) => p.stepsHome === "item");
  if (home === undefined) return plans;
  return plans.map((p, index) => {
    if (p === home) return p;
    // Another manual-ops item keeps its own checklist open, but the merge's
    // out-of-tree steps live in the first home only.
    if (p.stepsHome === "item") {
      const refusal = inputs[index]?.operatorRefusal;
      return {
        ...p,
        stepsHome: "none",
        waitsOn: refusal?.steps.length
          ? [...refusal.steps]
          : ["its operator checklist"],
        reason: `${p.reason}. The merge's out-of-tree steps live in ${home.key}.`,
      };
    }
    return {
      ...p,
      stepsHome: "none",
      fileSteps: false,
      reason: p.archivedChecklist
        ? `${p.reason} The owed steps live in ${home.key}.`
        : `the owed steps live in ${home.key}, which keeps its operator checklist: ${p.key} moves to ${p.state}`,
    };
  });
}

/** One merged item the follow-up leaves open, for its report. */
export interface LeftOpen {
  key: string;
  state: PostMergeState;
  waitsOn: string[];
  closing: string;
}

/** The planned items that stay open, in key order of the plan. */
export function leftOpen(plans: Partial<Record<string, ItemPlan>>): LeftOpen[] {
  return Object.values(plans).flatMap((p) =>
    p === undefined || !p.open
      ? []
      : [
          {
            key: p.key,
            state: p.state,
            waitsOn: p.waitsOn,
            closing: p.closing ?? "A person closes this item.",
          },
        ],
  );
}

/** An operator-step refusal from `tracker transition done --post-merge`. */
export interface OperatorRefusal {
  readonly key: string;
  readonly steps: readonly string[];
  readonly reason: string;
  readonly state: "ops_pending" | "in_review";
}

export function operatorRefusalOf(
  value: unknown,
  source: string,
): Outcome<OperatorRefusal, "not-a-refusal"> {
  if (
    !isMapping(value) ||
    value.state !== "done" ||
    value.moveTo !== "ops_pending" ||
    typeof value.issue !== "string" ||
    typeof value.refused !== "string" ||
    !value.refused.trim() ||
    !Array.isArray(value.steps) ||
    !value.steps.every((step): step is string => typeof step === "string")
  )
    return failed("not-a-refusal", `${source} holds no operator-step refusal`);
  return ok({
    key: value.issue,
    steps: value.steps,
    reason: value.refused,
    state: "ops_pending",
  });
}

/** An item as `get_issue.ts` prints it: its key and its label names. */
export interface IssueRead {
  key: string;
  labels: string[];
  archived?: boolean;
  closed?: boolean;
}

/** The key and labels of `value`, `get_issue.ts`'s JSON for one found item. */
export function issueOf(
  value: unknown,
  source: string,
): Outcome<IssueRead, "not-an-issue"> {
  if (!isMapping(value) || value.found === false)
    return failed("not-an-issue", `${source} holds no found item`);
  const key = value.identifier;
  const labels = value.labels;
  if (typeof key !== "string" || key.trim() === "")
    return failed("not-an-issue", `${source} names no identifier`);
  if (
    !Array.isArray(labels) ||
    !labels.every((l): l is string => typeof l === "string")
  )
    return failed(
      "not-an-issue",
      `${source}: ${key} carries no readable label list, so whether it is the steps' home cannot be told`,
    );
  // Only an item closed as done may take the `done` transition that clears
  // its state labels: on one closed as canceled or duplicate, that transition
  // would replace the person's disposition with done.
  const closed = isMapping(value.state) && value.state.type === "completed";
  const { archivedAt } = value;
  const base: IssueRead = { key, labels, ...(closed ? { closed: true } : {}) };
  if (archivedAt === null) return ok(base);
  // Archive status is a Linear capability. Other tracker adapters omit it
  // from get_issue.ts, so its absence means unsupported rather than archived.
  if (archivedAt === undefined) return ok(base);
  if (typeof archivedAt !== "string" || !Number.isFinite(parseMs(archivedAt)))
    return failed(
      "not-an-issue",
      `${source}: ${key}.archivedAt is not a timestamp`,
    );
  return ok({ ...base, archived: true });
}

/**
 * `run` with the plans of `issues`, which must be every item the merge
 * closes, each once: read together, a batch tracks each owed step once.
 */
export function withItemPlans(
  run: RunFile,
  issues: readonly IssueRead[],
  manualOpsLabel: string,
  policy: ItemInput["policy"],
  refusals: readonly OperatorRefusal[] = [],
  parkedInReview: readonly string[] = [],
  stateLabels = false,
): Outcome<{ run: RunFile; plans: ItemPlan[] }, "items-mismatch"> {
  const wanted = run.facts.items.map((i) => i.key);
  if (wanted.length === 0)
    return failed(
      "items-mismatch",
      "the merge closes no tracker item, so there is nothing to plan",
    );
  const given = issues.map((i) => i.key);
  const foreign = given.filter((k) => !wanted.includes(k));
  const missing = wanted.filter((k) => !given.includes(k));
  const twice = given.filter((k, i) => given.indexOf(k) !== i);
  if (foreign.length + missing.length + twice.length > 0)
    return failed(
      "items-mismatch",
      [
        foreign.length > 0
          ? `not closed by this merge: ${foreign.join(", ")}`
          : "",
        missing.length > 0 ? `missing: ${missing.join(", ")}` : "",
        twice.length > 0 ? `given twice: ${twice.join(", ")}` : "",
      ]
        .filter((t) => t !== "")
        .join("; ") +
        `; pass the issue file of every item the merge closes (${wanted.join(", ")}), each once`,
    );
  const byKey = new Map(refusals.map((refusal) => [refusal.key, refusal]));
  if (
    byKey.size !== refusals.length ||
    refusals.some(({ key }) => !wanted.includes(key))
  )
    return failed(
      "items-mismatch",
      "each refusal must name a different item the merge closes",
    );
  const inReview = new Set(parkedInReview);
  if (parkedInReview.some((key) => !byKey.has(key)))
    return failed(
      "items-mismatch",
      "--park-in-review requires an operator refusal for that item",
    );
  for (const [key, refusal] of byKey)
    if (inReview.has(key)) byKey.set(key, { ...refusal, state: "in_review" });
  const plans = planItems(
    issues.map((issue) => {
      const operatorRefusal = byKey.get(issue.key);
      return {
        ...issue,
        ...(stateLabels ? { stateLabels: true } : {}),
        manualOpsLabel,
        outOfTree: run.facts.outOfTree,
        policy,
        ...(operatorRefusal ? { operatorRefusal } : {}),
      };
    }),
  );
  return ok({
    run: { ...run, items: Object.fromEntries(plans.map((p) => [p.key, p])) },
    plans,
  });
}

/** An item the merge names but does not close: what the follow-up reports and posts for it. */
export interface ReferencedItem {
  key: string;
  kind: Exclude<LinkKind, "closes">;
  /** The sources that name it. */
  namedBy: ItemLink["namedBy"];
  reason: string;
  /**
   * The comment the tracker arm posts on it, naming the merge, for an item
   * the merge contributes to; `null` when archived, for an ambiguous one left
   * for a person, and before the merge (an open pull request has no merge
   * commit to name, so SKILL.md's tracker step posts nothing for it).
   */
  comment: string | null;
  /**
   * The hidden line the comment ends with, naming the pull request and its
   * merge: an item whose comments already hold it was commented on by an
   * earlier run, so it is not posted again. `null` with `comment`.
   */
  marker: string | null;
}

/** A contribution whose archive status could not be read. */
export interface ArchiveReferenceFailure {
  key: string;
  code: FailureClass;
  reason: string;
}

/** The complete outcome of checking reference comment targets. */
export interface ArchiveReferenceCheck {
  archived: string[];
  /** Contributions the branch names that the tracker shows completed since the merge. */
  closedAtMerge: string[];
  failures: ArchiveReferenceFailure[];
}

/** A completed scan whose individual failures still make the command fail. */
export class ArchiveReferenceError extends OutboundError {
  readonly check: ArchiveReferenceCheck;
  constructor(
    code: FailureClass,
    reason: string,
    check: ArchiveReferenceCheck,
    source?: unknown,
  ) {
    const sourceFailure = source === undefined ? undefined : failureOf(source);
    super(
      code,
      reason,
      sourceFailure === undefined
        ? {}
        : {
            cause: source,
            ...(sourceFailure.until === undefined
              ? {}
              : { until: sourceFailure.until }),
            ...(sourceFailure.sent === undefined
              ? {}
              : { sent: sourceFailure.sent }),
            ...(sourceFailure.retryAfterMs === undefined
              ? {}
              : { retryAfterMs: sourceFailure.retryAfterMs }),
            ...(sourceFailure.noCredential === undefined
              ? {}
              : { noCredential: sourceFailure.noCredential }),
          },
    );
    this.check = check;
  }
}

/** The tracker's times on an item the merge contributes to. */
interface ReferenceStatus {
  archivedAt?: string | null;
  completedAt?: string | null;
}

async function archiveStatus(
  key: string,
  lookup: (key: string) => Promise<ReferenceStatus | null>,
): Promise<
  | { issue: ReferenceStatus }
  | { failure: ArchiveReferenceFailure; source?: unknown }
> {
  try {
    const issue = await lookup(key);
    if (issue === null)
      return {
        failure: { key, code: "not-found", reason: `Issue ${key} not found` },
      };
    return { issue };
  } catch (error) {
    const failure = failureOf(error);
    return {
      failure: { key, code: failure.code, reason: failure.reason },
      source: error,
    };
  }
}

/** The hidden line that marks the comment on `facts`' merge. */
function referenceMarker(facts: Facts): string | null {
  if (facts.mode !== "post-merge" || facts.mergeSha === null) return null;
  return `<!-- jig:followup-reference pr=${facts.pr} merge=${facts.mergeSha} -->`;
}

/** The comment on an item the merge contributes to: the pull request and its merge commit, and that the item keeps its state. */
function referenceComment(
  facts: Facts,
  key: string,
  namedBy: ItemLink["namedBy"],
): string | null {
  const marker = referenceMarker(facts);
  if (marker === null) return null;
  const pr = facts.url === "" ? `#${facts.pr}` : `[#${facts.pr}](${facts.url})`;
  // A key only the branch name carries is not in the pull request's text.
  const text = namedBy.some((n) => n === "description" || n === "title");
  const how = text
    ? `references ${key} without closing it`
    : `carries ${key} in its branch name and does not close it`;
  return [
    `Pull request ${pr} merged as \`${facts.mergeSha}\` and ${how}.`,
    "",
    `${key} keeps its state: the follow-up moves only an item a merge closes.`,
    "",
    marker,
  ].join("\n");
}

/** The merge time in milliseconds, or `null` when it is missing or does not read as a timestamp. */
function mergedAtMs(facts: Facts): number | null {
  const ms = facts.mergedAt ? parseMs(facts.mergedAt) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Whether the tracker's integration may have closed `link`'s item by the
 * branch name: the branch carries its key and it was completed no earlier
 * than the merge. An unknown merge time cannot rule that out. The tracker
 * read refuses a completion time that is not a timestamp.
 */
function mayBeClosedByBranch(
  facts: Facts,
  link: ItemLink,
  completedAt: string | null | undefined,
): boolean {
  if (!completedAt || !link.namedBy.includes("branch")) return false;
  const merged = mergedAtMs(facts);
  return merged === null || parseMs(completedAt) >= merged;
}

/** Check only Linear items that would receive a reference comment. */
export async function archivedReferences(
  facts: Facts,
  lookup: (key: string) => Promise<ReferenceStatus | null>,
): Promise<ArchiveReferenceCheck> {
  const archived: string[] = [];
  const closedAtMerge: string[] = [];
  const failures: ArchiveReferenceFailure[] = [];
  let firstFailure: {
    failure: ArchiveReferenceFailure;
    source?: unknown;
  } | null = null;
  if (referenceMarker(facts) !== null) {
    for (const link of facts.links ?? []) {
      if (link.kind !== "contributes") continue;
      const issue = await archiveStatus(link.key, lookup);
      if ("failure" in issue) {
        failures.push(issue.failure);
        firstFailure ??= issue;
        continue;
      }
      // A possible close by the branch is a person's to decide, archived or not.
      const { archivedAt, completedAt } = issue.issue;
      if (mayBeClosedByBranch(facts, link, completedAt))
        closedAtMerge.push(link.key);
      else if (archivedAt) archived.push(link.key);
    }
  }
  if (firstFailure !== null)
    throw new ArchiveReferenceError(
      firstFailure.failure.code,
      firstFailure.failure.reason,
      { archived, closedAtMerge, failures },
      firstFailure.source,
    );
  return { archived, closedAtMerge, failures };
}

/** An item left for a person: nothing is posted on it. */
const leftForPerson = (link: ItemLink, reason: string): ReferencedItem => ({
  key: link.key,
  kind: "ambiguous",
  namedBy: link.namedBy,
  reason,
  comment: null,
  marker: null,
});

/** An item the merge contributes to: its comment, or why none is posted. */
function contributedItem(
  facts: Facts,
  link: ItemLink,
  archived: boolean,
  unread: ArchiveReferenceFailure | undefined,
): ReferencedItem {
  const silent = (reason: string): ReferencedItem => ({
    key: link.key,
    kind: "contributes",
    namedBy: link.namedBy,
    reason,
    comment: null,
    marker: null,
  });
  if (unread !== undefined)
    return silent(`archive status unread (${unread.code}): ${unread.reason}`);
  if (archived)
    return silent("archived and read-only, so no reference comment is posted");
  return {
    ...silent(link.reason),
    comment: referenceComment(facts, link.key, link.namedBy),
    marker: referenceMarker(facts),
  };
}

/** What the follow-up reports and posts for each item the merge names without closing. */
export function referencedItems(
  facts: Facts,
  archived: readonly string[] = [],
  failures: readonly ArchiveReferenceFailure[] = [],
  closedAtMerge: readonly string[] = [],
): ReferencedItem[] {
  return (facts.links ?? []).flatMap((link) => {
    if (link.kind === "closes") return [];
    if (link.kind === "ambiguous") return [leftForPerson(link, link.reason)];
    if (closedAtMerge.includes(link.key)) {
      const when =
        mergedAtMs(facts) === null
          ? "it was completed, the merge time is unknown,"
          : "it was completed at or after the merge";
      return [
        leftForPerson(
          link,
          `no closing link names ${link.key}, but ${when} and the branch name carries its key: the tracker's integration may have closed it, so a person decides whether to reopen it`,
        ),
      ];
    }
    return [
      contributedItem(
        facts,
        link,
        archived.includes(link.key),
        failures.find((failure) => failure.key === link.key),
      ),
    ];
  });
}
