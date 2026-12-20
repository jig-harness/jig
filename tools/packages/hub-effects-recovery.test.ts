// Scope: what an ordinary interruption leaves of an effect, and how its issue
// goes on: a cut network around the write, a kill between the spent marker and
// the write, and a worker whose exit nobody saw. The Hub, its recovery log, the
// host's journal and the owner's command are the real ones; the forge is a file
// with one line for each write that arrived.
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { EffectTry } from "../../packages/dispatcher/src/effects/journal.ts";
import { MAX_TRIES } from "../../packages/dispatcher/src/effects/ledger.ts";
import { EnrollmentFailure } from "../../packages/dispatcher/src/enrollment/failure.ts";
import { openAdministration } from "../../packages/hub/src/program/administration-channel.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  attemptOnHub,
  launch,
  launched,
  opened,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";

type On = Awaited<ReturnType<typeof attemptOnHub>>;
type Write = typeof push | typeof pullRequest;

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

for (const [point, state, recorded, started] of LAUNCHES)
  test(`a launch killed ${point} is held until its machine has restarted, and never repeated`, async () => {
    await using on = await attemptOnHub({ realTime: true });
    await killAt(on, launch, point);
    const held = async () => {
      using ledger = on.open();
      await ledger.recover();
      expect(
        await ledger.perform(on.lease, launch, launchAgain(on)),
      ).toMatchObject({ state: state === "applied" ? "running" : "uncertain" });
      expect(on.hub.hub.effectStatus(reservation(ledger))).toMatchObject({
        exclusivityHeld: true,
      });
    };
    // The worker may still run, wherever it went. Another machine's boot says
    // nothing of this one.
    await held();
    on.machine.start("boot-2", "n".repeat(32));
    await held();
    on.machine.start("boot-2");
    using ledger = on.open();
    expect(await ledger.recover()).toMatchObject([
      { outcome: { state, reported: true } },
    ]);
    expect(await ledger.recover()).toEqual([]);
    expect(on.hub.hub.effectStatus(reservation(ledger))).toMatchObject({
      state: recorded,
      exclusivityHeld: false,
    });
    await ledger.perform(on.lease, launch, launchAgain(on));
    expect(on.destination.sent()).toHaveLength(started);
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
