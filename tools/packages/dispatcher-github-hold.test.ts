// Scope: verifies that the host's pre-launch GitHub issue read refuses held
// issues using the shared hold-label rules without extra GitHub
// requests, without spending an attempt, and leaving the issue ready to be
// offered when the hold ends.
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  hostAttempts,
  type LaunchLedger,
} from "../../packages/dispatcher/src/host/attempt.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import {
  IssueIneligible,
  readOpenIssue,
} from "../../packages/dispatcher/src/host/issue.ts";
import {
  ProgramFailed,
  ToolFailed,
} from "../../packages/dispatcher/src/host/process.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";
import {
  issueReads,
  readBaseHoldLabels,
} from "../../packages/dispatcher/src/host/workspace.ts";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
import { issueWork } from "../../packages/hub/src/program/issue-offers.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  DEFAULT_HOLD_LABELS,
  parseHoldLabels,
} from "../../packages/protocol/src/hold-labels.ts";
import { unshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { git } from "../plugin/artifact.ts";
import { openDisk } from "./dispatcher-loop-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
} from "./hub-enrollment-fixture.ts";
import { feedOf, OFFER_MS, REPO, SCOPE } from "./hub-offers-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "jig-gh-hold-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const GITHUB_FORGE = "github.com";
const REPO_ID = "1001";
const WORK_ID = `issue:${GITHUB_FORGE}:${REPO_ID}:12`;
const PARTITION = trackerPartition(GITHUB_FORGE);

/** A response of the scripted gh that fails, as gh does: what it printed
 * (the answer's headers with `--include`) and its error output. */
const GH_FAILS = "ghFails";
type GhFailure = { readonly stdout: string; readonly stderr: string };
const isGhFailure = (value: unknown): value is GhFailure =>
  typeof value === "object" && value !== null && "stderr" in value;
const ghFailing = (stderr: string, stdout = ""): Record<string, unknown> => ({
  [GH_FAILS]: { stdout, stderr },
});

const baseIssue = {
  number: 12,
  state: "open",
  title: "Fix bug",
  body: "Details",
  repository_url: `https://api.forge.example/repos/${REPO}`,
  labels: [{ name: "ready-for-hub" }],
  assignee: null,
  assignees: [],
};

function makeScript(name: string, body: string) {
  const file = join(scratch, `${name}-${crypto.randomUUID()}`);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function readWith(
  edit: Record<string, unknown>,
  holdLabels?: readonly string[],
) {
  const file = join(scratch, `issue-${crypto.randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ ...baseIssue, ...edit }));
  const gh = makeScript("gh", `exec cat '${file}'`);
  return readOpenIssue(
    gh,
    REPO,
    "12",
    { signal: new AbortController().signal, timeoutMs: 5_000 },
    holdLabels,
  );
}

function makeClone(
  name: string,
  files: Readonly<Record<string, string>>,
  symlinkConfig = false,
) {
  const dir = join(scratch, `${name}-${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  const run = (...args: string[]) => git(dir, args).trim();
  run("init", "-q");
  run("config", "user.name", "Jig");
  run("config", "user.email", "jig@example");
  writeFileSync(join(dir, "README.md"), "sample\n");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  if (symlinkConfig) {
    mkdirSync(join(dir, ".config"), { recursive: true });
    symlinkSync("../README.md", join(dir, ".config/jig.yaml"));
  }
  run("add", ".");
  run("commit", "-qm", "base");
  return { dir, sha: run("rev-parse", "HEAD") };
}

function makeStubHarness(dir: string, packageDigest: string) {
  const impl = join(dir, "stub-harness.ts");
  const bin = join(dir, "stub-harness");
  writeFileSync(
    impl,
    `import { createInterface } from "node:readline";
const DIGEST = ${JSON.stringify(packageDigest)};
if (process.argv[2] === "limits") {
  process.stdout.write(JSON.stringify({ state: "unknown" }) + "\\n");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
let order;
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
        harnessDigest: DIGEST,
        protocolVersion: 1,
        supportedWorkflows: ["pickup"],
        ready: true,
      },
    }) + "\\n");
  } else if (frame.kind === "pickup.execute") {
    // Ask once what the issue says now, as a worker does before it proposes.
    order = frame;
    process.stdout.write(JSON.stringify({
      kind: "worker.evidence.refresh",
      v: 1,
      id: "e".repeat(32),
      payload: {
        workId: frame.payload.workId,
        attempt: frame.payload.attempt,
        knownEvidenceRevision: 1,
      },
    }) + "\\n");
  } else if (order) {
    process.stdout.write(JSON.stringify({
      kind: "worker.refused",
      v: 1,
      id: "f".repeat(32),
      replyTo: order.id,
      payload: {
        workId: order.payload.workId,
        attempt: order.payload.attempt,
        code: "outside-scope",
        reason: "stub-ran: " + frame.kind,
      },
    }) + "\\n");
    break;
  }
}
`,
    { mode: 0o644 },
  );
  writeFileSync(
    bin,
    `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${impl}" "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe("shared hold-label policy", () => {
  test("matches Hub readiness policy on defaults, configured holds, and malformed values", () => {
    expect(parseHoldLabels(null)).toEqual(DEFAULT_HOLD_LABELS);
    expect(parseHoldLabels("")).toEqual(DEFAULT_HOLD_LABELS);
    const yaml =
      "ci:\n  hold_label: 'checks:held'\ndispatch:\n  labels:\n    enabled: true\n    prefix: 'ops:'\n";
    expect(parseHoldLabels(yaml)).toEqual([
      "jig:hold",
      "ops:hold",
      "checks:held",
    ]);
    const readiness = readReadiness(
      {
        state: "OPEN",
        headRefOid: "a".repeat(40),
        baseRefOid: "b".repeat(40),
        headRefName: "jig/12",
        headRepository: { databaseId: 1 },
        headRef: { target: { oid: "a".repeat(40), statusCheckRollup: null } },
        reviewThreads: {
          totalCount: 0,
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
        latestOpinionatedReviews: {
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      },
      {
        __typename: "Blob",
        oid: "c".repeat(40),
        text: yaml,
        isTruncated: false,
      },
    );
    expect(readiness.policy?.holdLabels).toEqual(parseHoldLabels(yaml));
    expect(
      parseHoldLabels("dispatch:\n  labels:\n    enabled: 'true'\n"),
    ).toBeUndefined();
    expect(
      parseHoldLabels(
        "dispatch:\n  labels:\n    enabled: true\n    prefix: 'ops,a:'\n",
      ),
    ).toBeUndefined();
    expect(parseHoldLabels("ci:\n  hold_label: ''\n")).toBeUndefined();
  });

  test("reads hold labels from the base commit in the local clone and fails closed on bad config", async () => {
    const signal = new AbortController().signal;
    const withoutConfig = makeClone("no-cfg", {});
    expect(
      await readBaseHoldLabels(
        "git",
        withoutConfig.dir,
        withoutConfig.sha,
        signal,
      ),
    ).toEqual(["jig:hold", "ci:hold"]);

    const configured = makeClone("cfg", {
      ".config/jig.yaml":
        "ci:\n  hold_label: 'checks:held'\ndispatch:\n  labels:\n    enabled: true\n    prefix: 'ops:'\n",
    });
    expect(
      await readBaseHoldLabels("git", configured.dir, configured.sha, signal),
    ).toEqual(["jig:hold", "ops:hold", "checks:held"]);

    const linked = makeClone("symlink", {}, true);
    await expect(
      readBaseHoldLabels("git", linked.dir, linked.sha, signal),
    ).rejects.toThrow(ProgramFailed);

    const invalid = makeClone("bad-yaml", {
      ".config/jig.yaml": "dispatch:\n  labels:\n    enabled: 'yes'\n",
    });
    await expect(
      readBaseHoldLabels("git", invalid.dir, invalid.sha, signal),
    ).rejects.toThrow(ProgramFailed);
  });
});

describe("GitHub pre-launch issue read", () => {
  test.each<
    [string, Record<string, unknown>, readonly string[] | undefined, string]
  >([
    [
      "jig:hold",
      { labels: [{ name: "ready-for-hub" }, { name: "jig:hold" }] },
      undefined,
      "jig:hold",
    ],
    [
      "ci:hold",
      { labels: [{ name: "ready-for-hub" }, { name: "ci:hold" }] },
      undefined,
      "ci:hold",
    ],
    [
      "configured dispatch hold",
      { labels: [{ name: "ready-for-hub" }, { name: "ops:hold" }] },
      ["jig:hold", "ops:hold", "checks:held"],
      "ops:hold",
    ],
    [
      "configured CI hold in another case",
      { labels: [{ name: "ready-for-hub" }, { name: "Checks:Held" }] },
      ["jig:hold", "ops:hold", "checks:held"],
      "Checks:Held",
    ],
  ])(
    "refuses an issue carrying %s with IssueIneligible",
    async (_case, edit, holds, expected) => {
      const result = readWith(edit, holds);
      await expect(result).rejects.toBeInstanceOf(IssueIneligible);
      await expect(result).rejects.toThrow(expected);
    },
  );

  test.each<[string, Record<string, unknown>]>([
    ["its one assignee", { assignees: [{ login: "alice" }] }],
    ["two assignees", { assignees: [{ login: "alice" }, { login: "bob" }] }],
    [
      "a label the repository does not hold on",
      { labels: [{ name: "ops:hold" }, { name: "holder" }] },
    ],
  ])("may start on an open issue with %s", async (_case, edit) => {
    expect(await readWith(edit)).toMatchObject({ state: "open" });
  });

  test("takes an answer without labels for no answer", async () => {
    await expect(readWith({ labels: undefined })).rejects.toBeInstanceOf(
      ToolFailed,
    );
  });

  test("a pre-launch read enforces limits.timeoutMs across queued clone access", async () => {
    const repo = makeClone("slow-clone", {});
    const slowGit = makeScript("slow-git", "sleep 2");
    const file = join(scratch, `issue-${crypto.randomUUID()}.json`);
    writeFileSync(file, JSON.stringify(baseIssue));
    const gh = makeScript("gh", `exec cat '${file}'`);
    const controller = new AbortController();
    const holdTurn = readBaseHoldLabels(
      slowGit,
      repo.dir,
      repo.sha,
      controller.signal,
      5_000,
    ).catch(() => undefined);
    const started = performance.now();
    await expect(
      issueReads({ gh, git: slowGit, repositories: { [REPO]: repo.dir } })(
        REPO,
        { itemId: "12", baseSha: repo.sha },
        { signal: new AbortController().signal, timeoutMs: 150 },
      ),
    ).rejects.toBeInstanceOf(ToolFailed);
    expect(performance.now() - started).toBeLessThan(1_000);
    controller.abort();
    await holdTurn;
  });
});

test("asks git once for the holds of a base commit, and not at all once the agent runs", async () => {
  const repo = makeClone("asked-once", {});
  const asked = join(scratch, "git-calls");
  writeFileSync(asked, "");
  const file = join(scratch, `issue-${crypto.randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(baseIssue));
  const read = issueReads({
    gh: makeScript("gh", `exec cat '${file}'`),
    git: makeScript("git", `echo x >> '${asked}'\nexec git "$@"`),
    repositories: { [REPO]: repo.dir },
  });
  const target = { itemId: "12", baseSha: repo.sha };
  const limits = { signal: new AbortController().signal, timeoutMs: 5_000 };
  await read(REPO, target, limits);
  const once = readFileSync(asked, "utf8");
  expect(once).not.toBe("");
  await read(REPO, target, limits);
  writeFileSync(file, JSON.stringify({ ...baseIssue, labels: ["jig:hold"] }));
  await expect(read(REPO, target, limits)).rejects.toThrow("jig:hold");
  await read(REPO, target, limits, true);
  expect(readFileSync(asked, "utf8")).toBe(once);
});

describe("GitHub pickup refusal lifecycle with real Hub storage", () => {
  async function openHostWorld(
    files: Readonly<Record<string, string>>,
    responses: readonly Record<string, unknown>[],
  ) {
    const hubScratch = enrollmentScratch();
    const { dir: cloneDir, sha: baseSha } = makeClone("pickup-repo", files);
    const hub = await openHub(hubScratch, INSTANCE_ID, {
      repositories: [{ repositoryId: REPO_ID, repoId: REPO }],
    });
    expect((await hub.hub.addPartition(PARTITION)).ok).toBe(true);
    const own = issueWork(GITHUB_FORGE, REPO_ID, "12");
    const observed = await hub.hub.recordTrustedRead({
      captured: hub.hub.captureSourceTarget(own.source),
      sourceUpdatedAtMs: hubScratch.clock.now(),
      coverage: "complete",
      reads: [
        {
          kind: "tracker",
          verifiedRepositoryId: REPO_ID,
          observation: {
            sourceInstanceId: GITHUB_FORGE,
            namespace: REPO_ID,
            itemId: "12",
            observedAtMs: hubScratch.clock.now(),
            state: "open",
            title: "Fix bug",
            issueLabels: ["ready-for-hub"],
          },
        },
      ],
    });
    expect(observed.ok).toBe(true);
    const position = hub.hub.nextSourceInvalidation(PARTITION);
    if (!position) throw new Error("expected source invalidation");
    expect((await hub.hub.applySourceInvalidation(position)).ok).toBe(true);
    expect(
      (
        await hub.hub.confirmSourceInvalidation(
          position,
          hubScratch.clock.now(),
        )
      ).ok,
    ).toBe(true);

    const host = openHost(hubScratch, hub);
    await host.join({ ...request, scope: SCOPE });
    const feed = feedOf(host, hub, hubScratch);

    const workDir = join(scratch, `host-${crypto.randomUUID()}`);
    const stateDir = join(workDir, "state");
    const harnessDir = join(workDir, "harness");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(harnessDir, { recursive: true });
    const harnessDigest = `sha256:${"a".repeat(64)}`;
    const harnessBin = makeStubHarness(harnessDir, harnessDigest);
    const signInFile = join(workDir, "claude.token");
    writeFileSync(signInFile, "CLAUDE_CODE_OAUTH_TOKEN=stub-token\n", {
      mode: 0o600,
    });

    const queueDir = join(workDir, "gh-queue");
    mkdirSync(queueDir, { recursive: true });
    const countFile = join(workDir, "gh-calls");
    writeFileSync(countFile, "0");
    responses.forEach((resp, idx) => {
      const failed = resp[GH_FAILS];
      if (isGhFailure(failed)) {
        writeFileSync(join(queueDir, `${idx}.json`), failed.stdout);
        writeFileSync(join(queueDir, `${idx}.err`), failed.stderr);
      } else writeFileSync(join(queueDir, `${idx}.json`), JSON.stringify(resp));
    });
    const ghBin = makeScript(
      "gh-seq",
      `n=$(cat '${countFile}')
echo $((n + 1)) > '${countFile}'
if [ ! -f '${queueDir}/'$n'.json' ]; then n=${Math.max(0, responses.length - 1)}; fi
f='${queueDir}/'$n'.json'
if [ -f '${queueDir}/'$n'.err' ]; then cat "$f"; cat '${queueDir}/'$n'.err' >&2; exit 1; fi
exec cat "$f"`,
    );

    const config = parseHostConfig({
      instance: "test-hub",
      state: stateDir,
      harness: {
        program: harnessBin,
        manifestDigest: harnessDigest,
        packageDigest: harnessDigest,
      },
      repositories: { [REPO]: cloneDir },
      runners: [
        {
          name: "claude",
          kind: "claude",
          model: "claude-sonnet-5-5",
          procedure: "do-item",
          minutes: 15,
          slots: 1,
          signIn: signInFile,
        },
      ],
      git: unshimmedGit() ?? "/usr/bin/git",
      gh: ghBin,
    });
    const clock = { now: () => hubScratch.clock.now(), sleep };
    const events: { event: string; details?: Record<string, unknown> }[] = [];
    const log = (event: string, details?: object) => {
      events.push({
        event,
        ...(details ? { details: details as Record<string, unknown> } : {}),
      });
    };
    const hubClient = hostHub(host.state, clock);
    /** Told once the next renewal's answer has been acted on. */
    let renewalHeard: (() => void) | undefined;
    const hostHubClient: typeof hubClient = {
      ...hubClient,
      async renew(grant) {
        try {
          return await hubClient.renew(grant);
        } finally {
          const heard = renewalHeard;
          renewalHeard = undefined;
          if (heard) setImmediate(heard);
        }
      },
    };
    /** Runs while the host reports the agent's end, before the Hub answers. */
    let exiting: (() => Promise<void>) | undefined;
    const slots = openSlots(
      join(stateDir, "slots"),
      join(stateDir, "slot.json"),
    );
    const shutdown = new AbortController().signal;
    const runners = openRunners({
      config,
      unitSignIn: { STUB_DIGEST: harnessDigest },
      forEvery: { STUB_DIGEST: harnessDigest },
      clock,
      log,
      changed: () => undefined,
    });
    const seats = openSeats(
      config,
      runners.isUsable,
      () => undefined,
      join(stateDir, "turns.json"),
      runners.isUnread,
    );
    let launches = 0;
    const ledger: LaunchLedger = {
      async perform(_lease, _effect, handOver, beforeHandOver, beforeReserve) {
        await beforeReserve?.();
        await beforeHandOver?.();
        launches += 1;
        const result = await handOver();
        return "applied" in result
          ? { state: "running" }
          : { state: "refused" };
      },
      async exited() {
        await exiting?.();
        return {};
      },
      async recover() {
        return {};
      },
    };
    let finished = 0;
    const answers: unknown[] = [];
    const attempts = hostAttempts(
      {
        config,
        hub: hostHubClient,
        slots,
        disk: openDisk(),
        ledger,
        ownIssues: async () => new Set(),
        async finish({ answer }) {
          finished += 1;
          answers.push(answer);
        },
        clock,
        log,
      },
      seats,
      runners,
      shutdown,
    );

    const offerWork = async () => {
      const { hostId, incarnation: boot, grantRevision } = host.state.current();
      const offerId = randomBytes(16).toString("hex");
      const decision = await hub.hub.offerWork({
        ...own.work,
        repo: REPO,
        actionKind: "pickup",
        offerId,
        hostId,
        boot,
        grantRevision,
        evidenceRevision: 1,
        lifetimeMs: OFFER_MS,
        inputs: [position],
        offered: {
          targetKind: "pickup",
          itemId: "12",
          baseSha,
          baseBranch: "main",
        },
      });
      return { decision, offerId };
    };

    const nextOffer = async () => {
      const { decision, offerId } = await offerWork();
      expect(decision).toMatchObject({ ok: true });
      const batch = await feed.poll(null);
      const found = batch.events.find(
        (e) => e.kind === "work.offered" && e.payload.offerId === offerId,
      );
      if (found?.kind !== "work.offered")
        throw new Error("expected work.offered");
      return found.payload;
    };

    const ghCalls = () => Number(readFileSync(countFile, "utf8").trim());
    const remainingOf = () => {
      using db = new Database(hub.config.databasePath, { readonly: true });
      return (
        db
          .query(
            "SELECT remaining FROM work_order WHERE p='work' AND work_id=?",
          )
          .get(WORK_ID) as { remaining: number } | null
      )?.remaining;
    };
    const terminalsOf = () => {
      using db = new Database(hub.config.databasePath, { readonly: true });
      return (
        db
          .query(
            "SELECT terminal FROM attempt WHERE p='work' AND work_id=? ORDER BY attempt_no",
          )
          .all(WORK_ID) as { terminal: string | null }[]
      ).map((row) => row.terminal);
    };

    return {
      hub,
      hubScratch,
      host,
      baseSha,
      attempts,
      events,
      offerWork,
      nextOffer,
      ghCalls,
      remainingOf,
      terminalsOf,
      launches: () => launches,
      finished: () => finished,
      whileExiting(run: () => Promise<void>) {
        exiting = run;
      },
      /** Resolves once the next renewal's answer has been acted on. */
      renewal() {
        const { promise, resolve } = Promise.withResolvers<void>();
        renewalHeard = resolve;
        return promise;
      },
      answers,
      async [Symbol.asyncDispose]() {
        await hub[Symbol.asyncDispose]();
        hubScratch[Symbol.dispose]();
      },
    };
  }

  test("refuses a held issue before claiming with one GitHub read, spending no attempt", async () => {
    const jigYaml =
      "ci:\n  hold_label: 'checks:held'\ndispatch:\n  labels:\n    enabled: true\n    prefix: 'ops:'\n";
    await using world = await openHostWorld({ ".config/jig.yaml": jigYaml }, [
      {
        ...baseIssue,
        labels: [{ name: "ready-for-hub" }, { name: "ops:hold" }],
      },
      baseIssue,
    ]);
    const offer1 = await world.nextOffer();
    const taken1 = await world.attempts.take(offer1);
    // The host declines before claiming; a changed issue ends the decline.
    expect(taken1).toEqual({ reason: "policy-refused", legacy: "refused" });
    expect(world.ghCalls()).toBe(1);
    expect(world.launches()).toBe(0);
    expect(world.events).toContainEqual(
      expect.objectContaining({
        event: "not-claimed",
        details: expect.objectContaining({
          reason: expect.stringContaining("ops:hold"),
        }),
      }),
    );
    expect(world.remainingOf()).toBe(1);
    expect(world.terminalsOf()).toEqual([]);

    // Once the un-claimed offer expires and the hold ends, the next offer launches.
    world.hubScratch.advance(OFFER_MS + 1_000);
    const offer2 = await world.nextOffer();
    const taken2 = await world.attempts.take(offer2);
    expect(typeof taken2).toBe("object");
    if (typeof taken2 === "object" && "ended" in taken2) await taken2.ended;
    expect(world.launches()).toBe(1);
    expect(world.finished()).toBe(1);
  });

  test.each<[string, Record<string, unknown>, string]>([
    [
      "a configured hold label added after claim",
      {
        ...baseIssue,
        labels: [{ name: "ready-for-hub" }, { name: "ops:hold" }],
      },
      "ops:hold",
    ],
    [
      "a configured CI hold label added after claim",
      {
        ...baseIssue,
        labels: [{ name: "ready-for-hub" }, { name: "checks:held" }],
      },
      "checks:held",
    ],
  ])(
    "refuses %s before launch, spends no attempt, releases cleanly, and allows re-offer when cleared",
    async (_label, heldIssue, expectedReason) => {
      const jigYaml =
        "ci:\n  hold_label: 'checks:held'\ndispatch:\n  labels:\n    enabled: true\n    prefix: 'ops:'\n";
      await using world = await openHostWorld({ ".config/jig.yaml": jigYaml }, [
        // 1st gh call (wishOf): unheld, unassigned -> claim succeeds.
        baseIssue,
        // 2nd gh call (pre-launch read in pickup().read): held / assigned -> refuses.
        heldIssue,
        // 3rd & 4th gh calls (next offer after hold ends): unheld -> launches.
        baseIssue,
        baseIssue,
      ]);
      const offer1 = await world.nextOffer();
      const taken1 = await world.attempts.take(offer1);
      expect({ taken1: typeof taken1, events: world.events }).toMatchObject({
        taken1: "object",
      });
      if (typeof taken1 === "object" && "ended" in taken1) await taken1.ended;

      // Exactly 2 gh calls (wishOf + pre-launch read): zero extra GitHub requests.
      expect(world.ghCalls()).toBe(2);
      expect(world.launches()).toBe(0);
      expect(world.events).toContainEqual(
        expect.objectContaining({
          event: "not-started",
          details: expect.objectContaining({
            reason: expect.stringContaining(expectedReason),
          }),
        }),
      );
      expect(world.events).toContainEqual(
        expect.objectContaining({
          event: "released",
          details: expect.objectContaining({ reason: "source-ineligible" }),
        }),
      );

      // The attempt budget was NOT spent and targets were freed, so the issue
      // can be offered again right away once the hold ends.
      expect(world.remainingOf()).toBe(1);
      expect(world.terminalsOf()).toEqual(["released:source-ineligible"]);

      const offer2 = await world.nextOffer();
      const taken2 = await world.attempts.take(offer2);
      expect(typeof taken2).toBe("object");
      if (typeof taken2 === "object" && "ended" in taken2) await taken2.ended;
      expect(world.launches()).toBe(1);
      expect(world.finished()).toBe(1);
    },
  );

  test("starts on an assigned issue, and lets the agent finish when a hold comes while it runs", async () => {
    const assigned = {
      ...baseIssue,
      assignee: { login: "alice" },
      assignees: [{ login: "alice" }, { login: "bob" }],
    };
    await using world = await openHostWorld({}, [
      assigned,
      assigned,
      { ...assigned, labels: [{ name: "jig:hold" }] },
    ]);
    const taken = await world.attempts.take(await world.nextOffer());
    expect({ taken: typeof taken, events: world.events }).toMatchObject({
      taken: "object",
    });
    if (typeof taken === "object" && "ended" in taken) await taken.ended;
    expect(world.launches()).toBe(1);
    expect(world.ghCalls()).toBe(3);
    // The Hub acts on the hold. The read for the running agent still answers.
    expect(JSON.stringify(world.answers)).toContain("worker.evidence.updated");
    expect(world.terminalsOf()).toEqual(["released:completed"]);
  });

  test("an agent that ended keeps its result while its end waits for a Hub that was away past its lease", async () => {
    await using world = await openHostWorld({}, [baseIssue, baseIssue]);
    let taken: Awaited<ReturnType<typeof world.attempts.take>> | undefined;
    world.whileExiting(async () => {
      // The Hub is away for ten minutes as the agent ends. The lease is asked
      // about again before the report of the end gets its answer.
      world.hubScratch.advance(10 * 60_000);
      if (typeof taken !== "object" || !("renewNow" in taken))
        throw new Error("expected a taken attempt");
      const renewed = world.renewal();
      taken.renewNow();
      await renewed;
    });
    taken = await world.attempts.take(await world.nextOffer());
    expect(typeof taken).toBe("object");
    if (typeof taken === "object" && "ended" in taken) await taken.ended;
    expect(world.launches()).toBe(1);
    expect(world.events).not.toContainEqual(
      expect.objectContaining({ event: "stopping" }),
    );
    expect(world.finished()).toBe(1);
    // The stub's answer is handed on as it came.
    expect(world.answers).toMatchObject([
      { reason: "stub-ran: worker.evidence.updated" },
    ]);
    expect(world.terminalsOf()).toEqual(["released:completed"]);
  });

  test("a broken workspace setup still releases with refused-before-launch and spends the attempt", async () => {
    await using world = await openHostWorld(
      { ".config/jig.yaml": "workspace:\n  setup:\n    - exit 4\n" },
      [baseIssue, baseIssue],
    );
    const offer1 = await world.nextOffer();
    const taken1 = await world.attempts.take(offer1);
    expect(typeof taken1).toBe("object");
    if (typeof taken1 === "object" && "ended" in taken1) await taken1.ended;

    expect(world.launches()).toBe(0);
    expect(world.events).toContainEqual(
      expect.objectContaining({
        event: "released",
        details: expect.objectContaining({ reason: "refused-before-launch" }),
      }),
    );
    expect(world.remainingOf()).toBe(0);
    expect(world.terminalsOf()).toEqual(["released:refused-before-launch"]);
    // Hub refuses another offer because the attempt was spent.
    expect((await world.offerWork()).decision).toMatchObject({
      ok: false,
      code: "attempts-exhausted",
    });
  });

  test.each<[string, string, string]>([
    [
      "a rate limit",
      "gh: API rate limit exceeded for user ID 1. (HTTP 429)",
      "HTTP/2.0 429 Too Many Requests\r\nRetry-After: 1\r\n\r\n{}",
    ],
    [
      "a secondary rate limit",
      "gh: You have exceeded a secondary rate limit. (HTTP 403)",
      "",
    ],
    ["a fault of GitHub's", "gh: Bad Gateway (HTTP 502)", ""],
    [
      "a lost connection",
      'Get "https://api.github.com/repos/o/r/issues/12": read tcp: connection reset by peer',
      "",
    ],
  ])(
    "a pickup whose GitHub read after the claim meets %s waits, and launches on its one attempt",
    async (_what, stderr, stdout) => {
      await using world = await openHostWorld({}, [
        baseIssue,
        ghFailing(stderr, stdout),
        baseIssue,
        baseIssue,
      ]);
      const taken = await world.attempts.take(await world.nextOffer());
      expect({ taken: typeof taken, events: world.events }).toMatchObject({
        taken: "object",
      });
      if (typeof taken === "object" && "ended" in taken) await taken.ended;
      // Reads: the claim's, the refused one, again, and the running agent's.
      expect(world.ghCalls()).toBe(4);
      expect(world.launches()).toBe(1);
      expect(world.terminalsOf()).toEqual(["released:completed"]);
    },
    30_000,
  );

  test("any other refusal of the read after the claim still spends the attempt", async () => {
    await using world = await openHostWorld({}, [
      baseIssue,
      ghFailing("gh: Not Found (HTTP 404)"),
    ]);
    const taken = await world.attempts.take(await world.nextOffer());
    if (typeof taken === "object" && "ended" in taken) await taken.ended;
    expect(world.ghCalls()).toBe(2);
    expect(world.launches()).toBe(0);
    expect(world.terminalsOf()).toEqual(["released:refused-before-launch"]);
    expect(world.remainingOf()).toBe(0);
  });

  /** Claim the offered pickup from the Hub as a host would, reserve its
   * launch when asked to, and release it before any launch for `reason`. */
  async function releasedBeforeLaunch(
    world: Awaited<ReturnType<typeof openHostWorld>>,
    reason: "tracker-rate-limited" | "source-ineligible",
    reserveLaunch: boolean,
  ) {
    const { offerId } = await world.nextOffer();
    const {
      hostId,
      incarnation: boot,
      grantRevision,
    } = world.host.state.current();
    const nowMs = world.hubScratch.clock.now();
    const authority = { hostId, boot, grantRevision, authorityGeneration: 1 };
    const claimed = await world.hub.hub.claimWork({
      ...authority,
      id: "c1",
      idempotencyKey: `claim-${reason}`,
      workId: WORK_ID,
      offerId,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      leaseId: "1".repeat(32),
      expiresAtMs: nowMs + 300_000,
      nowMs,
    });
    if (!claimed.ok) throw new Error("expected a claim");
    const { attempt, leaseId } = claimed.value;
    expect(world.remainingOf()).toBe(0);
    if (reserveLaunch) {
      const target = {
        workflow: "pickup" as const,
        model: "claude-sonnet-5-5",
        workspaceDigest: `sha256:${"a".repeat(64)}`,
        bindingAuthorityGeneration: 1,
      };
      const reserved = await world.hub.hub.reserveEffect({
        ...authority,
        id: "r1",
        idempotencyKey: "res-guard",
        workId: WORK_ID,
        attempt,
        leaseId,
        reservationId: "2".repeat(32),
        expectedEvidenceRevision: 1,
        effectKind: "launch",
        effectDigest: effectDigest({
          effectKind: "launch",
          workId: WORK_ID,
          attempt,
          target,
        }),
        target,
        evidenceDeadlineAtMs: nowMs + 300_000,
        nowMs,
      });
      expect(reserved.ok).toBe(true);
    }
    const released = await world.hub.hub.releaseLease({
      id: "rel1",
      idempotencyKey: `rel-${reason}`,
      hostId,
      authorityGeneration: 1,
      leaseId,
      workId: WORK_ID,
      attempt,
      reason,
      nowMs: world.hubScratch.clock.now(),
    });
    expect(released.ok).toBe(true);
  }

  test("a GitHub pickup given back for the tracker's request limit before its launch keeps its attempt", async () => {
    await using world = await openHostWorld({}, [baseIssue]);
    await releasedBeforeLaunch(world, "tracker-rate-limited", false);
    expect(world.remainingOf()).toBe(1);
    expect(world.terminalsOf()).toEqual(["released:tracker-rate-limited"]);
    expect((await world.offerWork()).decision).toMatchObject({ ok: true });
  });

  test("releaseLease with source-ineligible does not restore budget after a launch effect was reserved", async () => {
    await using world = await openHostWorld({}, [baseIssue]);
    await releasedBeforeLaunch(world, "source-ineligible", true);
    expect(world.remainingOf()).toBe(0);
  });
});
