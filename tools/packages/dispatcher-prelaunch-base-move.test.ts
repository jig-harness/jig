// Scope: real-dispatcher (hostAttempts + hostEffects + createPublisher +
// checkConflictOffer + effectLedger + openForge) proof that pre-launch
// BASE_MOVED refusals (beforeSetup, beforeHandOver, lost answer, and host
// restart) spend no try and no idle strike and re-offer on the new base.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "bun:test";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { unshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { hostAttempts } from "../../packages/dispatcher/src/host/attempt.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";
import { openDisk } from "./dispatcher-loop-fixture.ts";
import { openForge } from "./first-run-forge.ts";
import { openHost, request, scope } from "./hub-enrollment-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  ISSUE,
  pullOnHub,
  REPO,
  ROUND,
  readAtHead,
} from "./hub-rounds-fixture.ts";

const TOKEN = "test-publisher-token";

function makeStubHarness(dir: string) {
  const launchedFile = join(dir, "launched.flag");
  const impl = join(dir, "stub-harness.ts");
  const script = join(dir, "stub-harness");
  const digest = `sha256:${"a".repeat(64)}`;
  writeFileSync(
    impl,
    `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[2] === "limits") {
  process.stdout.write(JSON.stringify({ state: "unknown" }) + "\\n");
  process.exit(0);
}
if (process.argv[2] === "verify") process.exit(0);
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  if (frame.kind === "harness.handshake") {
    process.stdout.write(JSON.stringify({
      kind: "harness.handshake",
      v: 1,
      id: "a".repeat(32),
      replyTo: frame.id,
      payload: {
        harnessDigest: ${JSON.stringify(digest)},
        protocolVersion: 1,
        supportedWorkflows: ["pickup", "review.respond", "ci.repair", "conflict.resolve", "followup.execute"],
        ready: true,
      },
    }) + "\\n");
  } else {
    writeFileSync(${JSON.stringify(launchedFile)}, frame.kind);
    process.exit(99);
  }
}
`,
  );
  writeFileSync(
    script,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-install ${JSON.stringify(impl)} "$@"\n`,
    { mode: 0o755 },
  );
  return { script, launchedFile };
}

function makeStubGh(dir: string, server: string) {
  const script = join(dir, "stub-gh");
  writeFileSync(
    script,
    `#!/bin/sh
for last; do :; done
case "$2 $last" in
  graphql*) echo '{"data":{"nodes":[]}}'; exit 0 ;;
  *) exec /usr/bin/curl -sf -H "Authorization: Bearer ${TOKEN}" "${server}/api/v3/$last" ;;
esac
`,
    { mode: 0o755 },
  );
  chmodSync(script, 0o755);
  return script;
}

async function openDispatcherWorld(options?: {
  readonly dropFirstResult?: boolean;
}) {
  const workDir = mkdtempSync(join(tmpdir(), "jig-prelaunch-base-move-"));
  const forgeRoot = join(workDir, "forge");
  mkdirSync(forgeRoot);
  const forge = openForge(forgeRoot, REPO, TOKEN);
  const tokenFile = join(workDir, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

  // Create conflicting PR #7 on branch `topic` against `main`.
  const headSha = forge.fork("topic", "pr version\n");
  const base1 = forge.commit("main", "base version 1\n", "README.md");
  forge.pulls.push({
    number: 7,
    draft: false,
    title: "Conflict PR",
    body: "",
    head: "topic",
    base: "main",
  });
  expect(forge.conflicts("topic", "main")).toBe(true);

  const on = await pullOnHub(ISSUE);
  const enrolledHost = openHost(on.scratch, on.hub, "dispatcher");
  const enrolled = await enrolledHost.join({
    ...request,
    scope: { ...scope, repositories: [REPO] },
    totalSlots: 1,
  });
  const stateDir = join(on.scratch.directory, "dispatcher");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const harness = makeStubHarness(workDir);
  const gh = makeStubGh(workDir, forge.server);
  const config = parseHostConfig({
    instance: enrolledHost.state.current().instanceId,
    state: stateDir,
    harness: {
      program: harness.script,
      manifestDigest: `sha256:${"a".repeat(64)}`,
      packageDigest: `sha256:${"a".repeat(64)}`,
    },
    repositories: { [REPO]: forge.clone },
    execution: {
      model: "claude-sonnet-5-5",
      procedure: "do-item",
      minutes: 5,
    },
    git: unshimmedGit(),
    gh,
  });
  writeFileSync(
    config.publisherFile,
    JSON.stringify({
      repositories: [REPO],
      tokenFile,
      server: forge.server,
      committer: { name: "Jig", email: "jig@example.test" },
    }),
    { mode: 0o600 },
  );

  const clock = {
    now: () => on.scratch.clock.now(),
    sleep: (ms: number, signal?: AbortSignal) =>
      sleep(Math.min(ms, 20), signal),
  };

  let droppedResults = 0;
  let beforeHandOverHook: (() => void) | undefined;
  let sharedEffects: ReturnType<typeof hostEffects> | undefined;
  function makeHost(dropFirstResult: boolean) {
    const rawHub = hostHub(enrolledHost.state, clock);
    const wrappedClient: typeof rawHub.client = dropFirstResult
      ? {
          ...rawHub.client,
          async signed(path, message, signer, check, signal) {
            const reply = await rawHub.client.signed(
              path,
              message,
              signer,
              check,
              signal,
            );
            if (path === "/v1/work/result" && droppedResults === 0) {
              droppedResults += 1;
              throw new HubRefusal(
                "hub-unreachable",
                "simulated lost HTTP answer",
              );
            }
            return reply;
          },
        }
      : rawHub.client;
    const hub = { ...rawHub, client: wrappedClient };
    const events: { event: string; details?: object }[] = [];
    const log = (event: string, details?: object): void => {
      events.push(details ? { event, details } : { event });
    };
    if (!sharedEffects) {
      sharedEffects = hostEffects(
        config,
        enrolled.hostId,
        hub,
        clock,
        log,
        clock.sleep,
      );
    }
    const effects = sharedEffects;
    const runners = openRunners({
      config,
      unitSignIn: { CLAUDE_CODE_OAUTH_TOKEN: "test-token" },
      forEvery: {},
      clock,
      log: () => undefined,
      changed: () => undefined,
    });
    const seats = openSeats(
      config,
      runners.isUsable,
      () => undefined,
      join(config.state, "turns.json"),
      runners.isUnread,
    );
    const slots = openSlots(
      join(config.state, "slots"),
      join(config.state, "slot.json"),
    );
    const shutdown = new AbortController();
    const attempts = hostAttempts(
      {
        config,
        hub,
        slots,
        ...effects,
        async conflictRefusal(offer, grant, signal, afterAdmission) {
          if (afterAdmission) beforeHandOverHook?.();
          return await effects.conflictRefusal?.(
            offer,
            grant,
            signal,
            afterAdmission,
          );
        },
        clock,
        log,
        disk: openDisk(),
      },
      seats,
      runners,
      shutdown.signal,
    );
    return { hub, effects, slots, attempts, shutdown, events };
  }

  let current = makeHost(options?.dropFirstResult ?? false);
  let cursor: string | null = null;

  async function readConflict(baseSha: string) {
    await on.read(
      {},
      {
        ...readAtHead(headSha),
        mergeable: "CONFLICTING",
        baseRefOid: baseSha,
        baseRef: { target: { oid: baseSha, file: null } },
      },
    );
  }

  async function offerAndFetch() {
    expect(on.due()).toEqual([ROUND]);
    expect(
      await on.hub.hub.offerRound({
        hostId: enrolled.hostId,
        boot: enrolled.incarnation,
        grantRevision: enrolled.grantRevision,
        workId: ROUND,
        offerId: randomBytes(16).toString("hex"),
        lifetimeMs: 60_000,
      }),
    ).toMatchObject({ ok: true });
    const batch = await current.hub.feed(cursor, current.shutdown.signal);
    cursor = batch.cursor;
    const found = batch.events.findLast(
      (event) => event.kind === "work.offered",
    );
    assert(found?.kind === "work.offered", "expected work.offered");
    return found.payload;
  }

  const work = () => on.hub.hub.workItem(ROUND, [String(REPO_ID)]);

  return {
    on,
    forge,
    headSha,
    base1,
    harness,
    get host() {
      return current;
    },
    get droppedResults() {
      return droppedResults;
    },
    onBeforeHandOver(hook: () => void) {
      beforeHandOverHook = hook;
    },
    restartHost(dropFirstResult = false) {
      current.shutdown.abort();
      current = makeHost(dropFirstResult);
      return current;
    },
    readConflict,
    offerAndFetch,
    work,
    advanceBase(file: string, content: string) {
      return forge.commit("main", content, file);
    },
    async [Symbol.asyncDispose]() {
      current.shutdown.abort();
      forge.stop();
      await on[Symbol.asyncDispose]();
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

test("real dispatcher: beforeSetup BASE_MOVED refusal spends no try, pushes nothing, and re-offers on the new base", async () => {
  await using w = await openDispatcherWorld();
  await w.readConflict(w.base1);
  const offer = await w.offerAndFetch();

  // Base moves on the remote before checkConflictOffer runs in beforeSetup.
  const base2 = w.advanceBase("BASE_ONLY.md", "base version 2\n");

  const taken = await w.host.attempts.take(offer);
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected taken attempt, got ${JSON.stringify(taken)}`,
  );
  await taken.ended;

  expect(w.forge.pushes).toBe(0);
  expect(w.forge.head("topic")).toBe(w.headSha);
  expect(await Bun.file(w.harness.launchedFile).exists()).toBe(false);

  // While the Hub still reads base1, it holds back via comparison-refused and
  // has spent 0 tries.
  await w.readConflict(w.base1);
  expect(w.on.due()).toEqual([]);
  expect(w.work()).toMatchObject({
    attempt: { terminal: "failed", releasedBeforeStart: true },
    repair: { decision: { kind: "wait", reason: "comparison-refused" } },
  });
  expect(w.work()?.repair?.newest).toBeUndefined();

  // Once the Hub reads base2, it offers the conflict round again against base2.
  await w.readConflict(base2);
  expect(w.on.due()).toEqual([ROUND]);
  expect(w.work()?.repair).toMatchObject({
    decision: {
      kind: "round",
      round: { task: "conflict.resolve", headSha: w.headSha, baseSha: base2 },
    },
  });
  expect(w.work()?.repair?.newest).toBeUndefined();
}, 30_000);

test("real dispatcher: beforeHandOver BASE_MOVED refusal burns the unused launch admission and spends no try", async () => {
  await using w = await openDispatcherWorld();
  await w.readConflict(w.base1);
  const offer = await w.offerAndFetch();

  // Pass beforeSetup, let the real effectLedger reserve and admit the launch,
  // then move main right before beforeHandOver checks checkConflictOffer.
  let handOverChecks = 0;
  let base2 = "";
  w.onBeforeHandOver(() => {
    handOverChecks += 1;
    base2 = w.advanceBase("HANDOVER_MOVE.md", "moved before handover\n");
  });

  const taken = await w.host.attempts.take(offer);
  assert(
    typeof taken === "object" && "ended" in taken,
    `expected taken attempt, got ${JSON.stringify(taken)}`,
  );
  await taken.ended;

  expect(handOverChecks).toBe(1);
  expect(base2).not.toBe("");
  expect(w.forge.pushes).toBe(0);
  expect(await Bun.file(w.harness.launchedFile).exists()).toBe(false);

  // Launch admission was burned as confirmed-absent (unusedAdmission: true),
  // so the Hub counts 0 tries and re-offers against base2.
  await w.readConflict(base2);
  expect(w.on.due()).toEqual([ROUND]);
  expect(w.work()).toMatchObject({
    attempt: { terminal: "failed", releasedBeforeStart: true },
    repair: {
      decision: {
        kind: "round",
        round: { task: "conflict.resolve", headSha: w.headSha, baseSha: base2 },
      },
    },
  });
  expect(w.work()?.repair?.newest).toBeUndefined();
}, 30_000);

test("real dispatcher: lost work.result answer and host restart in between spend no try and re-offer on the new base", async () => {
  // 1. Lost HTTP answer on work.result: real publisher retries under the same
  // idempotencyKey and replays cleanly with 0 tries spent.
  await using w = await openDispatcherWorld({ dropFirstResult: true });
  await w.readConflict(w.base1);
  const offer1 = await w.offerAndFetch();
  const base2 = w.advanceBase("LOST_ANSWER.md", "base 2\n");

  const taken1 = await w.host.attempts.take(offer1);
  assert(
    typeof taken1 === "object" && "ended" in taken1,
    `expected taken attempt, got ${JSON.stringify(taken1)}`,
  );
  await taken1.ended;

  expect(w.droppedResults).toBe(1);
  await w.readConflict(base2);
  expect(w.on.due()).toEqual([ROUND]);
  expect(w.work()?.attempt?.releasedBeforeStart).toBe(true);
  expect(w.work()?.repair?.newest).toBeUndefined();

  // 2. Host crash & restart between claim/refusal and lease release:
  // Hub receives the refusal, host dies with slot in `granted`, restarted host
  // recovers by releasing with refused-before-launch, Hub still spends 0 tries
  // and offers against base3.
  const offer2 = await w.offerAndFetch();
  const base3 = w.advanceBase("HOST_RESTART.md", "base 3\n");
  const slot = w.host.slots.open();
  const claimKey = `claim:${randomBytes(16).toString("hex")}`;
  const grant = await w.host.attempts.askClaim(slot, offer2, {
    idempotencyKey: claimKey,
    offerId: offer2.offerId,
    workId: offer2.workId,
    expectedEvidenceRevision: offer2.evidenceRevision,
    evaluationGeneration: offer2.evaluationGeneration,
    grantRevision: offer2.grantRevision,
  });
  assert(typeof grant === "object", `claim failed: ${String(grant)}`);

  // Run the real conflictRefusal check (sends work.result with BASE_MOVED),
  // then simulate an immediate host crash before lease.release.
  const refuse = await w.host.effects.conflictRefusal?.(
    offer2,
    grant,
    w.host.shutdown.signal,
    false,
  );
  assert(refuse, "expected pre-launch BASE_MOVED refusal");
  await refuse();

  const restarted = w.restartHost(false);
  const heldSlots = restarted.slots.held();
  expect(heldSlots).toHaveLength(1);
  const [recoveredSlot] = heldSlots;
  assert(recoveredSlot);
  const held = recoveredSlot.read();
  assert(held?.phase === "granted");
  await restarted.attempts.release(
    recoveredSlot,
    held.offer,
    held.grant,
    "refused-before-launch",
    false,
  );
  expect(restarted.slots.held()).toEqual([]);

  await w.readConflict(base3);
  expect(w.on.due()).toEqual([ROUND]);
  expect(w.work()).toMatchObject({
    attempt: { terminal: "failed", releasedBeforeStart: true },
    repair: {
      decision: {
        kind: "round",
        round: { task: "conflict.resolve", headSha: w.headSha, baseSha: base3 },
      },
    },
  });
  expect(w.work()?.repair?.newest).toBeUndefined();
}, 30_000);
