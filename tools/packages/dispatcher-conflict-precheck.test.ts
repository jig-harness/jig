// Scope: real-dispatcher + real Hub + real HTTP bare git repository proof of
// part 1b of #5486: merge-tree precheck before launch, roundConflictGone with 0
// launches / 0 pushes / 0 tries, immediate review.respond handoff, tip
// conflict-gone standing wait, lost-answer replay, and older-Hub fallback.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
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
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import type { WorkResultRequest } from "@jig/protocol/contract";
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
const MINUTE = 60_000;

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

async function openPrecheckWorld(options?: {
  readonly dropFirstResult?: boolean;
}) {
  const workDir = mkdtempSync(join(tmpdir(), "jig-conflict-precheck-"));
  const forgeRoot = join(workDir, "forge");
  mkdirSync(forgeRoot);
  const forge = openForge(forgeRoot, REPO, TOKEN);
  const tokenFile = join(workDir, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

  // Base A has README.md ("Sample\n"). PR branch `topic` edits README.md.
  // main moves to B0 (conflicting README.md), then B1 (reverts README.md + adds BASE_ONLY.md).
  const headSha = forge.fork("topic", "pr version\n");
  const base0 = forge.commit("main", "conflicting base\n", "README.md");
  expect(forge.conflicts("topic", "main")).toBe(true);
  const base1 = forge.commit("main", "The sample.\n", "README.md");
  const base1Clean = forge.commit("main", "base only\n", "BASE_ONLY.md");
  expect(forge.conflicts("topic", "main")).toBe(false);
  void base1;

  forge.pulls.push({
    number: 7,
    draft: false,
    title: "Conflict PR",
    body: "",
    head: "topic",
    base: "main",
  });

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
        clock,
        log,
      },
      seats,
      runners,
      shutdown.signal,
    );
    return { hub, effects, slots, attempts, shutdown, events };
  }

  let current = makeHost(options?.dropFirstResult ?? false);
  let cursor: string | null = null;

  async function readConflict(
    tipSha: string,
    comparedSha: string,
    threads: Record<string, number> = {},
  ) {
    await on.read(threads, {
      ...readAtHead(headSha),
      headRef: {
        target: {
          oid: headSha,
          statusCheckRollup: {
            contexts: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      baseRefOid: comparedSha,
      baseRef: { target: { oid: tipSha, file: null } },
      potentialMergeCommit: null,
    });
  }

  const askFeed = () =>
    on.hub.hub.feedAsked(
      enrolled.hostId,
      true,
      false,
      enrolled.grantRevision,
      false,
      true,
    );

  async function offerAndTake() {
    askFeed();
    const offered = await on.hub.hub.offerRound({
      hostId: enrolled.hostId,
      boot: enrolledHost.state.current().incarnation,
      grantRevision: enrolled.grantRevision,
      workId: ROUND,
      offerId: randomBytes(16).toString("hex"),
      lifetimeMs: 60_000,
    });
    expect(offered).toMatchObject({ ok: true });
    const batch = await current.hub.feed(cursor, AbortSignal.timeout(10_000));
    cursor = batch.cursor;
    const event = batch.events.find((e) => e.kind === "work.offered");
    assert(event && event.kind === "work.offered", "expected work.offered");
    const taken = await current.attempts.take(event.payload);
    assert(
      typeof taken === "object" && taken !== null && "ended" in taken,
      "expected host to accept offer",
    );
    await taken.ended;
  }

  return {
    forge,
    headSha,
    base0,
    base1Clean,
    on,
    harness,
    workDir,
    readConflict,
    askFeed,
    offerAndTake,
    work: () => on.hub.hub.workItem(ROUND, [String(REPO_ID)]),
    restartHost() {
      current.shutdown.abort();
      current = makeHost(false);
    },
    async [Symbol.asyncDispose]() {
      current.shutdown.abort();
      forge.stop();
      await on[Symbol.asyncDispose]();
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

test("git.hasConflict checks real bare git merges (conflict, clean diverged, ancestor, and moved head)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-has-conflict-"));
  try {
    const forge = openForge(join(dir, "forge"), REPO, TOKEN);
    try {
      const head = forge.fork("topic", "pr change\n");
      const base0 = forge.commit("main", "base conflict\n", "README.md");
      const git = gitRepository(
        join(dir, "pub"),
        REPO,
        {
          committer: { name: "Jig", email: "jig@example.test" },
          forge: { api: `${forge.server}/api/v3`, git: forge.server },
        },
        () => TOKEN,
      );
      // Real conflict -> true
      await git.prepare("main", base0, "moved");
      expect(
        await git.hasConflict(
          "topic",
          head,
          base0,
          AbortSignal.timeout(10_000),
        ),
      ).toBe(true);

      // Base reverts conflict and adds unrelated file -> clean diverged -> false
      forge.commit("main", "The sample.\n", "README.md");
      const base1 = forge.commit("main", "other\n", "OTHER.md");
      await git.prepare("main", base1, "moved");
      expect(
        await git.hasConflict(
          "topic",
          head,
          base1,
          AbortSignal.timeout(10_000),
        ),
      ).toBe(false);

      // PR branch moved before fetch -> throws PublicationProblem (not false!)
      forge.commit("topic", "newer pr\n", "EXTRA.md");
      await expect(
        git.hasConflict("topic", head, base1, AbortSignal.timeout(10_000)),
      ).rejects.toThrow("The pull request's branch moved");
    } finally {
      forge.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("git.hasConflict finds a conflict that the branch's merge attributes hide, and one that only they make", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-has-conflict-"));
  const forge = openForge(join(dir, "forge"), REPO, TOKEN);
  try {
    const lines = Array.from({ length: 30 }, (_, at) => `line ${at}`);
    const having = (at: number, text: string) =>
      `${lines.with(at, text).join("\n")}\n`;
    forge.commit("main", having(0, "line 0"), "LIST.md");
    forge.fork("topic", "pr change\n");
    forge.commit("topic", "The sample.\n", "README.md");
    forge.commit("topic", having(2, "pr"), "LIST.md");
    const git = gitRepository(
      join(dir, "pub"),
      REPO,
      {
        committer: { name: "Jig", email: "jig@example.test" },
        forge: { api: `${forge.server}/api/v3`, git: forge.server },
      },
      () => TOKEN,
    );
    const look = async (attributes: string, base: string) => {
      const head = forge.commit("topic", attributes, ".gitattributes");
      await git.prepare("main", base, "moved");
      const signal = AbortSignal.timeout(10_000);
      return await git.hasConflict("topic", head, base, signal);
    };
    const apart = forge.commit("main", having(27, "base"), "LIST.md");
    expect(await look("LIST.md text\n", apart)).toBe(false);
    expect(await look("LIST.md -merge\n", apart)).toBe(true);
    const same = forge.commit("main", having(2, "base"), "LIST.md");
    expect(await look("LIST.md merge=union\n", same)).toBe(true);
  } finally {
    forge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Rows 9 & 10: real dispatcher precheck finds older-base conflict gone (0 launches, 0 pushes, 0 tries) and immediately queues review.respond", async () => {
  await using w = await openPrecheckWorld();
  await w.readConflict(w.base1Clean, w.base0, { "thread-1": 1 });
  w.askFeed();
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: {
      task: "conflict.resolve",
      baseSha: w.base1Clean,
      comparedBaseSha: w.base0,
    },
  });

  await w.offerAndTake();
  // Precheck found no conflict: 0 launches, 0 pushes, 0 conflict tries, review.respond queued immediately!
  expect(existsSync(w.harness.launchedFile)).toBe(false);
  expect(w.forge.pushes).toBe(0);
  expect(w.work()?.repair?.newest).toBeUndefined();
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: {
      task: "review.respond",
      points: [{ id: "thread-1", revision: 1 }],
    },
  });

  // Row 10: Without open threads, base moves B1 -> B2 -> B3 citing B0 start nothing.
  for (let i = 0; i < 3; i += 1) {
    const nextBase = w.forge.commit("main", `extra ${i}\n`, `EXTRA-${i}.md`);
    await w.readConflict(nextBase, w.base0, {});
    expect(w.work()?.repair?.decision).toEqual({ kind: "none" });
  }
  expect(w.forge.pushes).toBe(0);
  expect(existsSync(w.harness.launchedFile)).toBe(false);
});

test("Row 5 + Row 8 (real conflict launches): tip conflict gone waits 1h then hands off; real conflict launches agent", async () => {
  await using w = await openPrecheckWorld();
  // Tip CONFLICTING (base1Clean) when actual git merge is clean, no threads.
  await w.readConflict(w.base1Clean, w.base1Clean, {});
  await w.offerAndTake();
  expect(existsSync(w.harness.launchedFile)).toBe(false);
  expect(w.forge.pushes).toBe(0);
  expect(w.work()?.repair?.newest).toBeUndefined();
  expect(w.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "conflict-gone",
  });

  // Re-read records the standing wait, and 1 hour later it hands off to a person.
  await w.readConflict(w.base1Clean, w.base1Clean, {});
  w.on.scratch.advance(59 * MINUTE);
  await w.readConflict(w.base1Clean, w.base1Clean, {});
  expect(w.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "conflict-gone",
  });
  w.on.scratch.advance(MINUTE);
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "person",
    reason: "wait-expired",
    waitingFor: "conflict-gone",
  });

  // Row 8: Now base really conflicts with PR again (new commit on main editing README.md).
  const conflictingTip = w.forge.commit("main", "real conflict\n", "README.md");
  await w.readConflict(conflictingTip, w.base0, {});
  // New comparedBase B0 != base1Clean (which was cleared) -> conflict.resolve runs and LAUNCHES the stub harness!
  await w.offerAndTake();
  expect(existsSync(w.harness.launchedFile)).toBe(true);
});

test("lost HTTP answer on roundConflictGone replays cleanly after host restart with 0 launches and 0 tries", async () => {
  await using w = await openPrecheckWorld({ dropFirstResult: true });
  await w.readConflict(w.base1Clean, w.base0, { "thread-1": 1 });
  await w.offerAndTake();
  expect(existsSync(w.harness.launchedFile)).toBe(false);
  expect(w.forge.pushes).toBe(0);
  expect(w.work()?.repair?.newest).toBeUndefined();
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "review.respond" },
  });
  // Restart host and confirm state remains clean.
  w.restartHost();
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "review.respond" },
  });
});

test("older Hub (42-44) rejecting roundConflictGone receives olderForms fallback with roundComparisonMoved: true", async () => {
  const seen: WorkResultRequest["payload"][] = [];
  const send = hubResults(
    {
      signed: async (_path: string, { payload }: WorkResultRequest) => {
        seen.push(payload);
        if ("roundConflictGone" in payload)
          throw new HubRefusal("invalid-request", "unknown field");
      },
    } as unknown as Parameters<typeof hubResults>[0],
    () => ({}) as ReturnType<Parameters<typeof hubResults>[1]>,
  );
  await send({
    idempotencyKey: "end:conflict-gone:1",
    workId: ROUND,
    attempt: 1,
    leaseId: "a".repeat(32),
    resultKind: "terminal",
    outcome: "failed",
    roundConflictGone: true,
    evidenceRevision: 1,
    summary:
      "The base branch now merges into the pull request without conflicts",
    completedAtMs: 1_765_900_040_000,
  });
  expect(seen).toHaveLength(2);
  expect(seen[0]).toMatchObject({ roundConflictGone: true });
  expect("roundConflictGone" in (seen[1] ?? {})).toBe(false);
  expect(seen[1]).toMatchObject({ roundComparisonMoved: true });
});
