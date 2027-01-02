/**
 * `tracker.ts create`: file one issue and record the relations its draft
 * names. Every issue the draft names is looked up first, so a mistyped key
 * files nothing. A relation that fails afterwards leaves the one issue, and
 * the answer names what is missing, so nobody files it again.
 */
import type {
  NewIssue,
  Tracker,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { TrackerRequestError } from "../../../../../../plugin/shared/tracker/port.ts";
import {
  Filing,
  type FilingRelation,
  withFiling,
} from "../../../shared/tracker/filing.ts";

/** The exit code of a filing that left a relation out: the issue exists. */
const INCOMPLETE_EXIT = 13;

export interface IssueDraft extends NewIssue {
  /** The issues that block the new one. */
  blockedBy?: string[];
  /** The issues it is related to. */
  related?: string[];
}

export interface Filed {
  identifier: string;
  url: string | null;
  /** What was recorded, when the draft named relations. */
  relations?: { type: FilingRelation["type"]; issue: string }[];
  missing?: { type: FilingRelation["type"]; issue: string; reason: string }[];
}

export type FilingTracker = Pick<
  Tracker,
  "createIssue" | "getIssue" | "relate" | "team"
>;

/** Each relation the draft names, once, with the other issue as the tracker knows it. */
async function relationsOf(
  tracker: FilingTracker,
  named: readonly (readonly [FilingRelation["type"], readonly string[]])[],
): Promise<FilingRelation[]> {
  const found = new Map<string, FilingRelation>();
  for (const [type, keys] of named)
    for (const key of keys) {
      const issue = await tracker.getIssue(key);
      if (issue === null)
        throw new TrackerRequestError(
          "refused",
          `issue ${key} does not exist, or is not visible; nothing was filed`,
        );
      found.set(`${type} ${issue.id}`, {
        type,
        issue: issue.identifier,
        id: issue.id,
      });
    }
  return [...found.values()];
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Records one relation of the new issue, or says why it is missing. */
async function recorded(
  tracker: FilingTracker,
  key: string,
  { type, issue }: FilingRelation,
): Promise<string | undefined> {
  try {
    await (type === "blocked_by"
      ? tracker.relate(issue, "blocks", key)
      : tracker.relate(key, "related", issue));
    return undefined;
  } catch (error) {
    return reasonOf(error);
  }
}

/** Files `draft`, then records its relations on the new issue alone. */
export async function fileIssue(
  tracker: FilingTracker,
  { blockedBy = [], related = [], ...draft }: IssueDraft,
): Promise<Filed> {
  const wanted = await relationsOf(tracker, [
    ["blocked_by", blockedBy],
    ["related", related],
  ]);
  const filing = new Filing(tracker.team, draft, wanted);
  return withFiling(filing, async () => {
    let filed: Filed;
    try {
      filed = await tracker.createIssue(draft);
    } catch (error) {
      throw filing.refusal === undefined
        ? error
        : new TrackerRequestError("refused", filing.refusal);
    }
    if (wanted.length === 0) return filed;
    const relations: NonNullable<Filed["relations"]> = [];
    const missing: NonNullable<Filed["missing"]> = [];
    const unread = await tracker.getIssue(filed.identifier).then(
      (issue) => {
        if (issue === null) return "the new issue is not visible yet";
        filing.created(issue.id);
        return undefined;
      },
      (error: unknown) => `the new issue cannot be read: ${reasonOf(error)}`,
    );
    for (const relation of wanted) {
      const { type, issue } = relation;
      const reason =
        unread ?? (await recorded(tracker, filed.identifier, relation));
      if (reason === undefined) relations.push({ type, issue });
      else missing.push({ type, issue, reason });
    }
    return {
      ...filed,
      relations,
      ...(missing.length === 0 ? {} : { missing }),
    };
  });
}

/** The exit code for what `fileIssue` returned; names each missing relation on standard error. */
export function filingExit(out: unknown): number {
  const { identifier, missing = [] } = out as Filed;
  if (missing.length === 0) return 0;
  console.error(
    [
      `${identifier} is filed; do not file it again. Missing on it:`,
      ...missing.map(
        ({ type, issue, reason }) =>
          `- ${type === "blocked_by" ? "blocked by" : "related to"} ${issue}: ${reason}`,
      ),
    ].join("\n"),
  );
  return INCOMPLETE_EXIT;
}
