// Scope: on the real Hub and ledger, a write that its destination shows only
// later waits outside the ledger's turn: the host's other effects go on and
// keep their own order, and nothing settles or repeats the waiting one.
import { expect, test } from "bun:test";
import type { AppliedProof } from "../../packages/dispatcher/src/effects/journal.ts";
import type {
  Effect,
  HandedOver,
  ShownLater,
} from "../../packages/dispatcher/src/effects/ledger.ts";
import { GitHubRateLimited } from "../../packages/dispatcher/src/publisher/problem.ts";
import {
  attemptOnHub,
  claimed,
  exited,
  launch,
  launched,
  opened,
  type openLedger,
  pullRequest,
  push,
  pushed,
  recordProposal,
} from "./hub-effects-fixture.ts";
import {
  leaseOf,
  nameOf,
  openClaimer,
  openSite,
} from "./jira-claim-fixture.ts";

type Ledger = ReturnType<typeof openLedger>;
type Attempt = Awaited<ReturnType<typeof attemptOnHub>>;

/** A push that was sent, and an end that the test chooses. */
function sendPush(on: Attempt, ledger: Ledger) {
  const end = Promise.withResolvers<HandedOver>();
  const waiting = Promise.withResolvers<void>();
  const outcome = ledger.performShownLater(on.lease, push, async () => ({
    shown() {
      waiting.resolve();
      return end.promise;
    },
  }));
  return { end, outcome, waits: waiting.promise };
}
const written = {
  kind: "tracker-write-applied",
  trackerRevision: 1,
  observedAtMs: 1,
} as const;
const stateOnHub = async (on: Attempt, ledger: Ledger, slot: string) => {
  const last = ledger
    .history(on.lease.workId, on.lease.attempt)
    .findLast((one) => one.slot === slot);
  const { state } = await ledger.hub.status({
    reservationId: last?.reservationId ?? "",
  });
  return state;
};

/** Two attempts on other issues, as the dispatcher runs them beside it: each
 * launches, ends and publishes. */
async function openOthers(on: Attempt) {
  const attempts = [];
  for (const name of ["second", "third"]) {
    const lease = await claimed(
      ...([on.hub, on.enrollment, on.scratch.clock.now()] as const),
      ...([`work-${name}`, `refs/heads/${name}`] as const),
    );
    recordProposal(on.hub, lease);
    const target = { ...push.target, branch: name };
    attempts.push({ name, lease, push: { ...push, target } });
  }
  return attempts;
}

async function runOthers(
  ledger: Ledger,
  attempts: Awaited<ReturnType<typeof openOthers>>,
) {
  const seen: string[] = [];
  const effect = async (name: string, applied: AppliedProof) => {
    seen.push(`${name} begins`);
    await Bun.sleep(10);
    seen.push(`${name} ends`);
    return { applied };
  };
  const run = async (one: (typeof attempts)[number]) => {
    const { name, lease } = one;
    const start = await ledger.perform(lease, launch, () =>
      effect(`${name} launch`, launched),
    );
    const end = await ledger.exited(lease.workId, lease.attempt, exited);
    const sent = await ledger.perform(lease, one.push, () =>
      effect(`${name} push`, pushed),
    );
    return [start, end, sent].map(({ state }) => state);
  };
  return { states: await Promise.all(attempts.map(run)), seen };
}

test("while one write waits, the others go on in the order they always had", async () => {
  const states = ["running" as const, "applied" as const, "applied" as const];
  await using before = await attemptOnHub();
  using plain = before.open();
  const usual = await runOthers(plain, await openOthers(before));
  expect(usual.states).toEqual([states, states]);
  // One after the other, as ever.
  expect(usual.seen).toEqual(
    ["second launch", "third launch", "second push", "third push"].flatMap(
      (name) => [`${name} begins`, `${name} ends`],
    ),
  );

  await using on = await attemptOnHub();
  using ledger = on.open();
  const attempts = await openOthers(on);
  const { end, outcome, waits } = sendPush(on, ledger);
  await waits;
  expect(await runOthers(ledger, attempts)).toEqual(usual);
  // Neither the regular look nor a second call takes it for a crash.
  const open = { state: "uncertain", reported: false };
  expect(await ledger.recover()).toMatchObject([{ outcome: open }]);
  let isSentTwice = false;
  const again = async () => {
    isSentTwice = true;
    return { applied: pushed };
  };
  for (const call of [ledger.perform, ledger.performShownLater])
    expect(await call(on.lease, push, again)).toMatchObject(open);
  expect(await stateOnHub(on, ledger, "git.push")).toBe("possibly-sent");

  end.resolve({ applied: pushed });
  expect(await outcome).toMatchObject({ state: "applied", reported: true });
  expect(await stateOnHub(on, ledger, "git.push")).toBe("confirmed-applied");
  expect(await ledger.perform(on.lease, push, again)).toMatchObject({
    state: "applied",
  });
  expect(isSentTwice).toBe(false);
});

test("without anything to wait for, it is the usual effect", async () => {
  const refused = {
    kind: "forge-http-rejected",
    httpStatus: 422,
    refusedAtMs: 1,
    reason: "GitHub answered 422",
  } as const;
  const ends: [() => Promise<HandedOver | ShownLater>, object][] = [
    [async () => ({ applied: pushed }), { state: "applied" }],
    [async () => ({ refused }), { state: "refused", proof: refused }],
    [
      () => Promise.reject(new Error("lost")),
      { state: "uncertain", code: "crash-after-handoff" },
    ],
  ];
  for (const [handOver, end] of ends) {
    await using on = await attemptOnHub();
    using ledger = on.open();
    expect(
      await ledger.performShownLater(on.lease, push, handOver),
    ).toMatchObject({ ...end, reported: true });
  }
  await using on = await attemptOnHub();
  using ledger = on.open();
  await ledger.perform(on.lease, push, async () => ({ applied: pushed }));
  expect(
    await ledger.performShownLater(on.lease, pullRequest, () =>
      Promise.reject(new GitHubRateLimited(429, 1_000)),
    ),
  ).toMatchObject({ state: "refused", reported: true });
});

test("an end that nobody can tell goes to the owner, and one that is told is kept", async () => {
  for (const isKnown of [true, false]) {
    await using on = await attemptOnHub();
    let looks = 0;
    using ledger = on.open({
      observe() {
        looks += 1;
        return undefined;
      },
    });
    const { end, outcome, waits } = sendPush(on, ledger);
    await waits;
    if (isKnown) end.resolve({ applied: pushed });
    else end.reject(new Error("never shown"));
    expect(await outcome).toMatchObject({
      state: isKnown ? "applied" : "uncertain",
      reported: true,
    });
    expect(await stateOnHub(on, ledger, "git.push")).toBe(
      isKnown ? "confirmed-applied" : "escalated",
    );
    // From here the regular look has it again, until the owner decides.
    looks = 0;
    expect((await ledger.recover()).length).toBe(isKnown ? 0 : 1);
    expect(looks).toBe(isKnown ? 0 : 1);
  }
});

test("a limit during the wait does not turn a write that was sent into a refusal", async () => {
  await using on = await attemptOnHub();
  using ledger = on.open();
  await ledger.perform(on.lease, push, async () => ({ applied: pushed }));
  const shown = () => Promise.reject(new GitHubRateLimited(429, 1_000));
  expect(
    await ledger.performShownLater(on.lease, pullRequest, async () => ({
      shown,
    })),
  ).toMatchObject({ state: "uncertain", reported: true });
});

test("a wait that fails at its very start is settled like any other", async () => {
  await using on = await attemptOnHub();
  let looks = 0;
  using ledger = on.open({
    observe() {
      looks += 1;
      return undefined;
    },
  });
  const outcome = await ledger.performShownLater(on.lease, push, async () => ({
    shown() {
      throw new Error("broken");
    },
  }));
  expect(outcome).toMatchObject({ state: "uncertain", reported: true });
  looks = 0;
  expect(await ledger.recover()).toHaveLength(1);
  expect(looks).toBe(1);
});

test("a process that ends meanwhile leaves the write to the next one", async () => {
  await using on = await attemptOnHub();
  {
    using ledger = on.open();
    await sendPush(on, ledger).waits;
  }
  using next = on.open({ observe: () => ({ applied: pushed }) });
  expect(await next.recover()).toMatchObject([
    { outcome: { state: "applied", reported: true } },
  ]);
  expect(await stateOnHub(on, next, "git.push")).toBe("confirmed-applied");
});

const digest = `sha256:${"2".repeat(64)}`;
const common = { bodyDigest: digest, bindingAuthorityGeneration: 1 };
const issue = { sourceInstanceId: "linear-org", itemId: "ENG-1", ...common };
/** What Linear's claim and GitHub's publication ask of the ledger. */
const USUAL = [
  {
    effectKind: "tracker.write",
    target: { ...issue, action: "state-transition", targetState: "Started" },
  },
  {
    effectKind: "tracker.write",
    target: { ...issue, action: "assign", assignee: "user-1" },
  },
  push,
  pullRequest,
] as const satisfies Effect[];

test("Linear's and GitHub's writes keep their order beside a Jira claim that waits for its history", async () => {
  /** With the claim, all of them run between two of its reads. */
  const order = async (isBeside: boolean) => {
    await using site = openSite();
    using on = openClaimer(site);
    const seen: string[] = [];
    const lease = {
      ...{ workId: "issue:linear-org:team:ENG-1", attempt: 1 },
      ...{ leaseId: leaseOf(5), grantRevision: 1, evidenceRevision: 1 },
    };
    const all = () =>
      Promise.all(
        USUAL.map(async (effect, at) => {
          const { state } = await on.ledger.perform(
            lease,
            effect,
            async () => {
              seen.push(`${at} sent`);
              await Bun.sleep(5);
              seen.push(`${at} answered`);
              return { applied: at < 2 ? written : at === 2 ? pushed : opened };
            },
            async () => void seen.push(`${at} looks`),
          );
          seen.push(`${at} ${state}`);
        }),
      );
    if (!isBeside) await all();
    else {
      site.jira.state.historyLagMs = 40_000;
      let isDone = false;
      site.at(async (request) => {
        if (isDone || nameOf(request) !== "GET changelog") return;
        if (site.writes().length === 0) return;
        isDone = true;
        await all();
        expect(site.writes()).toEqual(["PUT assignee"]);
      });
      expect((await on.claim()).kind).toBe("claimed");
      expect(isDone).toBe(true);
    }
    return seen;
  };
  const usual = await order(false);
  expect(usual).toHaveLength(4 * USUAL.length);
  expect(await order(true)).toEqual(usual);
});
