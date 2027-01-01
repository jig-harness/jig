// Scope: whether a Jira issue's history proves that a claim's own writes took
// the issue, and which of them may still be taken back. Pure: the caller reads
// Jira and acts. Jira answers a write with an empty 204, so only the history is
// a receipt; and every dispatcher acts as one account, so an entry's author
// alone never proves a write: a write that was really sent has to explain it.

/** The fields a claim writes, by Jira's field ID. */
export type JiraClaimField = "assignee" | "status";

/** What a claim saved before its first write. */
export interface JiraClaimIntent {
  /** The account every dispatcher of this Hub acts as. */
  readonly accountId: string;
  /** The issue's values in the read right before. */
  readonly assigneeId: string | null;
  readonly statusId: string;
  /** The status the claim moves the issue to. */
  readonly targetStatusId: string;
  /** Every history entry of that read, which reached the last page. */
  readonly seenEntryIds: readonly string[];
  readonly hubId: string;
  readonly leaseId: string;
}

/** One write that Jira applied, or whose answer is unknown. Never one that Jira
 * definitely refused (400, 409): another server's equal change would then pass
 * for ours. */
export interface JiraSentWrite {
  readonly field: JiraClaimField;
  readonly from: string | null;
  readonly to: string | null;
}

/** An author as Jira names one; null where it names none. */
export interface JiraAuthor {
  readonly accountId: string | null;
  readonly accountType: string | null;
}

export interface JiraHistoryEntry {
  readonly id: string;
  readonly createdAtMs: number;
  /** Null where Jira names no author. */
  readonly author: JiraAuthor | null;
  readonly items: readonly {
    readonly fieldId: string;
    readonly from: string | null;
    readonly to: string | null;
    /** The name of `from`, where Jira gives one. */
    readonly fromText?: string;
  }[];
}

/** A comment that holds a Jig claim marker. */
export interface JiraMarkerComment {
  readonly id: string;
  /** By Jira's clock. */
  readonly createdAtMs: number;
  readonly author: JiraAuthor | null;
  readonly hubId: string;
  readonly leaseId: string;
}

export interface JiraClaimEvidence {
  readonly intent: JiraClaimIntent;
  /** Every such write of this claim, an undo too. */
  readonly sent: readonly JiraSentWrite[];
  /** `complete` only when the read reached the last page. */
  readonly history: {
    readonly entries: readonly JiraHistoryEntry[];
    readonly complete: boolean;
  };
  /** The issue as it stands now. */
  readonly issue: {
    readonly assigneeId: string | null;
    readonly statusId: string;
  };
  readonly markers: {
    readonly comments: readonly JiraMarkerComment[];
    readonly complete: boolean;
  };
  /** Every lease this Hub ever gave out, not only this issue's: an app that
   * clones an issue takes its markers along. */
  readonly knownLeaseIds: readonly string[];
  /** When the operator last confirmed that nothing else serves the project, by
   * Jira's clock; null for never. Foreign markers from before it are no news. */
  readonly confirmedAtMs: number | null;
}

/** - `claimed`: the agent may start.
 * - `not-shown`: wait and read again; never send again.
 * - `issue-ends`: no claim on this issue; others go on.
 * - `project-stops`: another server or an unknown user of the Hub's account. */
export interface JiraClaimVerdict {
  readonly kind: "claimed" | "not-shown" | "issue-ends" | "project-stops";
  readonly reason: string;
  /** The history entry or comment that decided, if one did. */
  readonly restsOn: {
    readonly in: "history" | "comments";
    readonly id: string;
  } | null;
  /** The fields whose claimed value may be put back to the saved one. */
  readonly mayTakeBack: Readonly<Record<JiraClaimField, boolean>>;
}

type Finding = Pick<JiraClaimVerdict, "kind" | "reason" | "restsOn">;

/** One change of a claimed field since the intent, and what accounts for it:
 * - `write`: a sent write, from the value it was sent for;
 * - `overwrite`: a sent write that landed on another value;
 * - `workflow`: the customer's workflow, inside the entry of our transition;
 * - `other`: another account, or none that Jira names;
 * - `unexplained`: our account, but no write of ours. */
interface Change {
  readonly entry: JiraHistoryEntry;
  readonly field: JiraClaimField;
  readonly by: "write" | "overwrite" | "workflow" | "other" | "unexplained";
}

type Item = JiraSentWrite;

const FIELDS: readonly JiraClaimField[] = ["assignee", "status"];

const isId = (value: unknown) => typeof value === "string" && value !== "";
const isValue = (value: unknown) => value === null || isId(value);
const isItem = (item: JiraHistoryEntry["items"][number]) =>
  isId(item?.fieldId) &&
  (!FIELDS.some((field) => field === item.fieldId) ||
    (isValue(item.from) && isValue(item.to)));
const isEntry = (entry: JiraHistoryEntry) =>
  isId(entry?.id) && Array.isArray(entry.items);
const isMarker = (marker: JiraMarkerComment) =>
  [marker?.id, marker?.hubId, marker?.leaseId].every(isId);

/** Whether there is something to compare: all that this Hub saved, and a
 * history and comments. The types do not hold for stored or fetched data, and
 * two missing IDs would be equal. */
function isUsable(evidence: JiraClaimEvidence) {
  const { intent, sent, history, markers } = evidence;
  if (!intent) return false;
  const { accountId, statusId, targetStatusId, hubId, leaseId } = intent;
  const ids = [accountId, statusId, targetStatusId, hubId, leaseId];
  const lists = [ids, intent.seenEntryIds, evidence.knownLeaseIds];
  return (
    lists.every((list) => Array.isArray(list) && list.every(isId)) &&
    [sent, history?.entries, markers?.comments].every(Array.isArray) &&
    isValue(intent.assigneeId) &&
    sent.every(
      (write) =>
        FIELDS.includes(write?.field) &&
        isValue(write.from) &&
        isValue(write.to),
    )
  );
}

/** Whether everything new that was read from Jira can be understood, as far as
 * it can touch the claim: the values of other fields need not be IDs.
 * What cannot be is left out below, so a stop still shows beside it. */
export const isReadable = ({ intent, history, markers }: JiraClaimEvidence) =>
  history.entries.every(
    (entry) =>
      isEntry(entry) &&
      (intent.seenEntryIds.includes(entry.id) || entry.items.every(isItem)),
  ) && markers.comments.every(isMarker);

const itemsOf = (entry: JiraHistoryEntry): Item[] =>
  FIELDS.flatMap((field) =>
    entry.items
      .filter((item) => isItem(item) && item.fieldId === field)
      .map(({ from, to }) => ({ field, from, to })),
  );

const compare = (a: string, b: string) => Number(a > b) - Number(a < b);

/** The entries the saved read did not show, each once, in one fixed order, so
 * that the order of the input decides nothing. */
function newEntries({ intent, history }: JiraClaimEvidence) {
  const seen = new Set(intent.seenEntryIds);
  const byContent = new Map(
    history.entries
      .filter((entry) => isEntry(entry) && !seen.has(entry.id))
      .map((entry) => {
        const items = itemsOf(entry).toSorted((a, b) =>
          compare(JSON.stringify(a), JSON.stringify(b)),
        );
        const { id, author } = entry;
        const key = [id, author?.accountId, author?.accountType, items];
        return [JSON.stringify(key), { entry, items }] as const;
      }),
  );
  return [...byContent]
    .toSorted(([a], [b]) => compare(a, b))
    .map(([, value]) => value);
}

type NewEntry = ReturnType<typeof newEntries>[number];

/** Which item of each entry a sent write explains. A write explains one item
 * and an entry holds one write. Those that fit exactly are matched first, so
 * a write that landed on another value never takes the place of one. */
function explain(
  entries: readonly NewEntry[],
  sent: readonly JiraSentWrite[],
  field: JiraClaimField,
) {
  const open = sent.filter((write) => write.field === field);
  const explained = new Map<NewEntry, { item: Item; exact: boolean }>();
  for (const exact of [true, false])
    for (const entry of entries) {
      if (explained.has(entry)) continue;
      for (const item of entry.items) {
        const at = open.findIndex(
          ({ from, to }) =>
            item.field === field &&
            item.to === to &&
            (!exact || item.from === from),
        );
        if (at < 0) continue;
        open.splice(at, 1);
        explained.set(entry, { item, exact });
        break;
      }
    }
  return explained;
}

function changesOf(evidence: JiraClaimEvidence): Change[] {
  const { intent, sent } = evidence;
  const entries = newEntries(evidence);
  const own = entries.filter(
    ({ entry }) => entry.author?.accountId === intent.accountId,
  );
  const transitions = explain(own, sent, "status");
  // The assignee is a request of its own, so its entry is never a transition's.
  const assignments = explain(
    own.filter((entry) => !transitions.has(entry)),
    sent,
    "assignee",
  );
  const cause = (at: NewEntry, item: Item): Change["by"] => {
    if (!own.includes(at)) return "other";
    const match = transitions.get(at) ?? assignments.get(at);
    if (match?.item === item) return match.exact ? "write" : "overwrite";
    return transitions.has(at) ? "workflow" : "unexplained";
  };
  return entries.flatMap((at) =>
    at.items.map((item) => ({
      entry: at.entry,
      field: item.field,
      by: cause(at, item),
    })),
  );
}

const nameOf = (author: JiraAuthor | null) => {
  if (!author?.accountId) return "An account that Jira does not name";
  if (author.accountType === "app") return "An app or an automation rule";
  if (author.accountType === "atlassian") return "A person";
  return "An account of an unknown kind";
};

function changeFinding({ entry, field, by }: Change): Finding | null {
  const restsOn = { in: "history", id: entry.id } as const;
  const ends = (reason: string): Finding => ({
    kind: "issue-ends",
    reason,
    restsOn,
  });
  switch (by) {
    case "write":
      return null;
    case "unexplained":
      return {
        kind: "project-stops",
        reason: `The Hub's own Jira account changed the ${field}, but this Hub sent no such change: another server or a person uses the account.`,
        restsOn,
      };
    case "other":
      return ends(
        `${nameOf(entry.author)} changed the ${field} while Jig was taking the issue.`,
      );
    case "workflow":
      return ends(
        `The project's workflow changed the ${field} as part of Jig's own transition.`,
      );
    case "overwrite":
      return ends(
        `The ${field} had already changed when Jig's own change arrived.`,
      );
  }
}

const isOwnMarker = (
  { intent }: JiraClaimEvidence,
  { author, hubId, leaseId }: JiraMarkerComment,
) =>
  author?.accountId === intent.accountId &&
  hubId === intent.hubId &&
  leaseId === intent.leaseId;

/** Whether the operator confirmed the project after this marker was written.
 * Without both times it still counts. */
const isConfirmed = (
  { confirmedAtMs }: JiraClaimEvidence,
  { createdAtMs }: JiraMarkerComment,
) =>
  confirmedAtMs !== null &&
  Number.isFinite(confirmedAtMs) &&
  Number.isFinite(createdAtMs) &&
  createdAtMs < confirmedAtMs;

/** What a marker says that this Hub never gave out: another Hub's ID is another
 * server, whoever wrote it, since that Hub's account may look like a person's.
 * This Hub's own ID is one only if our account or an app wrote it. */
function foreignFinding(
  { accountId, hubId }: JiraClaimIntent,
  marker: JiraMarkerComment,
): Finding {
  const { author } = marker;
  const restsOn = { in: "comments", id: marker.id } as const;
  if (marker.hubId !== hubId)
    return {
      kind: "project-stops",
      reason:
        "A claim marker names another Hub: another server serves this project.",
      restsOn,
    };
  if (author?.accountId === accountId || author?.accountType === "app")
    return {
      kind: "project-stops",
      reason:
        "A claim marker names a lease that this Hub never gave out: another server serves this project.",
      restsOn,
    };
  return {
    kind: "issue-ends",
    reason: `${nameOf(author)} wrote a claim marker with a lease that this Hub never gave out.`,
    restsOn,
  };
}

/** A marker whose lease this Hub knows is no news, whoever wrote it. */
function markerFindings(evidence: JiraClaimEvidence): Finding[] {
  const { intent, markers } = evidence;
  const known = new Set([...evidence.knownLeaseIds, intent.leaseId]);
  return markers.comments
    .filter(
      (marker) =>
        isMarker(marker) &&
        (marker.hubId !== intent.hubId || !known.has(marker.leaseId)) &&
        !isConfirmed(evidence, marker),
    )
    .toSorted((a, b) => compare(a.id, b.id))
    .map((marker) => foreignFinding(intent, marker));
}

/** The write that a claim makes on each field. */
const claimWrites = (
  intent: JiraClaimIntent,
): Record<JiraClaimField, JiraSentWrite> => ({
  assignee: {
    field: "assignee",
    from: intent.assigneeId,
    to: intent.accountId,
  },
  status: {
    field: "status",
    from: intent.statusId,
    to: intent.targetStatusId,
  },
});

const sentFor = ({ sent }: JiraClaimEvidence, field: JiraClaimField) =>
  sent.filter((write) => write.field === field);

const isClaimWrite = (intent: JiraClaimIntent, write: JiraSentWrite) => {
  const claim = claimWrites(intent)[write.field];
  return write.from === claim.from && write.to === claim.to;
};

/** What the claim itself rules out, whatever the history shows. */
function ownFindings(evidence: JiraClaimEvidence): Finding[] {
  const { intent, sent } = evidence;
  const ends = (reason: string): Finding => ({
    kind: "issue-ends",
    reason,
    restsOn: null,
  });
  return [
    ...(intent.assigneeId === null
      ? []
      : [ends("The issue already had an assignee before Jig took it.")]),
    ...(sent.every((write) => isClaimWrite(intent, write)) &&
    FIELDS.every((field) => sentFor(evidence, field).length < 2)
      ? []
      : [
          ends("Jig sent more than this claim's two changes, as an undo does."),
        ]),
  ];
}

const showsOurs = ({ intent, issue }: JiraClaimEvidence) => ({
  assignee: issue?.assigneeId === intent.accountId,
  status: issue?.statusId === intent.targetStatusId,
});

/** The first thing that is still missing for the proof, if any is. */
function missing(
  evidence: JiraClaimEvidence,
  changes: readonly Change[],
): string | null {
  const { history, markers } = evidence;
  if (!isReadable(evidence))
    return "A part of what Jira sent about the issue cannot be understood.";
  if (history.complete !== true)
    return "The issue's history was not read to its end.";
  if (markers.complete !== true)
    return "The issue's comments were not read to the end.";
  const field = FIELDS.find(
    (name) => !changes.some((change) => change.field === name),
  );
  if (field)
    return `The history does not show Jig's change of the ${field} yet.`;
  if (!markers.comments.some((comment) => isOwnMarker(evidence, comment)))
    return "The issue does not show Jig's claim marker yet.";
  const shows = showsOurs(evidence);
  const other = FIELDS.find((name) => !shows[name]);
  return other
    ? `The issue shows another ${other} than Jig's, and the history does not say why yet.`
    : null;
}

/** Whether nothing hints at another server on our account and nothing that could
 * is unread. Otherwise the history does not say whose change an entry is. */
const isAlone = (
  evidence: JiraClaimEvidence,
  changes: readonly Change[],
  foreign: readonly Finding[],
) =>
  isReadable(evidence) &&
  evidence.history.complete === true &&
  evidence.markers.complete === true &&
  foreign.length === 0 &&
  !changes.some(({ by }) => by === "unexplained");

/** Whether `field`, if we are alone, may be put back: its only change since the
 * intent is this claim's own write, no other write to it was sent, and the
 * issue still shows our value. */
function mayTakeBack(
  evidence: JiraClaimEvidence,
  changes: readonly Change[],
  field: JiraClaimField,
): boolean {
  const { intent } = evidence;
  const writes = sentFor(evidence, field);
  const touched = changes.filter((change) => change.field === field);
  return (
    writes.length === 1 &&
    writes.every((write) => isClaimWrite(intent, write)) &&
    touched.length === 1 &&
    touched.every(({ by }) => by === "write") &&
    showsOurs(evidence)[field]
  );
}

function decide(
  evidence: JiraClaimEvidence,
  changes: readonly Change[],
  foreign: readonly Finding[],
): Finding {
  const findings = [
    ...changes.map(changeFinding).filter((finding) => finding !== null),
    ...foreign,
    ...ownFindings(evidence),
  ];
  const strongest =
    findings.find(({ kind }) => kind === "project-stops") ?? findings[0];
  if (strongest) return strongest;
  const reason = missing(evidence, changes);
  if (reason) return { kind: "not-shown", reason, restsOn: null };
  const last = changes.find(({ field }) => field === "status");
  return {
    kind: "claimed",
    reason:
      "The history shows this claim's two changes and no other, and its marker is there.",
    restsOn: last ? { in: "history", id: last.entry.id } : null,
  };
}

/** What Jira shows of a claim since its intent. Only entries that the saved
 * read did not have count, by ID and never by time. A stop needs only what is
 * visible; `claimed` and `mayTakeBack` need all of it, read to its end. What is
 * malformed is never taken for ours. */
export function jiraClaimVerdict(
  evidence: JiraClaimEvidence,
): JiraClaimVerdict {
  if (!isUsable(evidence))
    return {
      kind: "not-shown",
      reason: "What Jig saved or read about its own claim is incomplete.",
      restsOn: null,
      mayTakeBack: { assignee: false, status: false },
    };
  const changes = changesOf(evidence);
  const foreign = markerFindings(evidence);
  const alone = isAlone(evidence, changes, foreign);
  return {
    ...decide(evidence, changes, foreign),
    mayTakeBack: {
      assignee: alone && mayTakeBack(evidence, changes, "assignee"),
      status: alone && mayTakeBack(evidence, changes, "status"),
    },
  };
}
