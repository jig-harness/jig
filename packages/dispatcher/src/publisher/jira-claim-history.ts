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

/** One write that left for Jira, also one whose answer was lost. */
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
  readonly author: JiraAuthor;
  readonly items: readonly {
    readonly fieldId: string;
    readonly from: string | null;
    readonly to: string | null;
  }[];
}

/** A comment that holds a Jig claim marker. */
export interface JiraMarkerComment {
  readonly id: string;
  readonly author: JiraAuthor;
  readonly hubId: string;
  readonly leaseId: string;
}

export interface JiraClaimEvidence {
  readonly intent: JiraClaimIntent;
  /** Every write of this claim, an undo too. */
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
  /** The leases this Hub gave out for this issue, earlier ones too. */
  readonly knownLeaseIds: readonly string[];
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

const itemsOf = (entry: JiraHistoryEntry): Item[] =>
  FIELDS.flatMap((field) =>
    entry.items
      .filter((item) => item.fieldId === field)
      .map(({ from, to }) => ({ field, from, to })),
  );

const compare = (a: string, b: string) => Number(a > b) - Number(a < b);

/** The entries the saved read did not show, each once, in one fixed order, so
 * that the order of the input decides nothing. */
function newEntries({ intent, history }: JiraClaimEvidence) {
  const seen = new Set(intent.seenEntryIds);
  const byContent = new Map(
    history.entries
      .filter(({ id }) => !seen.has(id))
      .map((entry) => {
        const items = itemsOf(entry).toSorted((a, b) =>
          compare(JSON.stringify(a), JSON.stringify(b)),
        );
        const { id, author } = entry;
        const key = [id, author.accountId, author.accountType, items];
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
    ({ entry }) => entry.author.accountId === intent.accountId,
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

const nameOf = ({ accountId, accountType }: JiraAuthor) => {
  if (accountId === null) return "An account that Jira does not name";
  if (accountType === "app") return "An app or an automation rule";
  if (accountType === "atlassian") return "A person";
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
  author.accountId === intent.accountId &&
  hubId === intent.hubId &&
  leaseId === intent.leaseId;

function markerFindings({
  intent,
  markers,
  knownLeaseIds,
}: JiraClaimEvidence): Finding[] {
  const known = new Set([...knownLeaseIds, intent.leaseId]);
  return markers.comments
    .filter(
      ({ hubId, leaseId }) => hubId !== intent.hubId || !known.has(leaseId),
    )
    .toSorted((a, b) => compare(a.id, b.id))
    .map(({ id, author }) => {
      const server =
        author.accountId === intent.accountId || author.accountType === "app";
      return {
        kind: server ? "project-stops" : "issue-ends",
        reason: server
          ? "A claim marker names a lease that this Hub never gave out: another server serves this project."
          : `${nameOf(author)} wrote a claim marker with a lease that this Hub never gave out.`,
        restsOn: { in: "comments", id },
      };
    });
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
  assignee: issue.assigneeId === intent.accountId,
  status: issue.statusId === intent.targetStatusId,
});

/** The first thing that is still missing for the proof, if any is. */
function missing(
  evidence: JiraClaimEvidence,
  changes: readonly Change[],
): string | null {
  const { history, markers } = evidence;
  if (!history.complete) return "The issue's history was not read to its end.";
  if (!markers.complete)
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

/** Whether `field` may be put back: the history is whole, its only change since
 * the intent is this claim's own write, no other write to it was sent, and the
 * issue still shows our value. */
function mayTakeBack(
  evidence: JiraClaimEvidence,
  changes: readonly Change[],
  field: JiraClaimField,
): boolean {
  const { intent, history } = evidence;
  const writes = sentFor(evidence, field);
  const touched = changes.filter((change) => change.field === field);
  return (
    history.complete &&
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
): Finding {
  const findings = [
    ...changes.map(changeFinding).filter((finding) => finding !== null),
    ...markerFindings(evidence),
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
 * visible; `claimed` and `mayTakeBack` need a history read to its end. */
export function jiraClaimVerdict(
  evidence: JiraClaimEvidence,
): JiraClaimVerdict {
  const changes = changesOf(evidence);
  return {
    ...decide(evidence, changes),
    mayTakeBack: {
      assignee: mayTakeBack(evidence, changes, "assignee"),
      status: mayTakeBack(evidence, changes, "status"),
    },
  };
}
