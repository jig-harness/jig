#!/usr/bin/env bun
import { deferralTrackerConfig } from "./lib/deferral-config.ts";
/**
 * File the findings a pull request deferred into its own `## Deferred`
 * section, where a tracker adapter can, and replace each entry with the
 * issue it was filed as (references/deferral-protocol.md § Deferral without a
 * tracker). Run it from the repository's own post-merge step, or on a pull
 * request closed without merging; it reads and writes only that pull
 * request's body, its review threads and the tracker, so it runs from any
 * checkout of the repository.
 *
 * Usage:
 *   file-deferred.ts <PR> [--dry-run]
 *
 * Each entry is filed through the configured tracker adapter (`do-item`'s
 * tracker interface, `issue_tracker.adapter`) with the label of the
 * `followup` role and every facet: the type the entry records, the priority
 * its severity maps to (`lib/severity-priority.ts`, `unknown` as medium) and
 * the size it names, else `small`. A label of each other group the
 * repository's label taxonomy requires, which the filing check inside
 * `createIssue` asks for, is derived from the change-area catalog's tracker
 * projection for the areas covering the file a review thread is on
 * (`lib/deferred-labels.ts`); an entry whose group cannot be derived with
 * certainty (a summary finding, a file no area covers, areas that carry no
 * label of the group or more than one) is left for a person, naming the
 * group. The tracker already holding an issue whose
 * body carries the entry's identity line (its source url and fingerprint; a
 * run stopped after filing it) reuses that issue rather than filing twice.
 * An entry that records no type or severity, written before entries
 * recorded them, or one whose type or size the repository does not have, is
 * left in the body for a person to file through `/jig:file-issue`, and the
 * others are filed.
 * Each entry is read afresh before it is filed, so a person's correction
 * since the run began is what gets filed. An issue carries a digest of the
 * text it was filed from, and one filed from an earlier text of a corrected
 * entry is reported as unrecorded rather than replacing the correction. Each filing is printed the moment
 * it is made, then its entry is replaced by read-modify-write against the
 * body's `updated_at`, before the next one is filed; a filing whose entry
 * could not be replaced (the write failed, or the entry was removed, filed
 * as another issue or changed since it was read) is reported as unrecorded,
 * with its key.
 *
 * The body's write cannot be made atomic against a person's own save, so
 * every run also checks the section against the answers: a resolved thread
 * whose `**deferred**` reply links this pull request's section, and a summary
 * finding whose `**deferred**` answer links it (by the fingerprint its marker
 * carries), must still have its entry, filed or not. Only an answer from an
 * author the forge vouches for counts (`shared/trusted-authors.ts`). A missing one is named, and the
 * run exits `4`. A thread whose comments run past one page cannot be checked,
 * and fails the run rather than passing it unread.
 *
 * Exit codes: 0 every entry filed (or none to file), 1 the forge or the
 * tracker failed, a filing could not be recorded, or the answers could not
 * all be read, 2 usage, 3 entries remain because no adapter could file them
 * or a person files them, 4 a `**deferred**` answer links an entry the
 * section lacks.
 */
import {
  DeferralRefused,
  deferToTracker,
  findingIdentityLines,
} from "./lib/tracker-defer-batch.ts";
import { leadingKeyLine } from "./lib/batch-description.ts";
import { recordedError, type RecordedVocabulary } from "./defer-in-pr.ts";
import { JigError } from "../../../../../plugin/shared/outcome.ts";
import { createHash } from "node:crypto";
import { fail, runMain } from "../../../../../plugin/shared/cli.ts";
import {
  consumerRoot,
  readConfig,
  reviewConfig,
  parseReviewConfig,
} from "../../../../../plugin/shared/consumer.ts";
import { facetsOf } from "../../../../../plugin/shared/tracker/config.ts";
import {
  type Facets,
  type FacetSlot,
  facetValueOf,
  usable,
} from "../../../../../plugin/shared/tracker/facets/config.ts";
import { readTaxonomy } from "../../shared/tracker/facets/complete.ts";
import { openTracker } from "../../shared/tracker/index.ts";
import { issueKeysOrNull } from "../../../../../plugin/shared/tracker/keys.ts";
import type {
  NewIssue,
  Issue,
  Tracker,
} from "../../../../../plugin/shared/tracker/port.ts";
import type { Taxonomy } from "../../../../../plugin/shared/taxonomy/taxonomy.ts";
import { validateLabels } from "../../shared/taxonomy/validate.ts";
import {
  type CatalogSource,
  configuredCatalog,
  entryLabels,
  type FindingFile,
  unfilledGroups,
  unmetChoice,
} from "./lib/deferred-labels.ts";
import {
  type DeferredEntry,
  DeferredSectionError,
  deferredEntries,
  entryReason,
  withFiledEntry,
} from "../../shared/review-threads/deferred-section.ts";
import { SEVERITY_FIELD } from "../../../../../plugin/shared/drive/severity-formats.ts";
import {
  type DeferredReply,
  deferredReplies,
  ghPrBodyForge,
  type PrBodyForge,
  updatePrBody,
} from "./lib/pr-body.ts";
import {
  SEVERITY_TO_PRIORITY,
  severityPriority,
} from "./lib/severity-priority.ts";

/** Where a person files an entry this script leaves in the body. */
const BY_HAND = "/jig:file-issue";

/** The size an entry is filed at when it names none. */
const DEFAULT_SIZE = "small";

/**
 * The line an issue filed for `entry` carries, naming exactly that entry:
 * two summary findings share their comment's url and differ by fingerprint.
 */
export function identityLine(entry: {
  source: string;
  fingerprint?: string;
}): string {
  return `Deferred finding: ${entry.source}${entry.fingerprint === undefined ? "" : ` (fingerprint ${entry.fingerprint})`}`;
}

/**
 * The line an issue filed for `entry` carries naming the text it was filed
 * from, so a run that finds the issue again can tell whether the entry has
 * been corrected since.
 */
export function textLine(entry: { text: string }): string {
  const digest = createHash("sha256")
    .update(entry.text.replaceAll("\r", "").trim())
    .digest("hex");
  return `Deferred finding text: sha256 ${digest}`;
}

/**
 * The value of a facet `recorded` names: the value itself, or the value one
 * of its labels is, ignoring case; `null` when it names none.
 */
function facetValue(slot: FacetSlot, recorded: string): string | null {
  if (!usable(slot)) return null;
  const named = facetValueOf(slot)(recorded);
  return slot.values.includes(named) ? named : null;
}

type EntryFacets = Pick<NewIssue, "type" | "priority" | "size"> & {
  sizeRefusal?: string;
};

/**
 * The facets an entry is filed with, or why a person files it: its type,
 * the priority its severity maps to, and its size (else `small`). A facet the
 * repository has no store for is left out, as the write would refuse it.
 * Where the tracker can tell which fields a screen holds (`screened`), a
 * default size the repository lacks is not refused here but carried as
 * `sizeRefusal`: the batch writer omits the size where the screen has no size
 * field, and refuses it where the screen has one and no batch is sized yet.
 * Without the repository's facets (no tracker to file with) only the
 * recorded fields are checked.
 */
export function entryFacets(
  entry: DeferredEntry,
  facets: Facets | null,
  screened = false,
): EntryFacets | { why: string } {
  if (entry.type === undefined || entry.severity === undefined)
    return {
      why: "it records no type or severity, as an entry deferred before entries recorded them",
    };
  if (!Object.hasOwn(SEVERITY_TO_PRIORITY, entry.severity))
    return {
      why: `its severity '${entry.severity}' is none of ${Object.keys(SEVERITY_TO_PRIORITY).join(", ")}`,
    };
  const out: EntryFacets = {
    priority: severityPriority(entry.severity),
  };
  for (const [facet, recorded] of [
    ["type", entry.type],
    ["size", entry.size ?? DEFAULT_SIZE],
  ] as const) {
    if (facets === null) continue;
    const slot = facets[facet];
    if (!usable(slot)) continue;
    const value = facetValue(slot, recorded);
    if (value !== null) {
      out[facet] = value;
      continue;
    }
    const why = `its ${facet} '${recorded}' is no ${facet} of this repository (${slot.values.join(", ")})`;
    if (!screened || facet !== "size" || entry.size !== undefined)
      return { why };
    out.size = DEFAULT_SIZE;
    out.sizeRefusal = why;
  }
  return out;
}

/** What an entry is filed as: its facets and its labels. */
interface Plan {
  facets: Pick<NewIssue, "type" | "priority" | "size">;
  sizeRefusal?: string | undefined;
  labels: string[];
  labelConflict?: (labels: string[]) => string | undefined;
}

/**
 * An HTML comment, its opener escaped as the section quotes it or not; it
 * may run over several lines.
 */
const HTML_COMMENT = /(?:<|&lt;)!--[\s\S]*?-->/g;

/** `text` without HTML comments and Markdown emphasis or code marks, on one line. */
function plain(text: string): string {
  return text
    .replace(HTML_COMMENT, "")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A line that is only the reviewer's severity metadata (`🟡 **medium**`, or
 * `🟡 **medium** · category: …`), not prose that opens with a bold severity
 * word (`**High** memory usage crashes the worker`).
 */
function severityLine(line: string): boolean {
  const lead = SEVERITY_FIELD.exec(line);
  return lead !== null && /^\s*(?:[·|]|$)/u.test(line.slice(lead[0].length));
}

/**
 * The subject an entry is filed under: its first quoted line that is prose,
 * once HTML comments (a reviewer's markers, on one line or several) are gone
 * and past the reviewer's severity line; else the reason the entry records
 * for its deferral.
 */
export function entrySubject(entry: DeferredEntry): string {
  const quote = entry.text
    .split("\n")
    .filter((l) => l === ">" || l.startsWith("> "))
    .map((l) => l.slice(2))
    .join("\n")
    .replace(HTML_COMMENT, "");
  const prose = quote
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => !severityLine(l))
    .map(plain)
    .find((l) => l !== "");
  const reason = entryReason(entry);
  const subject =
    prose ??
    ((reason === null ? "" : plain(reason)) || "a deferred review finding");
  return subject.length > 80 ? `${subject.slice(0, 79)}…` : subject;
}

/**
 * The heading an entry opens with in the issue it is filed into. One issue
 * holds every finding of a pull request and type (`lib/tracker-defer-batch.ts`)
 * under the title that batch carries, so each finding is named by its heading.
 *
 * A `### <source>` heading also identifies a finding there
 * (`headingEntryKey` in `lib/deferred-identity.ts`), so the subject follows a
 * `Finding:` label: the key such a heading names holds a space, which no
 * thread URL or summary key does, even when the subject is itself a URL or a
 * link to one.
 */
export function entryHeading(entry: DeferredEntry): string {
  return `### Finding: ${entrySubject(entry)}`;
}

/**
 * The entry an issue gains for `entry`; the issue's title is its batch's
 * (`lib/tracker-defer-batch.ts`).
 */
function issueFor(
  entry: DeferredEntry,
  pr: string,
  prUrl: string,
  labels: string[],
  facets: Pick<NewIssue, "type" | "priority" | "size">,
): Omit<NewIssue, "title"> {
  return {
    description: [
      entryHeading(entry),
      "",
      `Filed by \`file-deferred.ts\` from [pull request #${pr}](${prUrl}), whose review deferred it there because no tracker adapter could file it at the time.`,
      "",
      entry.text,
      "",
      `Severity: ${entry.severity ?? "unknown"}. Category: ${entry.category ?? "unknown"}.`,
      "",
      identityLine(entry),
      textLine(entry),
    ].join("\n"),
    labels,
    ...facets,
  };
}

interface Filing {
  source: string;
  key: string;
  url: string | null;
  /** The tracker already held it, from an earlier run. */
  reused: boolean;
}

export interface FileDeferredResult {
  filed: Filing[];
  /** Filed, but the entry could not be replaced: printed so it is not lost. */
  unrecorded: Filing[];
  remaining: DeferredEntry[];
  /** Left in the body for a person to file, each with why. */
  forPerson: Array<{ entry: DeferredEntry; why: string }>;
  /** Why entries remain or a filing went unrecorded; `null` when neither. */
  why: string | null;
}

const sameEntry = (a: DeferredEntry, b: DeferredEntry): boolean =>
  a.source === b.source && a.fingerprint === b.fingerprint;

const message = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** An issue the tracker holds for an entry, which then needs only recording. */
interface Held {
  issue: Issue;
  identifier: string;
  url: string | null;
  /** The issue body's lines, to compare against the entry's text as it stands when recorded. */
  lines: string[];
}

/**
 * An issue the tracker already holds for the entry: one whose body carries
 * its identity line as a line of its own. An issue that only mentions the
 * source url, or names another fingerprint on it, is not this entry's.
 * `lines` lets a later read of the entry tell whether it was filed from that text.
 */
async function alreadyFiled(
  tracker: Tracker,
  entry: DeferredEntry,
): Promise<Held | null> {
  const identity = identityLine(entry);
  for (const hit of await tracker.searchIssues(entry.source, {
    includeClosed: true,
  })) {
    const issue = await tracker.getIssue(hit.identifier);
    const lines = findingIdentityLines(issue?.description ?? "");
    if (issue !== null && lines.includes(identity))
      return {
        issue,
        identifier: issue.identifier,
        url: issue.url,
        lines,
      };
  }
  return null;
}

/**
 * Replace `entry` with the issue it was filed as. Already recorded as that
 * issue is a no-op; an entry since removed, recorded as another issue, or
 * changed from the text that was filed is refused, so the filing is reported
 * rather than counted as recorded.
 */
async function recordFiling(
  forge: PrBodyForge,
  pr: string,
  entry: DeferredEntry,
  issue: { identifier: string; url: string | null },
): Promise<void> {
  await updatePrBody(
    forge,
    pr,
    (current) => {
      const now = deferredEntries(current).find((e) => sameEntry(e, entry));
      if (now === undefined)
        throw new DeferredSectionError(
          "the entry was removed from the body after it was read",
        );
      if (now.filed !== undefined) {
        if (now.filed.key === issue.identifier) return null;
        throw new DeferredSectionError(
          `the entry is already recorded as ${now.filed.key}`,
        );
      }
      if (now.text !== entry.text)
        throw new DeferredSectionError(
          "the entry changed after it was filed: file the corrected finding by hand or close the issue",
        );
      return withFiledEntry(current, entry, {
        key: issue.identifier,
        url: issue.url,
      });
    },
    (after) =>
      deferredEntries(after).some(
        (e) => sameEntry(e, entry) && e.filed?.key === issue.identifier,
      ),
  );
}

/**
 * `initial` as the body holds it now, or `null` when it is gone or filed:
 * a person may have corrected, removed or filed it while earlier entries
 * were filed.
 */
async function stillOpen(
  forge: PrBodyForge,
  pr: string,
  initial: DeferredEntry,
): Promise<DeferredEntry | null> {
  const now = deferredEntries((await forge.read(pr)).body).find((e) =>
    sameEntry(e, initial),
  );
  return now === undefined || now.filed !== undefined ? null : now;
}

type Got = {
  issue: { identifier: string; url: string | null };
  reused: boolean;
  stale: boolean;
};

/**
 * The issue for a `Held` one: reused, never searched for again, so it cannot
 * lead to a creation. `stale` marks one filed from a text other than the
 * `entry`'s as it stands now, which must not replace the corrected entry.
 */
const heldIssue = (found: Held, entry: DeferredEntry): Got => ({
  issue: { identifier: found.identifier, url: found.url },
  reused: true,
  stale: !found.lines.includes(textLine(entry)),
});

/** Old one-finding issues predate batches and have an explicit body shape. */
function legacyIndividualIssue(issue: Issue): boolean {
  return /^Filed by `?file-deferred\.ts`?\b/.test(issue.description);
}

/** Repair the setup of an existing open batch before its entry is recorded as filed. */
async function readyHeld(
  tracker: Tracker,
  found: Held,
  entry: DeferredEntry,
  context: { pr: string; originating?: string | undefined; plan: Plan | null },
): Promise<Got> {
  const got = heldIssue(found, entry);
  if (
    got.stale ||
    ["completed", "canceled", "duplicate"].includes(found.issue.state.type)
  )
    return got;
  const marker = leadingKeyLine(found.issue.description);
  const key = /^<!-- defer-batch-key: repo=(\S+) pr=(\d+) type=(\S+) -->$/.exec(
    marker ?? "",
  );
  if (key === null) {
    if (!legacyIndividualIssue(found.issue))
      throw new JigError(
        "deferral",
        "The held issue has no verifiable batch key or legacy individual-issue shape; do not record the finding as filed",
      );
    return got;
  }
  const [, repo, pr, type] = key;
  if (!repo || !pr || !type || pr !== context.pr)
    throw new JigError(
      "deferral",
      "The held batch key does not name this pull request",
    );
  await deferToTracker(tracker, {
    repo,
    pr,
    type,
    identity: identityLine(entry),
    text: `${entryHeading(entry)}\n\n${entry.text}\n\n${identityLine(entry)}\n${textLine(entry)}`,
    category: entry.category ?? "unknown",
    priority: severityPriority(entry.severity ?? "unknown"),
    size: context.plan?.facets.size,
    defaultedSize: entry.size === undefined,
    sizeRefusal: context.plan?.sizeRefusal,
    labels: context.plan?.labels ?? found.issue.labels,
    ...(context.plan?.labelConflict === undefined
      ? {}
      : { labelConflict: context.plan.labelConflict }),
    originating: context.originating,
  });
  return got;
}

/**
 * The issue for `entry` when none was held: one a fresh search finds (the
 * guard against a duplicate), else `draft` filed.
 */
async function issueOf(
  tracker: Tracker,
  entry: DeferredEntry,
  draft: ReturnType<typeof issueFor>,
  context: {
    pr: string;
    url: string;
    originating?: string | undefined;
    plan?: Plan | null;
  },
): Promise<Got> {
  const found = await alreadyFiled(tracker, entry);
  return found !== null
    ? readyHeld(tracker, found, entry, {
        ...context,
        plan: context.plan ?? null,
      })
    : {
        issue: await deferToTracker(tracker, {
          repo:
            reviewConfig().repo_label ??
            new URL(context.url).pathname.split("/").slice(1, 3).join("/"),
          pr: context.pr,
          type: draft.type ?? entry.type ?? "unknown",
          identity: identityLine(entry),
          text: draft.description,
          category: entry.category ?? "unknown",
          priority: draft.priority ?? 3,
          size: draft.size,
          defaultedSize: entry.size === undefined,
          sizeRefusal: context.plan?.sizeRefusal,
          labels: draft.labels,
          originating: context.originating,
        }),
        reused: false,
        stale: false,
      };
}

/** An unfiled entry this run files: the issue the tracker holds for it, else how a new one is filed. */
type Open =
  | { entry: DeferredEntry; held: Held; plan: Plan | { why: string } | null }
  | { entry: DeferredEntry; held: null; plan: Plan };

type How = { held: Held; plan: Plan | null } | { held: null; plan: Plan };

/** How `entry` is filed: as the issue it was found to hold, else as its plan, or why a person files it. */
async function howToFile(
  initial: Open,
  entry: DeferredEntry,
  plan: (entry: DeferredEntry) => Promise<Plan | { why: string }>,
  reviewVocabulary: RecordedVocabulary | undefined,
): Promise<How | { why: string }> {
  if (initial.held !== null) {
    // A person can correct the entry between the initial search and this
    // fresh read. Validate the current recorded vocabulary before recording a
    // held issue, so an old acceptance cannot bypass a correction.
    const recorded = recordedEntryError(entry, reviewVocabulary);
    if (recorded !== null) return { why: recorded };
    if (
      !/^<!-- defer-batch-key: repo=\S+ pr=\d+ type=\S+ -->$/.test(
        leadingKeyLine(initial.held.issue.description) ?? "",
      )
    )
      return { held: initial.held, plan: null };

    // Batch repair also needs the current facets and labels.
    const next = await plan(entry);
    if ("why" in next) return next;
    return { held: initial.held, plan: next };
  }
  const next = await plan(entry);
  return "why" in next ? next : { held: null, plan: next };
}

/**
 * File every unfiled entry of the pull request's section through `tracker`.
 * `onFiled` hears of each filing before its entry is replaced.
 */
export async function fileDeferred(
  forge: PrBodyForge,
  tracker: Tracker | null,
  pr: string,
  opts: {
    label: string;
    /** The repository's facets, which it has and their values; `null` with no tracker. */
    facets: Facets | null;
    /** The repository's label taxonomy, whose required groups an issue carries a label of; absent or `null` with none. */
    taxonomy?: Taxonomy | null;
    reviewVocabulary?: RecordedVocabulary;
    /** The change-area catalog those labels are derived from, read only when a group needs one; the configured one by default. */
    catalog?: () => CatalogSource;
    dryRun?: boolean;
    noTrackerWhy?: string;
    onFiled?: (f: Filing) => void;
    originating?: string | undefined;
  },
): Promise<FileDeferredResult> {
  const { body, url } = await forge.read(pr);
  const result: FileDeferredResult = {
    filed: [],
    unrecorded: [],
    remaining: [],
    forPerson: [],
    why: null,
  };
  const plan = planner(forge, pr, {
    ...opts,
    screened: tracker?.unavailableFacets !== undefined,
  });
  const open = await fileable(
    deferredEntries(body),
    tracker,
    plan,
    opts.reviewVocabulary,
    result,
  );
  const skipped = whyNotFiling(tracker, opts);
  if (tracker === null || skipped !== null) {
    result.remaining = open.map((o) => o.entry);
    if (open.length > 0) result.why = skipped;
    return result;
  }
  for (const [i, initial] of open.entries()) {
    const entry = await stillOpen(forge, pr, initial.entry);
    if (entry === null) continue;
    const how = await howToFile(initial, entry, plan, opts.reviewVocabulary);
    if ("why" in how) {
      result.forPerson.push({ entry, why: how.why });
      continue;
    }
    const step = await fileOne(forge, tracker, pr, entry, {
      ...opts,
      url,
      how,
      originating: opts.originating ?? originatingFromBody(body),
    });
    if (step.refused === true) {
      result.forPerson.push({ entry, why: step.why });
      continue;
    }
    if (step.why === null) {
      result.filed.push(step.filing);
      continue;
    }
    const held = [step.filing].filter((filing) => filing !== null);
    result.unrecorded.push(...held);
    result.remaining = open.slice(i + held.length).map((o) => o.entry);
    result.why = step.why;
    return result;
  }
  return result;
}

/**
 * What each entry is filed as, or why a person files it. The review threads'
 * files are read once, and the catalog once, the first time an entry needs a
 * label derived — a required group its label leaves unfilled, or a choice of
 * the label's own the areas may supply; a repository whose taxonomy requires
 * no other group and whose followup label carries no unmet choice reads
 * neither.
 */
function planner(
  forge: PrBodyForge,
  pr: string,
  opts: {
    label: string;
    facets: Facets | null;
    taxonomy?: Taxonomy | null;
    reviewVocabulary?: RecordedVocabulary;
    catalog?: () => CatalogSource;
    screened: boolean;
  },
): (entry: DeferredEntry) => Promise<Plan | { why: string }> {
  const taxonomy = opts.taxonomy ?? null;
  let paths: Promise<Map<string, string>> | undefined;
  let catalog: CatalogSource | undefined;
  const readCatalog = () => {
    catalog ??= (opts.catalog ?? configuredCatalog)();
    return catalog;
  };
  return async (entry) => {
    const recorded = recordedEntryError(entry, opts.reviewVocabulary);
    if (recorded !== null) return { why: recorded };
    const checked = entryFacets(entry, opts.facets, opts.screened);
    if ("why" in checked) return checked;
    const { sizeRefusal, ...facets } = checked;
    let file: FindingFile = { none: "it is a summary finding" };
    const entryType = facets.type ?? entry.type;
    if (
      entry.fingerprint === undefined &&
      (unfilledGroups(opts.label, taxonomy).length > 0 ||
        (taxonomy !== null && unmetChoice([opts.label], taxonomy, entryType)))
    ) {
      paths ??= forge.threadPaths(pr);
      const path = (await paths).get(entry.source);
      file =
        path === undefined
          ? {
              none: `no review thread of this pull request starts at ${entry.source}`,
            }
          : { path };
    }
    const labels = entryLabels(
      opts.label,
      file,
      taxonomy,
      readCatalog,
      [],
      entryType,
    );
    if ("why" in labels) return labels;
    return {
      facets,
      sizeRefusal,
      labels: labels.labels,
      ...(taxonomy === null
        ? {}
        : {
            labelConflict: (all: string[]) => {
              const conflict = validateLabels(all, taxonomy).errors.find((e) =>
                e.startsWith("more than one label of group"),
              );
              return conflict === undefined
                ? undefined
                : `Batch labels contradict the taxonomy: ${conflict}`;
            },
          }),
    };
  };
}

/**
 * The unfiled entries this run can file; each it cannot (no type or
 * severity recorded, a value the repository lacks, or a required group whose
 * label cannot be derived) goes to `result`'s `forPerson`, with why. An entry
 * the tracker already holds an issue for needs only recording, so it is not
 * planned, and carries that issue forward.
 */
async function heldPlan(
  held: Held,
  entry: DeferredEntry,
  plan: (entry: DeferredEntry) => Promise<Plan | { why: string }>,
  reviewVocabulary?: RecordedVocabulary,
): Promise<Plan | { why: string } | null> {
  const recorded = recordedEntryError(entry, reviewVocabulary);
  if (recorded !== null) return { why: recorded };
  if (
    !/^<!-- defer-batch-key: repo=\S+ pr=\d+ type=\S+ -->$/.test(
      leadingKeyLine(held.issue.description) ?? "",
    )
  )
    return null;
  return await plan(entry);
}

async function fileable(
  entries: DeferredEntry[],
  tracker: Tracker | null,
  plan: (entry: DeferredEntry) => Promise<Plan | { why: string }>,
  reviewVocabulary: RecordedVocabulary | undefined,
  result: FileDeferredResult,
): Promise<Open[]> {
  const open: Open[] = [];
  for (const entry of entries) {
    if (entry.filed !== undefined) continue;
    const held = tracker === null ? null : await alreadyFiled(tracker, entry);
    if (held !== null) {
      open.push({
        entry,
        held,
        plan: await heldPlan(held, entry, plan, reviewVocabulary),
      });
      continue;
    }
    const found = await plan(entry);
    if ("why" in found) result.forPerson.push({ entry, why: found.why });
    else open.push({ entry, held: null, plan: found });
  }
  return open;
}

function recordedEntryError(
  entry: DeferredEntry,
  vocabulary: RecordedVocabulary | undefined,
): string | null {
  if (
    vocabulary === undefined ||
    entry.type === undefined ||
    entry.severity === undefined
  )
    return null;
  return recordedError(
    {
      type: entry.type,
      severity: entry.severity,
      category: entry.category ?? "unknown",
      ...(entry.size === undefined ? {} : { size: entry.size }),
    },
    vocabulary,
  );
}

/** Why a run files nothing at all, or `null` when it can file. */
function whyNotFiling(
  tracker: Tracker | null,
  opts: { dryRun?: boolean; noTrackerWhy?: string },
): string | null {
  if (opts.dryRun) return "a dry run files nothing";
  if (tracker === null)
    return opts.noTrackerWhy ?? "no tracker adapter can file";
  return null;
}

/**
 * File one open entry and record its issue in the entry. `why` names what
 * stopped the run; `filing` is the issue the tracker holds, or `null` when it
 * refused before holding one.
 */
async function fileOne(
  forge: PrBodyForge,
  tracker: Tracker,
  pr: string,
  entry: DeferredEntry,
  opts: {
    url: string;
    /** The issue the tracker holds, or how a new one is filed. */
    how: How;
    originating?: string | undefined;
    onFiled?: (f: Filing) => void;
  },
): Promise<
  | { filing: Filing; why: null; refused?: false }
  | { filing: Filing | null; why: string; refused?: false }
  | { filing: null; why: string; refused: true }
> {
  let got: Got;
  try {
    got =
      opts.how.held !== null
        ? await readyHeld(tracker, opts.how.held, entry, {
            pr,
            originating: opts.originating,
            plan: opts.how.plan,
          })
        : await issueOf(
            tracker,
            entry,
            issueFor(
              entry,
              pr,
              opts.url,
              opts.how.plan.labels,
              opts.how.plan.facets,
            ),
            {
              pr,
              url: opts.url,
              originating: opts.originating,
              plan: opts.how.plan,
            },
          );
  } catch (err) {
    if (err instanceof DeferralRefused)
      return { filing: null, why: err.message, refused: true };
    return { filing: null, why: `the tracker refused: ${message(err)}` };
  }
  const { issue, reused, stale } = got;
  const filing = {
    source: entry.source,
    key: issue.identifier,
    url: issue.url,
    reused,
  };
  opts.onFiled?.(filing);
  if (stale)
    return {
      filing,
      why: `${issue.identifier} was filed from an earlier text of this entry, which has been corrected since; update or close that issue, then record it in the entry by hand`,
    };
  try {
    await recordFiling(forge, pr, entry, issue);
  } catch (err) {
    return {
      filing,
      why: `${issue.identifier} was filed, but its entry could not be replaced: ${message(err)}`,
    };
  }
  return { filing, why: null };
}

/**
 * The `**deferred**` answers whose entry the section lacks: an entry a
 * person's save of the body dropped. A thread's entry is keyed on its source,
 * a summary finding's on its fingerprint, so losing one of several findings
 * deferred from the same comment is seen.
 */
export async function missingEntries(
  forge: PrBodyForge,
  pr: string,
): Promise<DeferredReply[]> {
  const [answers, { body, url }] = await Promise.all([
    forge.answers(pr),
    forge.read(pr),
  ]);
  const replies = deferredReplies(answers, url);
  const entries = deferredEntries(body);
  const sources = new Set(entries.map((e) => e.source));
  const fingerprints = new Set(
    entries.flatMap((e) =>
      e.fingerprint === undefined ? [] : [e.fingerprint],
    ),
  );
  return replies.filter((r) =>
    "thread" in r ? !sources.has(r.thread) : !fingerprints.has(r.fingerprint),
  );
}

/** The issue explicitly linked by the pull request, independent of its tracker. */
function originatingFromBody(body: string): string | undefined {
  const keys = issueKeysOrNull();
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trimStart();
    const separator = line.indexOf(" ");
    if (separator < 1) continue;
    const verb = line.slice(0, separator).toLowerCase();
    if (!["closes", "fixes", "resolves", "refs"].includes(verb)) continue;
    const rest = line.slice(separator).trimStart();
    const end = [...rest].findIndex((char) => /\s/.test(char));
    const candidate = end < 0 ? rest : rest.slice(0, end);
    const key = keys?.normalize(candidate);
    if (key !== null && key !== undefined) return key;
    if (
      keys === null &&
      /^(#[1-9]\d*|[A-Za-z][A-Za-z0-9]*-\d+)$/.test(candidate)
    )
      return candidate;
  }
  return undefined;
}

/** What a missing entry's answer was deferring. */
function answered(m: DeferredReply): string {
  return "thread" in m ? m.thread : `the summary finding ${m.fingerprint}`;
}

/** The configured tracker, its follow-up label, facets and label taxonomy, or why none can file. */
export function configuredTracker(
  values: Record<string, unknown> = readConfig(),
): {
  tracker: Tracker | null;
  label: string;
  facets: Facets | null;
  taxonomy: Taxonomy | null;
  reviewVocabulary?: RecordedVocabulary;
  why?: string;
} {
  try {
    const review = parseReviewConfig(values.review);
    const config = deferralTrackerConfig(values, review);
    return {
      tracker: openTracker(config),
      label: config.labels.followup,
      facets: facetsOf(config, consumerRoot()),
      taxonomy: readTaxonomy(consumerRoot(), config.taxonomy),
      reviewVocabulary: review.taxonomy ?? {},
    };
  } catch (err) {
    return {
      tracker: null,
      label: "pr-followup",
      facets: null,
      taxonomy: null,
      why: `no tracker adapter can file: ${message(err)}`,
    };
  }
}

/** An entry by its source, and its fingerprint where it has one. */
const named = (e: DeferredEntry) =>
  `${e.source} ${e.fingerprint ?? ""}`.trimEnd();

/** What a run that left work undone prints, and its exit code. */
function report(r: FileDeferredResult, dryRun: boolean): number {
  const byHand = () => {
    for (const p of r.forPerson)
      console.error(
        `  stays in the body for a person to file through ${BY_HAND}: ${named(p.entry)}: ${p.why}`,
      );
  };
  if (dryRun) {
    for (const e of r.remaining)
      process.stdout.write(`would file ${e.source}\n`);
    byHand();
    return 0;
  }
  if (r.why === null) {
    if (r.forPerson.length === 0) return 0;
    console.error(
      `file-deferred: ${r.forPerson.length} entr${r.forPerson.length === 1 ? "y stays" : "ies stay"} in the body for a person to file`,
    );
    byHand();
    return 3;
  }
  console.error(`file-deferred: ${r.why}`);
  for (const f of r.unrecorded)
    console.error(`  filed, not recorded: ${f.key} for ${f.source}`);
  for (const e of r.remaining)
    console.error(`  stays in the body: ${named(e)}`);
  byHand();
  return r.unrecorded.length > 0 || r.why.startsWith("the tracker refused")
    ? 1
    : 3;
}

export async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const rest = args.filter((a) => a !== "--dry-run");
  const pr = rest[0] ?? "";
  if (rest.length !== 1 || !/^\d+$/.test(pr))
    fail(2, "usage: file-deferred.ts <PR> [--dry-run]");
  const { tracker, label, facets, taxonomy, reviewVocabulary, why } =
    configuredTracker();
  const forge = ghPrBodyForge();
  let code: number;
  let missing: DeferredReply[];
  try {
    const r = await fileDeferred(forge, tracker, pr, {
      label,
      facets,
      taxonomy,
      reviewVocabulary: reviewVocabulary ?? {},
      dryRun,
      ...(why === undefined ? {} : { noTrackerWhy: why }),
      onFiled: (f) =>
        process.stdout.write(
          `${f.reused ? "found" : "filed"} ${f.key} ${f.url ?? ""} for ${f.source}\n`,
        ),
    });
    code = report(r, dryRun);
    missing = await missingEntries(forge, pr);
  } catch (err) {
    fail(1, `file-deferred: ${message(err)}`);
  }
  for (const m of missing)
    console.error(
      `file-deferred: ${m.reply} answers ${answered(m)} **deferred** and links the Deferred section, which has no entry for it; restore the entry from the reply or file the finding by hand`,
    );
  if (code === 1) return 1;
  return missing.length > 0 ? 4 : code;
}

if (import.meta.main) runMain("file-deferred", main);
