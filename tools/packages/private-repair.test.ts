import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import type { SourceItemView } from "../../packages/hub/src/storage/index.ts";
import type { PollResult } from "../../packages/integration/src/main.ts";
import { host } from "../../packages/protocol/src/bindings/host.ts";
import { fixture } from "../design/hub-storage-fixture.ts";
import {
  approvedBy,
  pull,
  pullFacts,
  pullRead,
} from "../design/hub-storage-read-fixture.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import {
  CLOCK_MS,
  HubFixtureError,
  INCARNATION,
  INSTANCE_ID,
  MANIFEST_DIGEST,
  RECOVERY_EPOCH,
} from "./hub-server-data.ts";
import { within } from "./hub-server-inbox.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  sendRequest,
  signedRequest,
  verifyHubReply,
} from "./hub-server-wire.ts";
import type { HubCommand, HubSetup } from "./private-repair-hub.ts";
import type { PollSetup } from "./private-repair-poller.ts";

const root = join(import.meta.dirname, "../..");
const WAIT_MS = 10_000;
const FIXTURES = ["private-repair-hub.ts", "private-repair-poller.ts"];

/** One installed program, whose messages are taken in the order it sent them. */
function program(cwd: string, file: string, setup: HubSetup | PollSetup) {
  const messages: unknown[] = [];
  let arrived = Promise.withResolvers<void>();
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      file,
      JSON.stringify(setup),
    ],
    {
      cwd,
      env: installEnv(cwd, join(cwd, "denied.log")),
      stdout: "pipe",
      stderr: "pipe",
      ipc(message) {
        messages.push(message);
        arrived.resolve();
      },
    },
  );
  const ended = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));
  return {
    send: (message: unknown) => child.send(message),
    async next(): Promise<unknown> {
      const outcome = await within(
        Promise.race([arrived.promise, ended]),
        WAIT_MS,
      );
      if (messages.length === 0) {
        child.kill("SIGKILL");
        const { stderr } = outcome ?? (await ended);
        throw new HubFixtureError(`${file} sent no message: ${stderr}`);
      }
      const message = messages.shift();
      if (messages.length === 0) arrived = Promise.withResolvers<void>();
      return message;
    },
    async exit() {
      const outcome = await within(ended, WAIT_MS);
      if (!outcome) child.kill("SIGKILL");
      expectSpawnExit(outcome ?? (await ended), 0, file);
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null) child.kill("SIGKILL");
      await ended;
    },
  };
}

const connector = generateKeyPairSync("ed25519");
const spki = { format: "der", type: "spki" } as const;

async function startHub(f: ReturnType<typeof fixture>) {
  const hub = program(f.dir, "private-repair-hub.ts", {
    databasePath: f.config.databasePath,
    instance: {
      instanceId: INSTANCE_ID,
      generation: 1,
      manifestDigest: MANIFEST_DIGEST,
    },
    incarnation: INCARNATION,
    recoveryEpoch: RECOVERY_EPOCH,
    nowMs: CLOCK_MS,
    connectorKey: connector.publicKey.export(spki).toString("base64url"),
    closedRoutes: Object.keys(host.routes).filter(
      (name) => name === "work.claim" || name.startsWith("effect."),
    ),
    checkpoint: EMPTY_RECOVERY_CHECKPOINT,
    partition: pull.partition,
    anchorModule: join(import.meta.dirname, "recovery-log/local-anchor.ts"),
    anchorPath: join(f.dir, "anchor.sqlite"),
  });
  const ready = (await hub.next()) as { url: string; publicKey: string };
  const key = createPublicKey({
    key: Buffer.from(ready.publicKey, "base64url"),
    ...spki,
  });
  async function ask(command: HubCommand): Promise<unknown> {
    hub.send(command);
    return await hub.next();
  }
  return {
    async post(path: string, body: string) {
      const signed = signedRequest(connector.privateKey, path, body);
      const reply = await sendRequest(new URL(ready.url), signed.message);
      verifyHubReply(
        reply,
        key,
        signed.nonce,
        reply.status === 200 ? "intake.accepted" : "error",
      );
      return reply.bytes.toString("utf8");
    },
    item: async (target: string) =>
      (await ask({ kind: "item", target })) as SourceItemView | null,
    /** The approval as an emitter would ask for it, so long after now. */
    approval: (afterMs: number) =>
      ask({
        kind: "approval",
        use: {
          partition: pull.partition,
          item: pull.target,
          headSha: pullFacts.headSha,
          baseSha: pullFacts.baseSha,
          baseRef: "main",
          requirementsDigest: null,
          nowMs: CLOCK_MS + afterMs,
        },
      }),
    read: (
      reviews: readonly string[] | undefined,
      coverage: "complete" | "partial",
      historyCoverage = coverage,
    ) =>
      ask({
        kind: "trusted-read",
        target: pull.target,
        read: {
          sourceUpdatedAtMs: CLOCK_MS,
          coverage,
          reads: [
            pullRead({
              observedAtMs: CLOCK_MS,
              ...(reviews
                ? {
                    approvalEvidence: {
                      ...approvedBy(reviews),
                      coverage: historyCoverage,
                    },
                  }
                : {}),
            }),
          ],
        },
      }),
    async stop() {
      hub.send({ kind: "stop" });
      await hub.exit();
    },
    [Symbol.asyncDispose]: hub[Symbol.asyncDispose],
  };
}

type Hub = Awaited<ReturnType<typeof startHub>>;

/** One poll in its own process, which keeps only its checkpoint. */
async function pollOnce(cwd: string, hub: Hub, setup: PollSetup) {
  await using poller = program(cwd, "private-repair-poller.ts", setup);
  for (;;) {
    const message = (await poller.next()) as
      | { path: string; body: string }
      | { result: PollResult; reads: (string | null)[] };
    if ("result" in message) {
      await poller.exit();
      return message;
    }
    poller.send(await hub.post(message.path, message.body));
  }
}

const observed = (
  prNumber: number,
  sourceRevision: number,
  reviews?: readonly string[],
) => ({
  ...pullFacts,
  prNumber,
  sourceRevision,
  observedAtMs: CLOCK_MS,
  ...(reviews ? { approvalEvidence: approvedBy(reviews) } : {}),
});

test("the installed poller and Hub settle a disputed approval and repair a recorded gap", async () => {
  await prepareProtocol();
  using f = fixture();
  f.db
    .query("UPDATE instance_root SET instance_id=?, manifest_digest=?")
    .run(INSTANCE_ID, MANIFEST_DIGEST);
  // The first report of a source adds its partition, here and in the log.
  f.db.exec("DELETE FROM partition_head WHERE p NOT IN ('directory','work')");
  await Promise.all(
    ["hub", "integration"].map((name) =>
      buildPackage(root, `packages/${name}`, join(f.dir, name)),
    ),
  );
  for (const file of FIXTURES)
    copyFileSync(join(import.meta.dirname, file), join(f.dir, file));
  const stale = { ok: false, code: "stale-evidence" };
  const other = '["pull",9]';
  const checkpointPath = "checkpoint";
  const ordinary = [
    { observations: [observed(7, 1, ["one", "two"])], gap: false },
    { observations: [observed(7, 2, ["one"])], gap: false },
    { observations: [observed(8, 1)], gap: true },
  ];
  // The connector says everything it dropped again, and then some.
  const resent = [
    ...ordinary,
    { observations: [observed(7, 3, ["one", "two"])], gap: false },
  ];
  {
    await using hub = await startHub(f);
    const first = await pollOnce(f.dir, hub, {
      checkpointPath,
      pages: ordinary,
      repair: false,
    });
    expect(first.result).toMatchObject({ status: "incomplete", openGaps: 1 });
    const again = await pollOnce(f.dir, hub, {
      checkpointPath,
      pages: resent,
      repair: false,
    });
    expect(again.reads).toEqual(["3"]);
    expect(again.result).toMatchObject({ status: "incomplete", openGaps: 1 });
    const disputed = {
      historyCoverage: "unknown",
      approval: { coverage: "unknown", expiresAtMs: null },
    };
    expect(await hub.item(pull.target)).toMatchObject(disputed);
    // Neither a partial read nor a whole one with a partial history settles it.
    for (const coverage of ["partial", "complete"] as const) {
      const read = await hub.read(["one"], coverage, "partial");
      expect(read).toMatchObject({ ok: true });
      expect(await hub.approval(0)).toEqual(stale);
    }
    await hub.stop();
  }
  // A restarted Hub keeps the dispute until a whole read settles it.
  await using hub = await startHub(f);
  expect(await hub.approval(0)).toEqual(stale);
  expect(await hub.read(["one"], "complete")).toMatchObject({ ok: true });
  expect(await hub.approval(599_999)).toMatchObject({
    ok: true,
    value: { decision: "approved", expiresAtMs: CLOCK_MS + 600_000 },
  });
  expect(await hub.approval(600_000)).toEqual(stale);
  expect(await hub.read(undefined, "partial")).toMatchObject({ ok: true });
  expect(await hub.approval(0)).toEqual(stale);

  // The source still lacks the page, then has it again.
  const repair = { checkpointPath, repair: true };
  const missed = await pollOnce(f.dir, hub, { ...repair, pages: resent });
  expect(missed.reads).toEqual(["2"]);
  expect(missed.result).toMatchObject({ status: "incomplete", openGaps: 1 });
  expect(missed.result.lastRepair).toBeUndefined();
  expect(await hub.item(other)).toBeNull();
  const whole = resent.map((page, at) =>
    at === 2
      ? { observations: [observed(8, 1), observed(9, 1)], gap: false }
      : page,
  );
  const repaired = await pollOnce(f.dir, hub, { ...repair, pages: whole });
  expect(repaired.reads).toEqual(["2"]);
  expect(repaired.result).toMatchObject({
    status: "complete",
    openGaps: 0,
    lastRepair: { repairedBy: "private-reader", method: "range-read" },
  });
  expect(await hub.item(other)).toMatchObject({ headSha: pullFacts.headSha });
  await hub.stop();
}, 30_000);
