// Scope: when the history of a Jira issue proves a claim, what ends only that
// issue, what stops the project, and which field may be put back.
import { expect, test } from "bun:test";
import {
  type JiraAuthor,
  type JiraClaimEvidence,
  type JiraHistoryEntry,
  type JiraMarkerComment,
  jiraClaimVerdict,
} from "./jira-claim-history.ts";

const US = "acc-hub";
const [TODO, PROGRESS, REVIEW] = ["10", "20", "30"];
const hub: JiraAuthor = { accountId: US, accountType: "atlassian" };
const person: JiraAuthor = { accountId: "acc-p", accountType: "atlassian" };
const app: JiraAuthor = { accountId: "acc-a", accountType: "app" };
const nobody: JiraAuthor = { accountId: null, accountType: null };
const unknownKind: JiraAuthor = { accountId: "acc-x", accountType: null };

type Item = JiraHistoryEntry["items"][number];
const assignee = (from: string | null, to: string | null): Item => ({
  fieldId: "assignee",
  from,
  to,
});
const status = (from: string, to: string): Item => ({
  fieldId: "status",
  from,
  to,
});
const entry = (
  id: string,
  author: JiraAuthor,
  ...items: Item[]
): JiraHistoryEntry => ({ id, createdAtMs: Number(id), author, items });
const marker = (
  id: string,
  author: JiraAuthor,
  leaseId: string,
  hubId = "hub-1",
): JiraMarkerComment => ({ id, author, leaseId, hubId });

const took = entry("101", hub, assignee(null, US));
const moved = entry("102", hub, status(TODO, PROGRESS));
const ours = marker("901", hub, "lease-2");
const sentAssignee = { field: "assignee", from: null, to: US } as const;
const sentStatus = { field: "status", from: TODO, to: PROGRESS } as const;
const sentBoth = [sentAssignee, sentStatus];

const evidence: JiraClaimEvidence = {
  intent: {
    accountId: US,
    assigneeId: null,
    statusId: TODO,
    targetStatusId: PROGRESS,
    seenEntryIds: ["1", "2"],
    hubId: "hub-1",
    leaseId: "lease-2",
  },
  sent: sentBoth,
  history: { entries: [took, moved], complete: true },
  issue: { assigneeId: US, statusId: PROGRESS },
  markers: { comments: [ours], complete: true },
  knownLeaseIds: ["lease-1", "lease-2"],
};
const withEntries = (
  entries: readonly JiraHistoryEntry[],
  rest: Partial<JiraClaimEvidence> = {},
) =>
  jiraClaimVerdict({
    ...evidence,
    history: { entries, complete: true },
    ...rest,
  });
const withMarkers = (...comments: JiraMarkerComment[]) =>
  jiraClaimVerdict({ ...evidence, markers: { comments, complete: true } });

const BOTH = { assignee: true, status: true };
const NONE = { assignee: false, status: false };
const ONLY_ASSIGNEE = { assignee: true, status: false };
const ONLY_STATUS = { assignee: false, status: true };
const inHistory = (id: string) => ({ in: "history", id }) as const;
const inComments = (id: string) => ({ in: "comments", id }) as const;

test("proof: our two changes, our marker and the issue as we left it are a claim", () => {
  expect(jiraClaimVerdict(evidence)).toEqual({
    kind: "claimed",
    reason:
      "The history shows this claim's two changes and no other, and its marker is there.",
    restsOn: inHistory("102"),
    mayTakeBack: BOTH,
  });
});

test("intent: an entry that the saved read showed does not count, whatever its time", () => {
  const late = {
    ...entry("2", person, status(REVIEW, TODO)),
    createdAtMs: 9e9,
  };
  expect(withEntries([late, took, moved]).kind).toBe("claimed");
  const early = {
    ...entry("99", person, status(REVIEW, TODO)),
    createdAtMs: 0,
  };
  expect(withEntries([early, took, moved]).kind).toBe("issue-ends");
  const seen = { ...evidence.intent, seenEntryIds: ["101", "102"] };
  expect(jiraClaimVerdict({ ...evidence, intent: seen })).toMatchObject({
    kind: "not-shown",
    mayTakeBack: NONE,
  });
});

test("sent and lost answers: a change the history lacks is not shown yet, never ours and never not done", () => {
  const nothing = withEntries([], {
    issue: { assigneeId: null, statusId: TODO },
    markers: { comments: [], complete: true },
  });
  expect(nothing).toMatchObject({ kind: "not-shown", restsOn: null });
  expect(nothing.mayTakeBack).toEqual(NONE);
  // The issue already shows both, but only the history says whose they are.
  expect(withEntries([])).toMatchObject({
    kind: "not-shown",
    mayTakeBack: NONE,
  });
  expect(withEntries([took])).toMatchObject({
    kind: "not-shown",
    mayTakeBack: ONLY_ASSIGNEE,
  });
  expect(withEntries([moved])).toMatchObject({
    kind: "not-shown",
    mayTakeBack: ONLY_STATUS,
  });
  expect(withMarkers().kind).toBe("not-shown");
});

test("late history: a read that did not reach its end proves nothing and takes nothing back", () => {
  const cut = { ...evidence.history, complete: false };
  expect(jiraClaimVerdict({ ...evidence, history: cut })).toMatchObject({
    kind: "not-shown",
    mayTakeBack: NONE,
  });
  const markers = { ...evidence.markers, complete: false };
  expect(jiraClaimVerdict({ ...evidence, markers }).kind).toBe("not-shown");
});

test("late history: an issue that shows another value than ours is not claimed", () => {
  const away = { assigneeId: "acc-p", statusId: PROGRESS };
  expect(jiraClaimVerdict({ ...evidence, issue: away })).toMatchObject({
    kind: "not-shown",
    mayTakeBack: ONLY_STATUS,
  });
  const back = { assigneeId: US, statusId: REVIEW };
  expect(jiraClaimVerdict({ ...evidence, issue: back })).toMatchObject({
    kind: "not-shown",
    mayTakeBack: ONLY_ASSIGNEE,
  });
});

test.each([
  ["a person", person, "A person changed"],
  ["an app or automation", app, "An app or an automation rule changed"],
  ["a missing or deleted author", nobody, "An account that Jira does not name"],
  ["an unknown account type", unknownKind, "An account of an unknown kind"],
])("somebody else: a change by %s ends this issue only", (_, author, words) => {
  const moves = withEntries([
    took,
    moved,
    entry("103", author, status(PROGRESS, REVIEW)),
  ]);
  expect(moves).toMatchObject({
    kind: "issue-ends",
    restsOn: inHistory("103"),
    mayTakeBack: ONLY_ASSIGNEE,
  });
  expect(moves.reason).toContain(words);
  expect(
    withEntries([took, moved, entry("103", author, assignee(US, "acc-p"))]),
  ).toMatchObject({ kind: "issue-ends", mayTakeBack: ONLY_STATUS });
});

test("somebody else: an unfinished read already ends the issue", () => {
  const entries = [entry("103", person, assignee(US, null))];
  const history = { entries, complete: false };
  expect(jiraClaimVerdict({ ...evidence, history })).toMatchObject({
    kind: "issue-ends",
    mayTakeBack: NONE,
  });
});

test("somebody else: a change of another field does not matter", () => {
  const label = { fieldId: "labels", from: null, to: "x" };
  expect(withEntries([took, moved, entry("103", person, label)])).toMatchObject(
    { kind: "claimed", mayTakeBack: BOTH },
  );
});

test("somebody else: our write that landed on their value ends this issue, not the project", () => {
  // Their own entry may show later than ours.
  const over = entry("104", hub, status(REVIEW, PROGRESS));
  expect(withEntries([took, over])).toMatchObject({
    kind: "issue-ends",
    restsOn: inHistory("104"),
    mayTakeBack: ONLY_ASSIGNEE,
  });
  const theirs = entry("103", person, status(TODO, REVIEW));
  expect(withEntries([took, theirs, over])).toMatchObject({
    kind: "issue-ends",
    mayTakeBack: ONLY_ASSIGNEE,
  });
  const reassigned = entry("104", hub, assignee("acc-p", US));
  expect(withEntries([reassigned, moved])).toMatchObject({
    kind: "issue-ends",
    mayTakeBack: ONLY_STATUS,
  });
});

test("our own account: a change that no sent write explains stops the project", () => {
  const unexplained = entry("103", hub, status(PROGRESS, REVIEW));
  expect(withEntries([took, moved, unexplained])).toMatchObject({
    kind: "project-stops",
    restsOn: inHistory("103"),
    mayTakeBack: ONLY_ASSIGNEE,
  });
  // One write explains one change, not a second one like it.
  expect(
    withEntries([took, moved, entry("103", hub, status(TODO, PROGRESS))]),
  ).toMatchObject({ kind: "project-stops", mayTakeBack: ONLY_ASSIGNEE });
  expect(withEntries([took, moved], { sent: [] }).kind).toBe("project-stops");
  // Beside our assignment there is no workflow that could have done it.
  const beside = entry("101", hub, assignee(null, US), status(TODO, REVIEW));
  expect(withEntries([beside]).kind).toBe("project-stops");
});

test("our own account: another item inside our transition is the workflow's, and ends this issue only", () => {
  const post = entry("102", hub, status(TODO, PROGRESS), assignee(US, "acc-p"));
  expect(withEntries([took, post])).toMatchObject({
    kind: "issue-ends",
    restsOn: inHistory("102"),
    mayTakeBack: { assignee: false },
  });
  // Also when it is just what our own assignment would have done.
  const same = entry("102", hub, status(TODO, PROGRESS), assignee(null, US));
  expect(withEntries([same])).toMatchObject({
    kind: "issue-ends",
    mayTakeBack: { assignee: false },
  });
  // It does not use up the write that explains our own assignment.
  const after = entry("103", hub, assignee(null, US));
  expect(withEntries([same, after]).kind).toBe("issue-ends");
});

test("marker: an earlier lease of this Hub is an old try", () => {
  expect(withMarkers(marker("900", hub, "lease-1"), ours).kind).toBe("claimed");
  expect(withMarkers(marker("900", hub, "lease-1")).kind).toBe("not-shown");
});

test("marker: a copy of ours by anybody else is not ours", () => {
  expect(withMarkers(marker("901", person, "lease-2")).kind).toBe("not-shown");
  expect(withMarkers(marker("901", app, "lease-2")).kind).toBe("not-shown");
  // Beside ours it says nothing new: its lease is one that this Hub gave out.
  expect(withMarkers(marker("900", person, "lease-2"), ours)).toMatchObject({
    kind: "claimed",
    mayTakeBack: BOTH,
  });
});

test("marker: an unknown lease by our account or an app stops the project, by anybody else this issue", () => {
  const foreign = (author: JiraAuthor, hubId = "hub-1") =>
    withMarkers(ours, marker("902", author, "lease-9", hubId));
  for (const author of [hub, app])
    expect(foreign(author)).toMatchObject({
      kind: "project-stops",
      restsOn: inComments("902"),
    });
  for (const author of [person, nobody, unknownKind])
    expect(foreign(author)).toMatchObject({
      kind: "issue-ends",
      restsOn: inComments("902"),
    });
  // Another Hub's lease is unknown here also when its ID is one of ours.
  expect(withMarkers(ours, marker("902", hub, "lease-1", "hub-2")).kind).toBe(
    "project-stops",
  );
});

test("several at once: the strongest stop wins, in every order", () => {
  const theirs = entry("100", person, status(REVIEW, TODO));
  const unexplained = entry("103", hub, assignee(US, null));
  const entries = [theirs, took, moved, unexplained];
  for (const order of [entries, entries.toReversed()])
    expect(withEntries(order)).toMatchObject({
      kind: "project-stops",
      restsOn: inHistory("103"),
    });
  const [first, second] = [
    marker("902", app, "lease-8"),
    marker("903", app, "lease-9"),
  ];
  for (const order of [
    [first, second],
    [second, first],
  ])
    expect(withMarkers(...order).restsOn).toEqual(inComments("902"));
  const comments = [ours, first];
  expect(
    withEntries([theirs], { markers: { comments, complete: false } }),
  ).toMatchObject({ kind: "project-stops", restsOn: inComments("902") });
});

test("undo: a claim that took something back is over, and nothing is taken back twice", () => {
  const sent = [
    ...sentBoth,
    { field: "assignee", from: US, to: null } as const,
  ];
  // Sent, but not in the history yet: the issue looks claimed.
  expect(withEntries([took, moved], { sent })).toMatchObject({
    kind: "issue-ends",
    restsOn: null,
    mayTakeBack: ONLY_STATUS,
  });
  const twice = [...sentBoth, sentAssignee];
  expect(withEntries([took, moved], { sent: twice })).toMatchObject({
    kind: "issue-ends",
    mayTakeBack: ONLY_STATUS,
  });
  const undone = entry("103", hub, assignee(US, null));
  expect(
    withEntries([took, moved, undone], {
      sent,
      issue: { assigneeId: null, statusId: PROGRESS },
    }),
  ).toMatchObject({ kind: "issue-ends", mayTakeBack: ONLY_STATUS });
});

test("an issue that had an assignee is no claim, but our change of it may be taken back", () => {
  const intent = { ...evidence.intent, assigneeId: "acc-p" };
  const sent = [{ ...sentAssignee, from: "acc-p" }, sentStatus];
  const replaced = entry("101", hub, assignee("acc-p", US));
  expect(withEntries([replaced, moved], { intent, sent })).toMatchObject({
    kind: "issue-ends",
    mayTakeBack: BOTH,
  });
  // A write from another value than the saved one was not this claim's.
  expect(withEntries([took, moved], { intent })).toMatchObject({
    kind: "issue-ends",
    mayTakeBack: ONLY_STATUS,
  });
});

test("a sent change that is not the claim's ends this issue", () => {
  const sent = [sentAssignee, { ...sentStatus, to: REVIEW }];
  const elsewhere = entry("102", hub, status(TODO, REVIEW));
  expect(
    withEntries([took, elsewhere], {
      sent,
      issue: { assigneeId: US, statusId: REVIEW },
    }),
  ).toMatchObject({ kind: "issue-ends", mayTakeBack: ONLY_ASSIGNEE });
});

/** A repeatable source of numbers below 1 (mulberry32). */
function randomFrom(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** One random history: our entries and others', any part of them visible. */
function randomCase(seed: number) {
  const random = randomFrom(seed);
  const pick = <T>(from: readonly [T, ...T[]]) =>
    from[Math.floor(random() * from.length)] ?? from[0];
  const shuffle = <T>(list: readonly T[]) =>
    list
      .map((value) => ({ value, at: random() }))
      .toSorted((a, b) => a.at - b.at)
      .map(({ value }) => value);
  const anyItem = () =>
    random() < 0.5
      ? assignee(pick([null, US, "acc-p"]), pick([null, US, "acc-p"]))
      : status(pick([TODO, PROGRESS, REVIEW]), pick([TODO, PROGRESS, REVIEW]));
  const extra = Array.from({ length: Math.floor(random() * 3) }, (_, n) =>
    entry(
      String(pick([90, 110]) + n),
      pick([person, app, nobody, unknownKind, hub]),
      ...(random() < 0.3 ? [anyItem(), anyItem()] : [anyItem()]),
    ),
  );
  const late = random() < 0.4 ? random() : 1;
  const entries = shuffle([took, moved, ...extra]).filter(
    () => random() < late,
  );
  const undo = { field: "assignee", from: US, to: null } as const;
  const foreign = marker("902", pick([hub, app, person]), "lease-9");
  const read: JiraClaimEvidence = {
    ...evidence,
    sent: random() < 0.2 ? [...sentBoth, undo] : sentBoth,
    history: { entries, complete: random() < 0.85 },
    issue: {
      assigneeId: random() < 0.85 ? US : pick([null, "acc-p"]),
      statusId: random() < 0.85 ? PROGRESS : pick([TODO, REVIEW]),
    },
    markers: {
      comments: [
        ...(random() < 0.9 ? [ours] : []),
        ...(random() < 0.1 ? [foreign] : []),
      ],
      complete: true,
    },
  };
  const again: JiraClaimEvidence = {
    ...read,
    sent: shuffle(read.sent),
    // A page that moved while it was read shows an entry twice.
    history: {
      ...read.history,
      entries: shuffle([...entries, ...entries.slice(0, 1)]).map((one) => ({
        ...one,
        items: shuffle(one.items),
      })),
    },
    markers: { ...read.markers, comments: shuffle(read.markers.comments) },
    knownLeaseIds: shuffle(read.knownLeaseIds),
  };
  return { read, again };
}

const CASES = Array.from({ length: 20_000 }, (_, seed) => randomCase(seed));
const touched = (one: JiraHistoryEntry, fieldId: string) =>
  one.items.some((item) => item.fieldId === fieldId);

test("random histories: where another account touched a field, nothing is claimed and that field is not taken back", () => {
  const met = {
    claimed: 0,
    "not-shown": 0,
    "issue-ends": 0,
    "project-stops": 0,
  };
  let kept = 0;
  for (const { read } of CASES) {
    const verdict = jiraClaimVerdict(read);
    met[verdict.kind] += 1;
    const others = read.history.entries.filter(
      ({ author }) => author.accountId !== US,
    );
    for (const field of ["assignee", "status"] as const) {
      if (!others.some((one) => touched(one, field))) continue;
      kept += 1;
      const stopped = ["issue-ends", "project-stops"].includes(verdict.kind);
      expect({ read, stopped }).toEqual({ read, stopped: true });
      expect({ read, back: verdict.mayTakeBack[field] }).toEqual({
        read,
        back: false,
      });
    }
    if (read.history.complete) continue;
    expect(verdict.kind).not.toBe("claimed");
    expect(verdict.mayTakeBack).toEqual(NONE);
  }
  // Every verdict was met often, so the loop above proves something.
  expect(Math.min(kept, ...Object.values(met))).toBeGreaterThan(500);
});

test("random histories: the order of what was read, and an entry read twice, decide nothing", () => {
  for (const { read, again } of CASES)
    expect(jiraClaimVerdict(again)).toEqual(jiraClaimVerdict(read));
});
