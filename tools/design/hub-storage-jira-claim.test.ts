// Scope: the writes a pickup makes on its own Jira issue. What the Hub admits
// for the claim and for the publication, how often, and whether it knows them
// again when it reads the issue. GitHub and Linear keep the answers they had.
import { expect, test } from "bun:test";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { accepted, branch, trusted } from "./hub-storage-fixture.ts";
import {
  chainLink,
  type Fixture,
  journal,
  offerToRunner,
  open,
  recoveryFixture,
  runner,
  target as launchTarget,
} from "./hub-storage-recovery-fixture.ts";

const SITE = "jira.0a1b2c3d-1111-4222-8333-444455556666";
const PROJECT = "10000";
const ITEM = "10042";
const OURS = "557058:our-own-account";
const DIGEST = `sha256:${"1".repeat(64)}`;
const FORBIDDEN = { ok: false, code: "effect-forbidden" } as const;
const STALE = { ok: false, code: "stale-evidence" } as const;

type Effect = Parameters<typeof effectDigest>[0];
type Write = { readonly action: string } & Readonly<Record<string, unknown>>;

const ASSIGN: Write = { action: "assign", assignee: OURS };
const MOVE: Write = { action: "state-transition", targetState: "In Progress" };
const MARKER: Write = { action: "comment" };
const REVIEW: Write = {
  action: "park-issue",
  targetState: "In Review",
  removeLabels: [],
};
const LINK: Write = { action: "operator-comment" };

/** What the issue says after both writes of the claim. */
const CLAIMED = {
  state: "In Progress",
  workflowState: "in-progress",
  assignee: "Our account",
  assigneeId: OURS,
};

const hexOf = (kind: "a" | "b", n: number) =>
  `${kind}${String(n).padStart(31, "0")}`;

/** Another attempt of the work, which ended. */
function endedAttempt(f: Fixture, workId: string, attempt: number) {
  const [row] = f.db
    .query<Record<string, string | number | null>, [string]>(
      "SELECT * FROM attempt WHERE work_id=? AND attempt_no=1",
    )
    .all(workId);
  const other = {
    ...row,
    attempt_no: attempt,
    lease_id: `lease-${attempt}`,
    terminal: "failed",
  };
  const names = Object.keys(other);
  f.db.run(
    `INSERT INTO attempt(${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
    Object.values(other),
  );
}

/** A Hub whose host claimed one issue of `site`, read once at revision 100. */
async function world(
  f: Fixture,
  site = SITE,
  workId = `issue:${site}:${PROJECT}:${ITEM}`,
) {
  const hub: RecoveredHubStorage = await open(f, { now: () => 220 });
  await offerToRunner(hub, runner, 10_000_000);
  const partition = trackerPartition(site);
  expect(await hub.addPartition(partition)).toMatchObject({ ok: true });
  const lease = {
    ...runner,
    workId,
    attempt: 1,
    leaseId: "lease-issue",
    authorityGeneration: 1,
    expectedEvidenceRevision: 1,
  };

  async function read(
    sourceRevision: number,
    facts: object = {},
    {
      project = PROJECT,
      item = ITEM,
      seenAt = 220,
      doneAt = seenAt as number | null,
    } = {},
  ) {
    expect(
      await hub.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: {
          sourceInstanceId: site,
          namespace: project,
          itemId: item,
          sourceRevision,
          observedAtMs: seenAt,
          title: "An issue",
          state: "To Do",
          workflowState: "queued",
          closedAtMs: null,
          assignee: null,
          assigneeId: null,
          issueLabels: ["pickup"],
          blockedBy: [],
          ...facts,
        },
      }),
    ).toEqual(accepted);
    const position = hub.nextSourceInvalidation(partition);
    if (!position) throw new TypeError("expected the recorded read");
    // Kept, and not told to the work yet.
    if (doneAt === null) return position;
    expect(await hub.applySourceInvalidation(position)).toEqual(accepted);
    expect(await hub.confirmSourceInvalidation(position, doneAt)).toEqual(
      accepted,
    );
    return position;
  }

  const position = await read(100);
  expect(
    await hub.recordWorkOffer({
      ...runner,
      workId,
      offerId: "offer-issue",
      target: JSON.stringify([partition, JSON.stringify([PROJECT, ITEM])]),
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: 5_000_000,
      targets: [
        { ...branch, ref: "refs/heads/issue" },
        {
          kind: "tracker-assignment",
          sourceInstanceId: site,
          workspaceId: PROJECT,
          itemId: ITEM,
        },
      ],
      inputs: [position],
    }),
  ).toMatchObject({ ok: true });
  expect(
    await hub.claimWork({
      ...lease,
      evaluationGeneration: 1,
      id: "claim-issue",
      idempotencyKey: "claim-issue",
      offerId: "offer-issue",
      expiresAtMs: 5_000_000,
    }),
  ).toMatchObject({ ok: true, value: { attempt: 1 } });

  let count = 0;
  let pulls = 0;
  /** Offer the issue again on this read of it. */
  const offer = (at: typeof position, offerId: string) =>
    hub.recordWorkOffer({
      ...runner,
      workId,
      offerId,
      target: JSON.stringify([partition, JSON.stringify([PROJECT, ITEM])]),
      evidenceRevision: 1,
      evaluation: 2,
      remaining: 1,
      expiresAtMs: 5_000_000,
      targets: [{ ...branch, ref: `refs/heads/${offerId}` }],
      inputs: [at],
    });
  /** Give back what nobody handed over, so that the next question is new. */
  function giveBack() {
    f.db.run("UPDATE exclusive_target SET reservation=NULL");
    f.db.run("UPDATE effect SET status='abandoned' WHERE status='reserved'");
  }
  let tip = { seq: 0, entryDigest: journalGenesis(journal) };
  async function reserve(effectKind: string, target: object, work = workId) {
    count += 1;
    const effect = {
      effectKind,
      workId: work,
      attempt: 1,
      target: { ...target, bindingAuthorityGeneration: 1 },
    } as Effect;
    const answer = await hub.reserveEffect({
      ...lease,
      ...effect,
      id: `reserve-${count}`,
      idempotencyKey: `reserve-${count}`,
      reservationId: hexOf("a", count),
      effectDigest: effectDigest(effect),
      evidenceDeadlineAtMs: 4_000_000,
    });
    return answer.ok
      ? { ok: true as const, count }
      : { ok: false as const, code: answer.code };
  }
  const onIssue = (write: Write, { site: s = site, item = ITEM } = {}) => ({
    sourceInstanceId: s,
    itemId: item,
    bodyDigest: DIGEST,
    ...write,
  });
  const ask = (write: Write, at?: { site?: string; item?: string }) =>
    reserve("tracker.write", onIssue(write, at));

  /** Hand the write over and settle it with the proof of the host. */
  async function make(write: Write, trackerRevision: number) {
    const asked = await ask(write);
    if (!asked.ok) throw new TypeError(`${write.action}: ${asked.code}`);
    const reservationId = hexOf("a", asked.count);
    const invocationId = hexOf("b", asked.count);
    const pending = chainLink(
      tip.seq + 1,
      tip.entryDigest,
      "consume-pending",
      reservationId,
      invocationId,
    );
    const consumed = {
      ...lease,
      id: `consume-${asked.count}`,
      reservationId,
      invocationId,
      journalTipSeq: pending.seq,
      journalTipDigest: pending.entryDigest,
      anchorExtension: [pending],
    };
    expect(await hub.consumeEffect(consumed)).toMatchObject({ ok: true });
    tip = pending;
    expect(
      await hub.settleEffect(
        { ...consumed, idempotencyKey: `settle-${asked.count}` },
        {
          resolution: "confirmed-applied",
          appliedProof: {
            kind: "tracker-write-applied",
            trackerRevision,
            observedAtMs: 220,
          },
        },
      ),
    ).toMatchObject({ ok: true });
  }

  return {
    hub,
    workId,
    read,
    reserve,
    ask,
    make,
    giveBack,
    onIssue,
    offer,
    /** Somebody changed the issue in this project, says a webhook. */
    async announce(project: string) {
      expect(
        await hub.recordWebhookDelivery({
          partition,
          target: JSON.stringify([project, ITEM]),
          authenticatedIdentity: "webhook",
          bodyDigest: DIGEST,
          receivedAtMs: 220,
        }),
      ).toEqual(accepted);
    },
    current: () =>
      hub.readUpToDate({
        partition,
        target: JSON.stringify([PROJECT, ITEM]),
      }),
    async claimIssue() {
      await make(ASSIGN, 110);
      await make(MOVE, 120);
      await make(MARKER, 130);
    },
    /** The pull request of this attempt, in the state its effect is in. */
    openPull(status: string, attempt = 1, evidence = {}) {
      if (attempt !== 1) endedAttempt(f, workId, attempt);
      pulls += 1;
      f.db.run(
        `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,
          target_body,digest,expires_ms,status,evidence,consumed_ms)
          VALUES ('work',?,?,?,?,'forge.write','{"action":"pr-open"}','digest',900,?,?,?)`,
        [
          `pull-${pulls}`,
          workId,
          attempt,
          status === "reserved" ? null : String(pulls).repeat(32),
          status,
          JSON.stringify(evidence),
          status === "reserved" ? null : 220,
        ],
      );
    },
    /** Whether the Hub would let the agent start now. */
    async start() {
      const { bindingAuthorityGeneration: _, ...launch } = launchTarget;
      const answer = await reserve("launch", launch);
      giveBack();
      return answer.ok ? "starts" : answer.code;
    },
    /** Whether the Hub would let the finished result out now. */
    async publish() {
      f.db.run(
        "UPDATE attempt SET proposal='{}' WHERE work_id=? AND attempt_no=1",
        [workId],
      );
      const answer = await reserve("git.push", {
        repo: "sample/widgets",
        branch: "issue",
        expectedHeadSha: null,
        expectedNewHeadSha: "5".repeat(40),
        patchDigest: DIGEST,
      });
      giveBack();
      return answer.ok ? "publishes" : answer.code;
    },
    async release() {
      expect(
        await hub.releaseLease({
          ...lease,
          id: "release",
          idempotencyKey: "release",
          reason: "host-shutdown",
        }),
      ).toMatchObject({ ok: true });
    },
    /** What the Hub says of the issue when it looks for work. */
    standing() {
      const [issue] = hub.pickupWork({
        partition,
        repositoryIds: [PROJECT],
        label: "pickup",
        workIdOf: () => workId,
      }).issues;
      return {
        dispatched: issue?.dispatched,
        ownClaimStands: issue?.ownClaimStands,
      };
    },
    writes: () =>
      f.db
        .query<{ target_body: string }, [string]>(
          `SELECT target_body FROM effect WHERE work_id=?
            AND effect_kind='tracker.write' ORDER BY reservation`,
        )
        .all(workId)
        .map(({ target_body }) => target_body),
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

test("a Jira claim makes its three writes once each, and the publication two more", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.claimIssue();
  for (const write of [
    ASSIGN,
    MOVE,
    MARKER,
    { ...ASSIGN, assignee: "557058:another" },
    { ...MOVE, targetState: "In Review" },
    { ...MARKER, bodyDigest: `sha256:${"2".repeat(64)}` },
  ])
    expect(await w.ask(write)).toEqual(FORBIDDEN);
  w.openPull("confirmed-applied");
  await w.make(REVIEW, 140);
  await w.make(LINK, 150);
  for (const write of [
    REVIEW,
    LINK,
    { ...REVIEW, targetState: "Done" },
    { ...LINK, bodyDigest: `sha256:${"2".repeat(64)}` },
  ])
    expect(await w.ask(write)).toEqual(FORBIDDEN);
  expect(w.writes()).toHaveLength(5);
});

test("a name of the publication waits for the opened pull request of its attempt", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  const waits = async () => {
    expect(await w.ask(REVIEW)).toEqual(FORBIDDEN);
    expect(await w.ask(LINK)).toEqual(FORBIDDEN);
  };
  await waits();
  for (const status of ["reserved", "possibly-sent", "definite-refusal"]) {
    w.openPull(status);
    await waits();
  }
  w.openPull("confirmed-applied", 2);
  await waits();
  // The owner settled a lost answer by hand: nothing was opened.
  w.openPull("operator-resolved", 1, {
    operatorDecision: { decision: "absent" },
  });
  await waits();
  w.openPull("confirmed-applied");
  expect(await w.ask(REVIEW)).toMatchObject({ ok: true });
});

test("a pull request that its owner settled as opened opens the publication's names", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  w.openPull("operator-resolved", 1, {
    operatorDecision: { decision: "applied" },
  });
  expect(await w.ask(ASSIGN)).toEqual(FORBIDDEN);
  expect(await w.ask(REVIEW)).toMatchObject({ ok: true });
  w.giveBack();
  expect(await w.ask(LINK)).toMatchObject({ ok: true });
});

test.each([`issue:${SITE}::${ITEM}`, `issue:${SITE}:${PROJECT}:${ITEM}:1`])(
  "the work %s names no Jira issue",
  async (workId) => {
    using f = recoveryFixture();
    using w = await world(f, SITE, workId);
    expect(await w.ask(ASSIGN)).toEqual(FORBIDDEN);
  },
);

test("a name of the claim is refused once the pull request is open", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  w.openPull("confirmed-applied");
  for (const write of [ASSIGN, MOVE, MARKER])
    expect(await w.ask(write)).toEqual(FORBIDDEN);
});

test("a Jira pickup writes nothing else, and only on its own issue", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  const refused: Write[] = [
    { action: "assign", assignee: null },
    { action: "assign", assignee: " " },
    { ...MOVE, removeLabels: ["pickup"] },
    { ...MOVE, targetState: " " },
    { action: "label-set", labels: ["done"] },
    { action: "create-followup", titleDigest: DIGEST },
  ];
  const elsewhere = [
    { site: "jira.0a1b2c3d-1111-4222-8333-444455557777" },
    { site: SITE.slice("jira.".length) },
    { site: "github.com" },
    { item: "10043" },
    { item: "PROJ-42" },
    { item: `${PROJECT}:${ITEM}` },
  ];
  const outcomes = [
    ...(await Array.fromAsync(refused, (write) => w.ask(write))),
    ...(await Array.fromAsync(
      elsewhere.flatMap((at) =>
        [ASSIGN, MOVE, MARKER].map((one) => [one, at] as const),
      ),
      ([write, at]) => w.ask(write, at),
    )),
  ];
  expect(outcomes).toEqual(outcomes.map(() => FORBIDDEN));
  // Another project's issue is other work, which this attempt never claimed.
  expect(
    await w.reserve(
      "tracker.write",
      w.onIssue(ASSIGN),
      `issue:${SITE}:20000:${ITEM}`,
    ),
  ).toEqual({ ok: false, code: "lease-lost" });
  w.openPull("confirmed-applied");
  for (const write of [
    { ...REVIEW, removeLabels: ["pickup"] },
    { ...REVIEW, targetState: " " },
  ])
    expect(await w.ask(write)).toEqual(FORBIDDEN);
  for (const at of elsewhere) {
    expect(await w.ask(REVIEW, at)).toEqual(FORBIDDEN);
    expect(await w.ask(LINK, at)).toEqual(FORBIDDEN);
  }
  expect(w.writes()).toEqual([]);
});

/** What each read of the issue, one after the other, lets the Hub do. */
async function answers(
  w: Awaited<ReturnType<typeof world>>,
  reads: readonly (readonly [number, object, ...unknown[]])[],
  probe: () => Promise<unknown>,
) {
  const seen: unknown[] = [];
  for (const [revision, facts] of reads) {
    await w.read(revision, facts);
    seen.push(await probe());
  }
  return seen;
}

test("a read after the claim may show our own writes, and nobody else's change", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.claimIssue();
  const ours = { assignee: "Our account", assigneeId: OURS };
  const refused = ["stale-evidence", "stale-evidence"];
  const reads = [
    // Read between the two writes.
    [110, ours, ["starts", "publishes"]],
    [130, CLAIMED, ["starts", "publishes"]],
    [140, { ...CLAIMED, assigneeId: "557058:dana" }, refused],
    [141, { ...CLAIMED, assignee: null, assigneeId: null }, refused],
    [142, { ...CLAIMED, state: "Blocked" }, refused],
    [143, ours, refused],
    // Both writes undone.
    [144, {}, refused],
    [
      145,
      { ...CLAIMED, state: "Done", workflowState: "done", closedAtMs: 145 },
      refused,
    ],
    // A person may edit the title once the agent is done, not before it starts.
    [146, { ...CLAIMED, title: "Another" }, ["stale-evidence", "publishes"]],
  ] as const;
  expect(
    await answers(w, reads, async () => [await w.start(), await w.publish()]),
  ).toEqual(reads.map(([, , expected]) => [...expected]));
});

test("a write whose entry is later than the issue's own time ends the claim without an agent", async () => {
  // The read shows both writes, and Jira gave it an earlier time than one entry.
  for (const [assigned, moved] of [
    [111, 105],
    [105, 111],
  ] as const) {
    using f = recoveryFixture();
    using w = await world(f);
    await w.make(ASSIGN, assigned);
    await w.make(MOVE, moved);
    await w.read(110, CLAIMED);
    expect(await w.start()).toBe(STALE.code);
  }
});

const REVIEWED = { ...CLAIMED, state: "In Review" };

test("a read after the publication's status must show that one", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.claimIssue();
  w.openPull("confirmed-applied");
  await w.make(REVIEW, 140);
  const reads = [
    // Before the second write, the first status stands.
    [135, CLAIMED, true],
    [136, REVIEWED, false],
    [140, REVIEWED, true],
    [145, CLAIMED, false],
    [146, { ...REVIEWED, state: "Blocked" }, false],
  ] as const;
  expect(
    await answers(w, reads, async () => {
      const { ok } = await w.ask(LINK);
      w.giveBack();
      return [ok, (await w.publish()) === "publishes"];
    }),
  ).toEqual(reads.map(([, , own]) => [own, own]));
});

const DANA = { ...CLAIMED, assignee: "Dana", assigneeId: "557058:dana" };

test.each([
  // Taken away and given back is no longer the claim's own.
  [
    "assigned to another",
    false,
    [CLAIMED, DANA, CLAIMED],
    [true, undefined, undefined],
  ],
  ["moved on", false, [{ ...CLAIMED, state: "Blocked" }], [undefined]],
  ["moved back", true, [REVIEWED, CLAIMED], [true, undefined]],
])(
  "an issue that came back is ours until it is %s",
  async (_, reviewed, reads, own) => {
    using f = recoveryFixture();
    using w = await world(f);
    await w.claimIssue();
    if (reviewed) {
      w.openPull("confirmed-applied");
      await w.make(REVIEW, 140);
    }
    await w.release();
    expect(
      await answers(
        w,
        reads.map((facts, at) => [150 + at, facts] as const),
        async () => w.standing(),
      ),
    ).toEqual(
      own.map((ownClaimStands) => ({ dispatched: true, ownClaimStands })),
    );
  },
);

// A read that Jira dates before a write is older than it, whatever it shows.
test.each([
  [SITE, undefined],
  ["0a1b2c3d", true],
])(
  "an issue of %s that came back is held to the time of the claim's writes",
  async (site, early) => {
    using f = recoveryFixture();
    using w = await world(f, site);
    await w.make(ASSIGN, 110);
    await w.make(MOVE, 120);
    await w.release();
    const reads = [
      [109, CLAIMED],
      [119, CLAIMED],
      [120, CLAIMED],
    ] as const;
    expect(await answers(w, reads, async () => w.standing())).toEqual(
      [early, early, true].map((ownClaimStands) => ({
        dispatched: true,
        ownClaimStands,
      })),
    );
  },
);

// The status keeps its time, so only the assignee's own time can refuse.
test("an issue that came back is held to the time of the assignment alone", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.make(MOVE, 105);
  await w.make(ASSIGN, 120);
  await w.release();
  const reads = [
    [119, CLAIMED],
    [120, CLAIMED],
  ] as const;
  expect(await answers(w, reads, async () => w.standing())).toEqual([
    { dispatched: true, ownClaimStands: undefined },
    { dispatched: true, ownClaimStands: true },
  ]);
});

const ELSEWHERE = { project: "20000" };

test.each([
  // Jira can date a person's change before our entry.
  [SITE, 108, DANA, undefined],
  [SITE, 110, DANA, undefined],
  [SITE, 119, { ...CLAIMED, state: "Blocked" }, undefined],
  // What the issue had at the admission, and the first of the two writes.
  [SITE, 108, {}, true],
  [SITE, 112, { ...CLAIMED, state: "To Do" }, true],
  ["0a1b2c3d", 108, DANA, true],
])(
  "an issue of %s that came back and at %d showed %j",
  async (site, at, facts, ownClaimStands) => {
    using f = recoveryFixture();
    using w = await world(f, site);
    await w.make(ASSIGN, 110);
    await w.make(MOVE, 120);
    await w.release();
    await w.read(at, facts);
    await w.read(130, CLAIMED);
    expect(w.standing()).toEqual({ dispatched: true, ownClaimStands });
  },
);

test.each([
  ["the first", 135, CLAIMED, true],
  ["the old one, before the first", 115, {}, true],
  [
    "the old one, after the first",
    135,
    { ...CLAIMED, state: "To Do" },
    undefined,
  ],
])(
  "an issue that came back after both statuses and showed %s",
  async (_, at, facts, ownClaimStands) => {
    using f = recoveryFixture();
    using w = await world(f);
    await w.make(MOVE, 120);
    await w.make(ASSIGN, 125);
    w.openPull("confirmed-applied");
    await w.make(REVIEW, 140);
    await w.release();
    await w.read(at, facts);
    await w.read(150, REVIEWED);
    expect(w.standing()).toEqual({ dispatched: true, ownClaimStands });
  },
);

test("an issue read in another project ends the old project's attempt", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.make(ASSIGN, 110);
  const all = async () => {
    const { ok } = await w.ask(MOVE);
    w.giveBack();
    return [ok, await w.start(), await w.publish(), w.current()];
  };
  const goesOn = [true, "starts", "publishes", true];
  const ours = { assignee: "Our account", assigneeId: OURS };
  await w.read(120, ours);
  expect(await all()).toEqual(goesOn);
  // An announcement there is still to be read, and says nothing by itself.
  await w.announce(ELSEWHERE.project);
  expect(await all()).toEqual(goesOn);
  // Other issues of the other project say nothing about this one.
  await w.read(130, {}, { ...ELSEWHERE, item: "10043" });
  await w.read(130, {}, { ...ELSEWHERE, item: "1004" });
  expect(await all()).toEqual(goesOn);
  // Each copy counts its own revisions, so this lower number says nothing.
  await w.read(90, ours, ELSEWHERE);
  const refused = [false, STALE.code, STALE.code];
  expect(await all()).toEqual([...refused, false]);
  // Moved back: the copy is current again, and the attempt stays ended.
  const back = await w.read(140, ours, { seenAt: 221 });
  expect(await all()).toEqual([...refused, true]);
  expect(back.watermark).toBe(3);
});

test("the publication's writes end too when the issue was moved", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.claimIssue();
  w.openPull("confirmed-applied");
  // A second project before and one after it, by name.
  await w.read(140, CLAIMED, { project: "1" });
  expect(await w.ask(REVIEW)).toEqual(STALE);
  expect(await w.ask(LINK)).toEqual(STALE);
});

// A read is known by its start, and its answer can be as late as its end.
test.each([
  ["ended before", 210, 219, "starts"],
  ["ran on into", 210, 220, STALE.code],
  ["is not yet told to the work since", 210, null, STALE.code],
  ["began after", 221, 222, STALE.code],
])(
  "a read of the other project that %s the admission's",
  async (_, seenAt, doneAt, starts) => {
    using f = recoveryFixture();
    using w = await world(f);
    await w.read(130, {}, { ...ELSEWHERE, seenAt, doneAt });
    expect([await w.start(), w.current()]).toEqual([
      starts,
      starts === "starts",
    ]);
  },
);

test("the old project's copy of a moved issue is not offered", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.release();
  const old = await w.read(110);
  await w.read(90, {}, { ...ELSEWHERE, seenAt: 221 });
  expect(await w.offer(old, "offer-old")).toEqual(STALE);
  const back = await w.read(130, {}, { seenAt: 222 });
  expect(await w.offer(back, "offer-back")).toMatchObject({ ok: true });
});

test("another source's item of the same ID in another project changes nothing", async () => {
  using f = recoveryFixture();
  using w = await world(f, "0a1b2c3d");
  await w.make(ASSIGN, 110);
  await w.read(130, {}, ELSEWHERE);
  expect([await w.start(), await w.publish(), w.current()]).toEqual([
    "starts",
    "publishes",
    true,
  ]);
});

const linearRow = (action: string, more: string) =>
  `{"action":"${action}",${more}"bindingAuthorityGeneration":1,"bodyDigest":"${DIGEST}","itemId":"${ITEM}","sourceInstanceId":"0a1b2c3d"`;

// What each source was answered, and stored, before Jira had a claim.
test.each([
  ["github.com", [], []],
  ["fake.site-1", [], []],
  [
    "0a1b2c3d",
    ["assign", "state-transition"],
    [
      `${linearRow("assign", `"assignee":"${OURS}",`)}}`,
      `${linearRow("state-transition", "")},"targetState":"In Progress"}`,
    ],
  ],
])(
  "a pickup of %s keeps its answers and its rows",
  async (site, names, rows) => {
    using f = recoveryFixture();
    using w = await world(f, site);
    for (const opened of [false, true]) {
      if (opened) w.openPull("confirmed-applied");
      const admitted: string[] = [];
      for (const write of [
        ASSIGN,
        { action: "assign", assignee: null },
        MOVE,
        { ...MOVE, targetState: "closed", removeLabels: ["pickup"] },
        MARKER,
        REVIEW,
        LINK,
        { action: "label-set", labels: [] },
        { action: "create-followup", titleDigest: DIGEST },
      ]) {
        const answer = await w.ask(write);
        if (answer.ok) admitted.push(write.action);
        else expect(answer).toEqual(FORBIDDEN);
        w.giveBack();
      }
      expect(admitted).toEqual(names);
      expect(w.writes()).toEqual(opened ? [...rows, ...rows] : rows);
    }
  },
);

test("a Linear claim is known again as before", async () => {
  using f = recoveryFixture();
  using w = await world(f, "0a1b2c3d");
  await w.make(ASSIGN, 110);
  await w.make(MOVE, 120);
  // No Linear pickup can make this one, so a stored row of it says nothing.
  f.db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,
      target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work','stray',?,1,?,'tracker.write',?,'digest',900,'confirmed-applied',
        '{"appliedProof":{"trackerRevision":125}}',220)`,
    [w.workId, "d".repeat(32), JSON.stringify(REVIEW)],
  );
  const reads = [
    [105, CLAIMED, "stale-evidence"],
    [130, CLAIMED, "starts"],
    [131, REVIEWED, "stale-evidence"],
  ] as const;
  expect(await answers(w, reads, w.start)).toEqual(
    reads.map(([, , expected]) => expected),
  );
});
