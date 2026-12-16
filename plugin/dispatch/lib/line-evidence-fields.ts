/**
 * The readers' check of the line's optional evidence
 * (`line-evidence-contract.ts`). The evidence is an addition: a record that
 * another release or another machine wrote in a form this one does not read
 * is left out on its own, and the needs, the queue and the sessions beside it
 * still read. Each one left out is reported (`shared/dropped.ts`), and the
 * repository's notes say how many pieces of its work did not read, so a
 * shorter list is not taken for a whole one. Portable: the hub's core imports
 * it for a reported line.
 */
import { dropped } from "../../shared/dropped.ts";
import {
  type Fields,
  hasFields,
  isNumber,
  isString,
  listOf,
  nullOr,
} from "./line-fields.ts";

const oneOf =
  (...values: string[]) =>
  (value: unknown): boolean =>
    isString(value) && values.includes(value);
const isFlag = (value: unknown): boolean => typeof value === "boolean";
const isCount = (value: unknown): boolean =>
  isNumber(value) && Number.isInteger(value) && value >= 0;

const isGaps = listOf({ field: isString, reason: isString });
const isAreas = nullOr(listOf({ key: isString, highRisk: isFlag }));
const isPriority = nullOr((value) =>
  hasFields(value, {
    value: oneOf("urgent", "high", "medium", "low", "unset"),
    readAt: isString,
  }),
);

const ROUND_FACTS: Fields = {
  newComments: nullOr(isCount),
  unresolved: nullOr(isCount),
  buildFailed: nullOr(isFlag),
  conflict: nullOr(isFlag),
};

/** A round whose every `null` is explained: a reader shows the reason in its place, so a round without one is not shown at all. */
function isRound(value: unknown): boolean {
  if (
    !hasFields(value, {
      ...ROUND_FACTS,
      round: isCount,
      head: nullOr(isString),
      at: nullOr(isString),
      gaps: isGaps,
    })
  )
    return false;
  const round = value as Record<string, unknown> & {
    gaps: Array<{ field: string }>;
  };
  const explained = new Set(round.gaps.map((gap) => gap.field));
  const fields = ["head", "at", ...Object.keys(ROUND_FACTS)];
  // A whole-round gap is a wholly missing observation, never a partly observed one.
  if (explained.has("round"))
    return (
      round.gaps.length === 1 && fields.every((field) => round[field] === null)
    );
  return fields.every((field) => round[field] !== null || explained.has(field));
}

const isWork = (value: unknown): boolean =>
  hasFields(value, {
    repo: isString,
    pr: nullOr(isCount),
    item: nullOr(isString),
    observedAt: isString,
    priority: isPriority,
    head: nullOr(isString),
    base: (value) => value === undefined || value === null || isString(value),
    areas: isAreas,
    diff: nullOr((diff) =>
      hasFields(diff, {
        files: isCount,
        additions: isCount,
        deletions: isCount,
      }),
    ),
    rounds: (rounds) => Array.isArray(rounds) && rounds.every(isRound),
    roundsOmitted: isCount,
    intervals: listOf({
      kind: oneOf("active", "waiting", "stalled", "review", "ci", "unknown"),
      from: isString,
      to: nullOr(isString),
    }),
    intervalsOmitted: isFlag,
    gaps: isGaps,
  });

const isMergeEvidence = (value: unknown): boolean =>
  hasFields(value, {
    priority: isPriority,
    releases: nullOr(
      listOf({ item: isString, title: isString, url: nullOr(isString) }),
    ),
    highRiskLines: nullOr(isCount),
    changedLines: nullOr(isCount),
    changedFiles: nullOr(isCount),
    areas: isAreas,
    recheck: nullOr(listOf({ pr: isCount, sharedFiles: isCount })),
    base: (base) =>
      hasFields(base, { branch: nullOr(isString), head: nullOr(isString) }),
    head: isString,
    readyAt: nullOr(isString),
    gaps: isGaps,
  });

/** Whether `value` is a question's durable record. */
const isQuestionRecord = (value: unknown): boolean =>
  hasFields(value, {
    id: isString,
    version: nullOr(isString),
    receiver: nullOr(isString),
    evidence: listOf({
      kind: oneOf("pull-request", "item", "thread", "comment"),
      label: isString,
      url: isString,
    }),
    sent: nullOr((sent) =>
      hasFields(sent, {
        actor: isString,
        authenticatedBy: oneOf("forge", "tracker", "tailnet"),
        at: nullOr(isString),
        option: nullOr(isString),
        url: nullOr(isString),
      }),
    ),
    receipt: nullOr((receipt) =>
      hasFields(receipt, {
        outcome: oneOf("acted", "held", "refused", "expired"),
        at: nullOr(isString),
        detail: nullOr(isString),
      }),
    ),
  });

type Entry = Record<string, unknown>;

/** Report a record that is left out of the line. */
const leftOut = (what: string, repo: unknown): void =>
  dropped(
    `a \`${what}\` record${isString(repo) ? ` of ${repo}` : ""} is not in a form this release reads`,
    "the rest of the line reads without it",
  );

const isEntry = (value: unknown): value is Entry =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `entry` without `field` when its value does not pass `check`. */
function without(
  entry: Entry,
  field: string,
  check: (value: unknown) => boolean,
): Entry {
  if (entry[field] === undefined || check(entry[field])) return entry;
  const { [field]: _unread, ...rest } = entry;
  leftOut(field, entry.repo);
  return rest;
}

/** `entry` with each mapping in the list `field` read through `read`. */
const within = (
  entry: Entry,
  field: string,
  read: (item: Entry) => Entry,
): Entry =>
  Array.isArray(entry[field])
    ? {
        ...entry,
        [field]: entry[field].map((item) =>
          isEntry(item) ? read(item) : item,
        ),
      }
    : entry;

const questionsIn = (need: Entry): Entry =>
  within(need, "decisions", (decision) =>
    without(decision, "questionRecord", isQuestionRecord),
  );

/** `repo` with a note of how many pieces of its work did not read. */
function noted(repo: Entry, unread: ReadonlyMap<unknown, number>): Entry {
  const count = unread.get(repo.slug);
  return count === undefined || !Array.isArray(repo.notes)
    ? repo
    : {
        ...repo,
        notes: [
          ...repo.notes,
          `${count} of its work records did not read: another release wrote them in a form this one does not know`,
        ],
      };
}

/** `line` with the pieces of work this release reads, and each repository's count of those it does not. */
function withReadableWork({ work, ...line }: Entry): Entry {
  if (!Array.isArray(work)) {
    leftOut("work", undefined);
    return line;
  }
  const unread = new Map<unknown, number>();
  const read = work.filter((piece) => {
    if (isWork(piece)) return true;
    const repo = isEntry(piece) ? piece.repo : undefined;
    leftOut("work", repo);
    unread.set(repo, (unread.get(repo) ?? 0) + 1);
    return false;
  });
  return {
    ...within(line, "repos", (repo) => noted(repo, unread)),
    ...(isEntry(line.repo) && unread.size > 0
      ? { repo: { ...line.repo, workUnread: true } }
      : {}),
    work: read,
  };
}

/** `line` with every evidence record this release cannot read left out, and all else as it is. */
export function withReadableEvidence(line: Entry): Entry {
  const read = [
    (l: Entry) => within(l, "needs", questionsIn),
    (l: Entry) =>
      within(l, "ready", (card) => without(card, "evidence", isMergeEvidence)),
    (l: Entry) =>
      within(l, "settled", (entry) =>
        without(
          entry,
          "questions",
          (list) => Array.isArray(list) && list.every(isQuestionRecord),
        ),
      ),
  ].reduce((l, step) => step(l), line);
  return read.work === undefined ? read : withReadableWork(read);
}
