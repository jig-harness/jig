// Scope: what an ordinary interruption leaves of an effect, and how its issue
// goes on: a cut network around the write, a kill between the spent marker and
// the write, and a worker whose exit nobody saw. The Hub, its recovery log, the
// host's journal and the owner's command are the real ones; the forge is a file
// with one line for each write that arrived.
import { strict as assert } from "node:assert";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { EffectTry } from "../../packages/dispatcher/src/effects/journal.ts";
import {
  type Effect,
  MAX_TRIES,
} from "../../packages/dispatcher/src/effects/ledger.ts";
import { EnrollmentFailure } from "../../packages/protocol/src/enrollment-failure.ts";
import { openAdministration } from "../../packages/hub/src/program/administration-channel.ts";
import {
  type EffectEscalateReply,
  isEffectEscalateReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  attemptOnHub,
  claimed,
  isolated,
  launch,
  launched,
  opened,
  openLedger,
  pullRequest,
  push,
  pushed,
  recordProposal,
} from "./hub-effects-fixture.ts";

import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import { ask, asAlice, frame, terms } from "./hub-viewer-requests.ts";
import {
  claimedWork,
  LEASE,
  repositories,
  WORK,
} from "./hub-work-result-fixture.ts";

type On = Awaited<ReturnType<typeof attemptOnHub>>;
/** A push to whichever branch. */
interface Push {
  readonly effectKind: "git.push";
  readonly target: Omit<typeof push.target, "branch"> & {
    readonly branch: string;
  };
}
type Write = Push | typeof pullRequest;

const WRITES = [
  {
    what: "push",
    effect: push,
    proof: pushed,
    named: pushed.observedCommitSha,
  },
  { what: "pull request", effect: pullRequest, proof: opened, named: "7" },
] as const;

/** An attempt on its way to `effect`: a pull request follows its push. */
async function attemptBefore(
  effect: Write,
  options?: Parameters<typeof attemptOnHub>[0],
) {
  const on = await attemptOnHub(options);
  if (effect === pullRequest) {
    using ledger = on.open();
    expect(
      await ledger.perform(on.lease, push, async () => ({ applied: pushed })),
    ).toMatchObject({ state: "applied", reported: true });
  }
  return on;
}

/** What GitHub shows of the branch and the pull request, each with a change. */
const branchAt = (sha: string) => ({
  ref: "refs/heads/topic",
  object: { type: "commit", sha },
});
const pullAt = ({
  repo = "Sample/widgets",
  ref = "topic",
  sha = pushed.observedCommitSha as string,
  base = "main",
} = {}) => ({
  number: 7,
  state: "open",
  title: "unrelated \u202e text",
  head: { ref, sha, repo: { full_name: repo } },
  base: { ref: base },
});
const BRANCH = "repos/sample/widgets/git/ref/heads/topic";
const PULL = "repos/sample/widgets/pulls/7";

/** A forge that takes a branch or a pull request, over a network that fails. */
function forge(on: On, proof: typeof pushed | typeof opened) {
  let cut: "before" | "after" | undefined;
  const line = ({ effectKind, target }: Write) =>
    `${effectKind} ${"branch" in target ? target.branch : target.headBranch}`;
  return {
    cut: (when: typeof cut) => {
      cut = when;
    },
    write: (effect: Write) => async () => {
      if (cut === "before") throw new Error("the network is down");
      on.destination.send(line(effect));
      if (cut === "after") throw new Error("the answer is lost");
      return { applied: proof };
    },
    look: ({ request }: EffectTry) =>
      !cut && on.destination.sent().includes(line(request as Write))
        ? { applied: proof }
        : undefined,
  };
}

/** Kill a process of this host at `point` of one effect. */
async function killAt(on: On, effect: object, point: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "hub-effects-child.ts"),
      on.directory,
      JSON.stringify(on.lease),
      JSON.stringify(effect),
      point,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  await child.exited;
  expect([child.signalCode, await child.stderr.text()]).toEqual([
    "SIGKILL",
    "",
  ]);
}

/** The owner's command on the server, as its own process. */
async function owner(on: On) {
  const { databasePath } = on.hub.config;
  const file = join(on.scratch.directory, "hub.json");
  const digest = "a".repeat(64);
  const address = { hostname: "127.0.0.1", port: 1 };
  const unread = join(on.scratch.directory, "unread");
  writeFileSync(
    file,
    JSON.stringify({
      instanceId: "hub",
      generation: 1,
      databasePath,
      expectedManifestDigest: digest,
      expectedPackageDigest: digest,
      compatiblePackageDigests: [],
      expectedRelayDigest: digest,
      relayPath: unread,
      recoveryUrlFile: unread,
      recoveryOperatorUrlFile: unread,
      signingKeyFile: unread,
      authMode: "hub",
      dashboardOrigin: "http://viewer.test",
      listeners: {
        webhooks: address,
        host: address,
        feed: address,
        auth: address,
      },
      shutdownMs: 2000,
    }),
  );
  const channel = await openAdministration(
    { databasePath, instanceId: "hub", fenceToken: 1 },
    on.hub.admin,
    console.error,
  );
  return {
    async resolve(args: readonly string[], code = 0) {
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "../../packages/hub/src/main.ts"),
          "resolve-effect",
          file,
          ...args,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      expect([exitCode, code === 0 ? stderr : stdout]).toEqual([code, ""]);
      return code === 0 ? JSON.parse(stdout) : stderr.trim();
    },
    [Symbol.asyncDispose]: () => channel[Symbol.asyncDispose](),
  };
}

const NOT_APPLIED = [
  "--not-applied",
  "--checked",
  "The forge lists neither the branch nor a pull request.",
  "--sender",
  "The dispatcher on the host was killed.",
  "--destination",
  "The forge's log ends long after the request.",
];

const reservation = (ledger: ReturnType<On["open"]>) => {
  const last = ledger.history("work-1", 1).at(-1);
  assert(last?.reservationId);
  return last.reservationId;
};

for (const { what, effect, proof } of WRITES)
  test(`a ${what} whose answer was lost is settled by a later look, after it escalated`, async () => {
    await using on = await attemptBefore(effect);
    const remote = forge(on, proof);
    remote.cut("after");
    {
      using ledger = on.open({ observe: remote.look });
      expect(
        await ledger.perform(on.lease, effect, remote.write(effect)),
      ).toMatchObject({ state: "uncertain", reported: true });
      expect(on.hub.hub.effectStatus(reservation(ledger))).toMatchObject({
        state: "escalated",
        exclusivityHeld: true,
      });
    }
    using ledger = on.open({ observe: remote.look });
    expect(await ledger.recover()).toMatchObject([
      { outcome: { state: "uncertain" } },
    ]);
    remote.cut(undefined);
    expect(await ledger.recover()).toMatchObject([
      { outcome: { state: "applied", proof, reported: true } },
    ]);
    expect(await ledger.recover()).toEqual([]);
    expect(on.hub.hub.effectStatus(reservation(ledger))).toMatchObject({
      state: "confirmed-applied",
      exclusivityHeld: false,
    });
    expect(
      await ledger.perform(on.lease, effect, remote.write(effect)),
    ).toMatchObject({ state: "applied" });
    expect(on.destination.sent()).toHaveLength(1);
  });

for (const { what, effect, proof } of WRITES)
  for (const interruption of ["cut network", "kill"] as const)
    test(`a ${what} that a ${interruption} kept from the forge is made once the owner found it missing`, async () => {
      await using on = await attemptBefore(effect, { realTime: true });
      const remote = forge(on, proof);
      if (interruption === "kill") await killAt(on, effect, "before sending");
      using ledger = on.open({ observe: remote.look });
      if (interruption === "cut network") {
        remote.cut("before");
        await ledger.perform(on.lease, effect, remote.write(effect));
        remote.cut(undefined);
      }
      // The network is back, and a missing write still proves nothing.
      for (const _ of [1, 2])
        expect(
          await ledger.perform(on.lease, effect, remote.write(effect)),
        ).toMatchObject({ state: "uncertain" });
      expect(on.destination.sent()).toEqual([]);

      const id = reservation(ledger);
      await using command = await owner(on);
      const { target } = effect;
      expect(await command.resolve([])).toMatchObject([
        { reservationId: id, state: "escalated", target, workId: "work-1" },
      ]);
      expect(await command.resolve([id, ...NOT_APPLIED])).toMatchObject({
        state: "operator-resolved",
        operatorDecision: { decision: "absent" },
      });
      // The command frees the target and makes nothing itself.
      expect(on.destination.sent()).toEqual([]);
      expect(on.hub.hub.effectStatus(id)?.exclusivityHeld).toBe(false);

      for (const _ of [1, 2])
        expect(
          await ledger.perform(on.lease, effect, remote.write(effect)),
        ).toMatchObject({ state: "applied", reported: true });
      expect(on.destination.sent()).toEqual([
        effect === push ? "git.push topic" : "forge.write topic",
      ]);
      expect(await ledger.recover()).toEqual([]);
    });

for (const { what, effect, proof, named } of WRITES)
  test(`a ${what} that the owner found applied is never made again`, async () => {
    await using on = await attemptBefore(effect);
    const remote = forge(on, proof);
    remote.cut("after");
    using ledger = on.open({ observe: remote.look });
    await ledger.perform(on.lease, effect, remote.write(effect));
    const id = reservation(ledger);
    await using command = await owner(on);
    const apply = [id, "--applied", named, "--checked", "It is there."];
    // The Hub reads the forge itself, and takes nobody's word for it.
    expect(await command.resolve(apply, 1)).toStartWith(
      "reconciliation-proof-invalid: ",
    );
    const other = "6".repeat(40);
    const unfit =
      effect === push
        ? [branchAt(other)]
        : [
            pullAt({ repo: "fork/widgets" }),
            pullAt({ ref: "other" }),
            pullAt({ sha: other }),
            pullAt({ base: "release" }),
          ];
    const path = effect === push ? BRANCH : PULL;
    for (const shown of unfit) {
      on.github[path] = shown;
      const said = await command.resolve(apply, 1);
      expect(said).toStartWith("reconciliation-proof-invalid: GitHub shows {");
      expect(said).not.toMatch(/\p{Cf}/u);
    }
    on.github[path] = effect === push ? branchAt(named) : pullAt();
    expect(
      await command.resolve([id, "--applied", other, ...apply.slice(3)], 1),
    ).toStartWith("reconciliation-proof-invalid: ");
    expect(on.hub.hub.effectStatus(id)).toMatchObject({
      state: "escalated",
      exclusivityHeld: true,
    });
    expect(await command.resolve(apply)).toMatchObject({
      state: "operator-resolved",
      operatorDecision: {
        decision: "applied",
        appliedEvidence: { targetRef: named },
      },
      observed:
        effect === push
          ? { repo: "sample/widgets", branch: "topic", commit: named }
          : { pullRequest: 7, headCommit: pushed.observedCommitSha },
    });
    // While the host sees nothing, it asks again, and the Hub admits nothing.
    for (let each = 0; each <= MAX_TRIES; each += 1)
      expect(
        (await ledger.perform(on.lease, effect, remote.write(effect))).state,
      ).not.toBe("applied");
    expect(on.destination.sent()).toHaveLength(1);
  });

for (const { what, effect, proof } of WRITES)
  test(`after "not applied" the Hub admits only the identical ${what}, whatever the host asks`, async () => {
    await using on = await attemptBefore(effect);
    const remote = forge(on, proof);
    remote.cut("before");
    using ledger = on.open({ observe: remote.look });
    await ledger.perform(on.lease, effect, remote.write(effect));
    const { request } =
      ledger.history("work-1", 1).at(-1) ?? assert.fail("no effect");
    await using command = await owner(on);
    await command.resolve([reservation(ledger), ...NOT_APPLIED]);
    const other = `sha256:${"9".repeat(64)}`;
    const changed =
      effect === push
        ? {
            expectedNewHeadSha: "6".repeat(40),
            expectedHeadSha: "7".repeat(40),
            patchDigest: other,
          }
        : {
            baseBranch: "release",
            titleDigest: other,
            bodyDigest: other,
          };
    const ask = async (change: object) => {
      const { effectKind, workId, attempt } = request;
      const target = { ...request.target, ...change };
      return await ledger.hub.reserve({
        ...request,
        target,
        effectDigest: effectDigest({
          effectKind,
          workId,
          attempt,
          target,
        } as Parameters<typeof effectDigest>[0]),
        idempotencyKey: `changed:${Object.keys(change)}`,
      } as typeof request);
    };
    for (const [field, value] of Object.entries(changed))
      await expect(ask({ [field]: value })).rejects.toMatchObject({
        code: "effect-forbidden",
      });
    remote.cut(undefined);
    expect(
      await ledger.perform(on.lease, effect, remote.write(effect)),
    ).toMatchObject({ state: "applied", reported: true });
    expect(on.destination.sent()).toHaveLength(1);
    // The identical push is made, so the attempt may go on to another commit.
    if (effect === push)
      expect(await ask({ expectedNewHeadSha: "6".repeat(40) })).toMatchObject({
        reservationId: expect.any(String),
      });
  });

test("a pull request is proved only by its repository, branches and pushed commit", async () => {
  const { pullRequest: shown, ...unnamed } = opened;
  const wrong = [
    unnamed,
    ...[
      { repo: "fork/widgets" },
      { headBranch: "other" },
      { baseBranch: "release" },
      { headCommitSha: "6".repeat(40) },
    ].map((change) => ({ ...opened, pullRequest: { ...shown, ...change } })),
  ];
  for (const proof of wrong) {
    await using on = await attemptBefore(pullRequest);
    using ledger = on.open();
    expect(
      await ledger.perform(on.lease, pullRequest, async () => ({
        applied: proof,
      })),
    ).toMatchObject({ state: "uncertain", code: "proof-refused" });
    expect(on.hub.hub.effectStatus(reservation(ledger))).toMatchObject({
      state: "escalated",
      exclusivityHeld: true,
    });
  }
});

test("no pull request is opened for a branch that the Hub saw no push to", async () => {
  await using on = await attemptOnHub();
  using ledger = on.open();
  expect(
    await ledger.perform(on.lease, pullRequest, () => assert.fail()),
  ).toMatchObject({ state: "not-started", code: "effect-forbidden" });
});

test("an effect that the Hub already escalated is not escalated again", async () => {
  await using on = await attemptOnHub();
  const remote = forge(on, pushed);
  remote.cut("before");
  using ledger = on.open({
    observe: remote.look,
    wrap: (hub) => ({
      ...hub,
      async escalate(payload) {
        await hub.escalate({
          ...payload,
          idempotencyKey: "another-key",
          reason: "ambiguous-network-timeout",
        });
        throw new EnrollmentFailure("hub-unreachable", "the answer is lost");
      },
    }),
  });
  expect(
    await ledger.perform(on.lease, push, remote.write(push)),
  ).toMatchObject({ state: "uncertain", reported: false });
  expect(await ledger.recover()).toMatchObject([
    { outcome: { state: "uncertain", reported: true } },
  ]);
});

test("the signed escalation preserves exclusivity at the pending Inbox projection boundary", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { client, signer } = await claimedWork(hub, scratch);
  const lease = {
    workId: WORK,
    attempt: 1,
    leaseId: LEASE,
    grantRevision: 1,
    evidenceRevision: 1,
  };
  recordProposal(hub, lease);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: [...terms.capabilities, "fleet.read"],
    fleetScope: "all",
  });

  let escalated: EffectEscalateReply["payload"] | undefined;
  using ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    {
      wrap: (writer) => ({
        ...writer,
        async consume(payload) {
          const admitted = await writer.consume(payload);
          const escalation = frame("effect.escalate", {
            idempotencyKey: "escalate-inbox",
            reservationId: payload.reservationId,
            invocationId: payload.invocationId,
            reason: "ambiguous-network-timeout",
            observedStateSummary: "The call ended without an answer",
            escalatedAtMs: scratch.clock.now(),
          });
          const { payload: result } = await client.signed(
            "/v1/effect/escalate",
            escalation,
            signer(),
            isEffectEscalateReply,
          );
          escalated = result;
          return admitted;
        },
      }),
    },
  );
  await ledger.perform(lease, push, () => {
    throw new EnrollmentFailure("hub-unreachable", "No destination reply");
  });
  assert(escalated);
  expect(
    await ledger.hub.status({ reservationId: escalated.reservationId }),
  ).toMatchObject({ state: "escalated", exclusivityHeld: true });
  const snapshot = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    asAlice,
    frame("viewer.snapshot", { views: ["work", "inbox"] }),
  );
  expect(snapshot, `Inbox item ${escalated.inboxItemId}`).toMatchObject({
    status: 200,
    payload: {
      rows: expect.arrayContaining([expect.objectContaining({ workId: WORK })]),
      inbox: [
        expect.objectContaining({
          inboxId: escalated.inboxItemId,
          workId: WORK,
          category: "escalated-effect",
        }),
      ],
    },
  });
});

test("a host that sees its write after the owner decided keeps what it saw", async () => {
  await using on = await attemptOnHub();
  const remote = forge(on, pushed);
  remote.cut("after");
  using ledger = on.open({ observe: remote.look });
  await ledger.perform(on.lease, push, remote.write(push));
  await using command = await owner(on);
  await command.resolve([reservation(ledger), ...NOT_APPLIED]);
  remote.cut(undefined);
  expect(await ledger.recover()).toMatchObject([
    { outcome: { state: "applied", reported: true } },
  ]);
  expect(
    await ledger.perform(on.lease, push, remote.write(push)),
  ).toMatchObject({ state: "applied" });
  expect(on.destination.sent()).toHaveLength(1);
});

test("the owner's command demands what was verified, and decides only once", async () => {
  await using on = await attemptOnHub();
  const remote = forge(on, pushed);
  remote.cut("before");
  using ledger = on.open({ observe: remote.look });
  await ledger.perform(on.lease, push, remote.write(push));
  const id = reservation(ledger);
  await using command = await owner(on);
  for (const [args, said] of [
    [["f".repeat(32)], "not-found:"],
    [[id, "--not-applied"], "invalid-request: --checked must say"],
    [[id, ...NOT_APPLIED.slice(0, 3)], "invalid-request: --sender must say"],
    [
      [id, ...NOT_APPLIED.slice(0, 5)],
      "invalid-request: --destination must say",
    ],
    [
      [id, "--applied", "7", ...NOT_APPLIED],
      "invalid-request: an effect is either applied or not applied",
    ],
  ] as const)
    expect(await command.resolve(args, 1)).toStartWith(said);
  expect(on.hub.hub.effectStatus(id)?.state).toBe("escalated");
  await command.resolve([id, ...NOT_APPLIED]);
  expect(await command.resolve([id, ...NOT_APPLIED], 1)).toStartWith(
    "invalid-request: this effect is operator-resolved",
  );
  // The owner's words are kept apart from the log, and can be removed.
  const words = await on.hub.hub.readEffectEvidence(id, 1);
  assert(words.ok && words.value);
  expect(JSON.parse(new TextDecoder().decode(words.value))).toEqual({
    externalCheckSummary: NOT_APPLIED[2],
    senderExclusionProof: NOT_APPLIED[4],
    destinationExclusionProof: NOT_APPLIED[6],
  });
  expect(JSON.stringify(await command.resolve([id]))).not.toContain(
    NOT_APPLIED[2] ?? "",
  );
  await on.hub.restart();
  expect(on.hub.hub.describedEffect(id)).toMatchObject({
    state: "operator-resolved",
    operatorDecision: { decision: "absent" },
  });
});

/** Where a dispatcher may die around a launch, and what it then left. */
const LAUNCHES = [
  ["before sending", "absent", "confirmed-absent", 0],
  ["after sending", "absent", "confirmed-absent", 1],
  ["before reconcile", "applied", "settled", 1],
  ["after reconcile", "applied", "settled", 1],
] as const;

const launchAgain = (on: On) => async () => {
  on.destination.send("launch");
  return { applied: launched };
};

/** Look for the end of the one launch, as the dispatcher does after a start. */
async function launchStays(on: On, effect: Effect) {
  using ledger = on.open();
  await ledger.recover();
  const { state } = await ledger.perform(on.lease, effect, launchAgain(on));
  const { exclusivityHeld } =
    on.hub.hub.effectStatus(reservation(ledger)) ?? assert.fail("no effect");
  expect(exclusivityHeld).toBe(state === "running" || state === "uncertain");
  return exclusivityHeld;
}

for (const proof of ["its machine", "its service"] as const)
  for (const [point, state, recorded, started] of LAUNCHES)
    test(`a launch killed ${point} is held until ${proof} has restarted, and never repeated`, async () => {
      await using on = await attemptOnHub({ realTime: true });
      const { machine } = on;
      const byMachine = proof === "its machine";
      const effect = byMachine ? launch : isolated;
      machine.service("run-1");
      await killAt(on, effect, point);
      // The worker may still run.
      expect(await launchStays(on, effect)).toBe(true);
      if (byMachine) machine.start("boot-2");
      else machine.service("run-2");
      // Nobody proves the end of a launch that counts as its own.
      expect(await launchStays(on, effect)).toBe(true);
      await on.host.restart();
      using ledger = on.open();
      expect(await ledger.recover()).toMatchObject([
        { outcome: { state, reported: true } },
      ]);
      expect(await ledger.recover()).toEqual([]);
      const id = reservation(ledger);
      expect(on.hub.hub.effectStatus(id)).toMatchObject({
        state: recorded,
        exclusivityHeld: false,
      });
      if (state === "absent")
        expect(ledger.history("work-1", 1).at(-1)?.proof).toMatchObject({
          runtimeHandleId: expect.stringMatching(
            byMachine ? /^boot:boot-1:/ : /^unit:run-1:/,
          ),
        });
      await ledger.perform(on.lease, effect, launchAgain(on));
      expect(on.destination.sent()).toHaveLength(started);
    });

test("a later run of the service proves nothing while anything else may run", async () => {
  await using on = await attemptOnHub({ realTime: true });
  const { machine } = on;
  machine.service("run-1");
  await killAt(on, isolated, "after sending");
  await on.host.restart();
  const self = process.pid;
  const groups = machine.at("groups");
  const cases: readonly [string, () => void][] = [
    ["the same run", () => machine.service("run-1")],
    [
      "another process in the group",
      () => machine.service("run-2", { main: [self, 4242] }),
    ],
    ["one in a group below", () => machine.service("run-2", { below: [4242] })],
    [
      "a group without this process",
      () => machine.service("run-2", { main: [] }),
    ],
    ["another service", () => machine.service("run-2", { name: "/b.service" })],
    ["no service", () => writeFileSync(machine.at("group"), "0::/a.scope\n")],
    ["no name of the run", () => rmSync(machine.at("invocation"))],
    [
      "control groups of version 1",
      () => rmSync(join(groups, "cgroup.controllers")),
    ],
    [
      "an unreadable group",
      () => rmSync(join(groups, "jig.service/below/cgroup.procs")),
    ],
    ["another machine", () => machine.start("boot-2", "n".repeat(32))],
  ];
  for (const [what, change] of cases) {
    machine.start("boot-1");
    machine.service("run-2");
    change();
    expect([what, await launchStays(on, isolated)]).toEqual([what, true]);
  }
  machine.start("boot-1");
  machine.service("run-2");
  expect(await launchStays(on, isolated)).toBe(false);
});

test("a worker that could leave the service, or a launch outside one, is held until the machine restarts", async () => {
  for (const [effect, inService] of [
    [launch, true],
    [isolated, false],
  ] as const) {
    await using on = await attemptOnHub({ realTime: true });
    const { machine } = on;
    if (inService) machine.service("run-1");
    await killAt(on, effect, "after sending");
    await on.host.restart();
    machine.service("run-2");
    expect(await launchStays(on, effect)).toBe(true);
    machine.start("boot-2");
    expect(await launchStays(on, effect)).toBe(false);
  }
});

test("an Antigravity gemini launch settles after a service restart without a reboot", async () => {
  await using on = await attemptOnHub({ realTime: true });
  const geminiLaunch = {
    ...isolated,
    target: { ...isolated.target, model: "gemini-4-neon-high" },
  };
  on.machine.service("run-1");
  await killAt(on, geminiLaunch, "after sending");
  await on.host.restart();
  on.machine.service("run-2");
  expect(await launchStays(on, geminiLaunch)).toBe(false);
});

test("an OpenCode provider/model launch settles after a service restart without a reboot", async () => {
  await using on = await attemptOnHub({ realTime: true });
  const opencodeLaunch = {
    ...isolated,
    target: { ...isolated.target, model: "example-provider/model-1" },
  };
  on.machine.service("run-1");
  await killAt(on, opencodeLaunch, "after sending");
  await on.host.restart();
  on.machine.service("run-2");
  expect(await launchStays(on, opencodeLaunch)).toBe(false);
});

test("a custom-endpoint Claude model persists isolation at launch rather than inferring it from later config", async () => {
  await using on = await attemptOnHub({ realTime: true });
  const customLaunch = {
    ...isolated,
    target: { ...isolated.target, model: "custom-model-1" },
  };
  on.machine.service("run-1");
  // Handed over without isolatedModels: later config cannot retroactively mark it isolated.
  await killAt(on, customLaunch, "after sending");
  await on.host.restart();
  on.machine.service("run-2");
  {
    using later = on.open({ isolatedModels: new Set(["custom-model-1"]) });
    await later.recover();
    const { state } = await later.perform(
      on.lease,
      customLaunch,
      launchAgain(on),
    );
    expect(state).toBe("uncertain");
  }

  // Handed over with isolatedModels: recorded on the journaled place, so recovery
  // settles on service restart even if the later ledger omits isolatedModels.
  await using on2 = await attemptOnHub({ realTime: true });
  on2.machine.service("run-1");
  {
    using launcher = on2.open({
      isolatedModels: new Set(["custom-model-1"]),
    });
    const crashing = async () => {
      on2.destination.send("launch");
      throw new Error("killed");
    };
    await launcher.perform(on2.lease, customLaunch, crashing);
  }
  await on2.host.restart();
  on2.machine.service("run-2");
  expect(await launchStays(on2, customLaunch)).toBe(false);
});

for (const arrived of [true, false])
  test(`a fence that ${arrived ? "arrived without an answer" : "never arrived"} before another restart settles the launch after it`, async () => {
    await using on = await attemptOnHub({ realTime: true });
    on.machine.service("run-1");
    await killAt(on, isolated, "after sending");
    await on.host.restart();
    on.machine.service("run-2");
    {
      using ledger = on.open({
        wrap: (hub) => ({
          ...hub,
          async reconcile(payload) {
            if (arrived) await hub.reconcile(payload);
            throw new EnrollmentFailure("hub-unreachable", "no answer");
          },
        }),
      });
      expect(await ledger.recover()).toMatchObject([
        { outcome: { state: "absent", reported: false } },
      ]);
    }
    await on.host.restart();
    on.machine.service("run-3");
    using ledger = on.open();
    expect(await ledger.recover()).toMatchObject([
      { outcome: { state: "absent", reported: true } },
    ]);
    expect(on.hub.hub.effectStatus(reservation(ledger))).toMatchObject({
      state: "confirmed-absent",
      exclusivityHeld: false,
    });
  });

test("the owner cannot end a launch, because the server cannot see its worker", async () => {
  await using on = await attemptOnHub();
  using ledger = on.open();
  await ledger.perform(on.lease, launch, () =>
    Promise.reject(new Error("no answer from the worker")),
  );
  const id = reservation(ledger);
  await using command = await owner(on);
  const ended = ["--applied", "killed", "--checked", "No worker is left."];
  for (const claim of [ended, NOT_APPLIED])
    expect(await command.resolve([id, ...claim], 1)).toStartWith(
      "invalid-request: only its host can prove that a launch ended",
    );
  expect(on.hub.hub.effectStatus(id)).toMatchObject({
    state: "escalated",
    exclusivityHeld: true,
  });
});

test("a destination that cannot be read leaves the effect uncertain, and it is looked for again", async () => {
  await using on = await attemptBefore(pullRequest);
  const remote = forge(on, opened);
  remote.cut("after");
  const unread = () => {
    throw new Error("GitHub answered 403");
  };
  {
    using ledger = on.open({ observe: unread });
    expect(
      await ledger.perform(on.lease, pullRequest, remote.write(pullRequest)),
    ).toMatchObject({ state: "uncertain", reported: true });
    for (const _ of [1, 2])
      expect(await ledger.recover()).toMatchObject([
        { outcome: { state: "uncertain" } },
      ]);
  }
  remote.cut(undefined);
  using ledger = on.open({ observe: remote.look });
  expect(await ledger.recover()).toMatchObject([
    { outcome: { state: "applied", reported: true } },
  ]);
  expect(on.destination.sent()).toHaveLength(1);
});

test("an effect whose recovery fails does not keep the others from theirs", async () => {
  await using on = await attemptOnHub();
  const other: Push = {
    ...push,
    target: { ...push.target, branch: "other" },
  };
  const lease = await claimed(
    on.hub,
    on.enrollment,
    on.scratch.clock.now(),
    "work-2",
    "refs/heads/other",
  );
  recordProposal(on.hub, lease);
  let broken: string | undefined;
  const remote = forge(on, pushed);
  remote.cut("after");
  using ledger = on.open({
    observe: remote.look,
    wrap: (hub) => ({
      ...hub,
      async reconcile(payload) {
        if (payload.reservationId === broken) throw new Error("a defect");
        return await hub.reconcile(payload);
      },
    }),
  });
  await ledger.perform(on.lease, push, remote.write(push));
  await ledger.perform(lease, other, remote.write(other));
  broken = reservation(ledger);
  remote.cut(undefined);
  expect(await ledger.recover()).toMatchObject([
    { error: expect.any(Error) },
    { outcome: { state: "applied", reported: true } },
  ]);
  broken = undefined;
  expect(await ledger.recover()).toMatchObject([
    { outcome: { state: "applied", reported: true } },
  ]);
  expect(await ledger.recover()).toEqual([]);
});

test("lost answers to a consume use up no try, because nothing was handed over", async () => {
  await using on = await attemptOnHub();
  const remote = forge(on, pushed);
  let losses = MAX_TRIES + 1;
  using ledger = on.open({
    wrap: (hub) => ({
      ...hub,
      async consume(payload) {
        const receipt = await hub.consume(payload);
        losses -= 1;
        if (losses < 0) return receipt;
        throw new EnrollmentFailure("hub-unreachable", "the answer is lost");
      },
    }),
  });
  for (let each = 0; each <= MAX_TRIES; each += 1)
    expect(
      await ledger.perform(on.lease, push, remote.write(push)),
    ).toMatchObject({ state: "not-started", reported: true });
  expect(on.destination.sent()).toEqual([]);
  expect(
    await ledger.perform(on.lease, push, remote.write(push)),
  ).toMatchObject({ state: "applied", reported: true });
  expect(on.destination.sent()).toHaveLength(1);
});
