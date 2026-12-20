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
import { MAX_TRIES } from "../../packages/dispatcher/src/effects/ledger.ts";
import { EnrollmentFailure } from "../../packages/dispatcher/src/enrollment/failure.ts";
import { openAdministration } from "../../packages/hub/src/program/administration-channel.ts";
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
    await using on = await attemptOnHub();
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
      await using on = await attemptOnHub({ realTime: true });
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
    await using on = await attemptOnHub();
    const remote = forge(on, proof);
    remote.cut("after");
    using ledger = on.open({ observe: remote.look });
    await ledger.perform(on.lease, effect, remote.write(effect));
    const id = reservation(ledger);
    await using command = await owner(on);
    const checked = ["--checked", "The forge shows it."];
    for (const wrong of ["6".repeat(40), "pull/7"])
      expect(
        await command.resolve([id, "--applied", wrong, ...checked], 1),
      ).toStartWith("reconciliation-proof-invalid:");
    expect(
      await command.resolve([id, "--applied", named, ...checked]),
    ).toMatchObject({
      state: "operator-resolved",
      operatorDecision: {
        decision: "applied",
        appliedEvidence: { targetRef: named },
      },
    });
    // While the host sees nothing, it asks again, and the Hub admits nothing.
    for (let each = 0; each <= MAX_TRIES; each += 1)
      expect(
        (await ledger.perform(on.lease, effect, remote.write(effect))).state,
      ).not.toBe("applied");
    expect(on.destination.sent()).toHaveLength(1);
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
  for (const proof of ["a restarted machine", "an emptied service"] as const)
    test(`a launch killed ${point} is settled by ${proof} and never repeated`, async () => {
      await using on = await attemptOnHub({ realTime: true });
      await killAt(on, launch, point);
      {
        // The worker may still run, so nothing is settled and nothing starts.
        using ledger = on.open();
        await ledger.recover();
        expect(
          await ledger.perform(on.lease, launch, launchAgain(on)),
        ).toMatchObject({
          state: state === "applied" ? "running" : "uncertain",
        });
        expect(on.hub.hub.effectStatus(reservation(ledger))).toMatchObject({
          exclusivityHeld: true,
        });
      }
      if (proof === "a restarted machine") on.machine.start("boot-2");
      else {
        on.machine.processes([]);
        on.machine.processes([process.pid], "");
      }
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

test("the owner ends a launch that no machine can prove gone, and never takes it back", async () => {
  await using on = await attemptOnHub();
  using ledger = on.open();
  await ledger.perform(on.lease, launch, () =>
    Promise.reject(new Error("no answer from the worker")),
  );
  const id = reservation(ledger);
  await using command = await owner(on);
  expect(await command.resolve([id, ...NOT_APPLIED], 1)).toStartWith(
    "invalid-request: a launch may have run",
  );
  await command.resolve([
    id,
    "--applied",
    "killed",
    "--checked",
    "The process list shows no worker.",
  ]);
  expect(on.hub.hub.effectStatus(id)?.exclusivityHeld).toBe(false);
  await ledger.recover();
  expect(await ledger.perform(on.lease, launch, launchAgain(on))).toMatchObject(
    { state: "not-started", code: "effect-forbidden" },
  );
  expect(on.destination.sent()).toEqual([]);
});

test("a machine that cannot tell holds the launch, and so does its own launcher", async () => {
  await using on = await attemptOnHub();
  const { machine } = on;
  machine.processes([]);
  {
    using ledger = on.open();
    await ledger.perform(on.lease, launch, launchAgain(on));
    // The launcher itself sees the exit and its code, so it does not guess.
    expect(await ledger.recover()).toMatchObject([
      { outcome: { state: "running" } },
    ]);
  }
  const held = async () => {
    using ledger = on.open();
    const [{ outcome } = assert.fail()] = await ledger.recover();
    return outcome.state === "running";
  };
  const write = (name: string, value: string) =>
    writeFileSync(join(on.directory, "machine", name), value);
  // Another machine's boot says nothing of this one.
  machine.start("boot-2");
  write("id", "n".repeat(32));
  expect(await held()).toBe(true);
  machine.start("boot-1");
  machine.processes([process.pid], "");
  expect(await held()).toBe(true);
  machine.processes([]);
  machine.processes([process.pid, 4242], "");
  expect(await held()).toBe(true);
  machine.processes([process.pid], "");
  // Without version 2 of the control groups, a missing one proves nothing.
  const version = join(on.directory, "machine/groups/cgroup.controllers");
  rmSync(version);
  expect(await held()).toBe(true);
  writeFileSync(version, "");
  expect(await held()).toBe(false);
});
