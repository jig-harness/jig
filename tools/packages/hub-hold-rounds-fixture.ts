// Scope: shared real-Hub + real-dispatcher fixture for repair-round and
// follow-up hold-refusal tests.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect } from "bun:test";
import { parseHoldLabels } from "../../packages/protocol/src/hold-labels.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { unshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import {
  hostAttempts,
  type LaunchLedger,
} from "../../packages/dispatcher/src/host/attempt.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import {
  type HostHub,
  hostHub,
} from "../../packages/dispatcher/src/host/hub.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import { openSlots } from "../../packages/dispatcher/src/host/slot.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { openDisk } from "./dispatcher-loop-fixture.ts";
import { FORGE, OWNER_ID, REPO_ID } from "./hub-intake-fixture.ts";
import {
  list,
  openReads,
  PULL,
  pullData,
  REFRESHED,
  success,
} from "./hub-read-fixture.ts";

import { pullOnHub } from "./hub-rounds-fixture.ts";

export const REPO = "example-owner/sample";
export const GITHUB_FORGE = "github.com";
const GITHUB_TRACKER = trackerPartition(GITHUB_FORGE);
export const ISSUE = `issue:${GITHUB_FORGE}:${REPO_ID}:12`;
export const ROUND = `pull:${FORGE}:${REPO_ID}:7`;
export const JIG_YAML =
  "ci:\n  hold_label: 'checks:held'\ndispatch:\n  labels:\n    enabled: true\n    prefix: 'ops:'\n";

function git(cwd: string, ...args: string[]): string {
  const ran = Bun.spawnSync(["git", "-C", cwd, ...args]);
  expectSpawnExit(ran, 0, `git ${args.join(" ")}`);
  return ran.stdout.toString().trim();
}

export function makeRepo(
  jigYaml?: string,
  prFiles: Readonly<Record<string, string>> = { "README.md": "branch\n" },
  baseOnlyFiles?: Readonly<Record<string, string>>,
) {
  const dir = mkdtempSync(join(tmpdir(), "jig-hold-rounds-repo-"));
  const bare = join(dir, "bare.git");
  const clone = join(dir, "clone");
  git(dir, "init", "--bare", "--initial-branch=main", bare);
  git(dir, "clone", "--quiet", bare, clone);
  git(clone, "config", "user.name", "Test");
  git(clone, "config", "user.email", "test@example.test");
  writeFileSync(join(clone, "README.md"), "base\n");
  if (jigYaml !== undefined) {
    mkdirSync(join(clone, ".config"), { recursive: true });
    writeFileSync(join(clone, ".config/jig.yaml"), jigYaml);
  }
  git(clone, "add", ".");
  git(clone, "commit", "--quiet", "-m", "base");
  git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/main");

  git(clone, "checkout", "--quiet", "-b", "topic");
  for (const [path, text] of Object.entries(prFiles))
    writeFileSync(join(clone, path), text);
  git(clone, "add", ".");
  git(clone, "commit", "--quiet", "-m", "branch");
  const headSha = git(clone, "rev-parse", "HEAD");
  git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/topic");

  git(clone, "checkout", "--quiet", "main");
  if (baseOnlyFiles) {
    for (const [path, text] of Object.entries(baseOnlyFiles))
      writeFileSync(join(clone, path), text);
    git(clone, "add", ".");
    git(clone, "commit", "--quiet", "-m", "advance base");
  }
  const baseSha = git(clone, "rev-parse", "HEAD");
  git(clone, "merge", "--quiet", "--no-ff", "-m", "merge pr", "topic");
  const mergeSha = git(clone, "rev-parse", "HEAD");
  git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/main");

  return {
    dir,
    clone,
    baseSha,
    headSha,
    mergeSha,
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** `asks` is the question that the agent of a follow-up ends with. */
function makeHarness(dir: string, requestRefresh = false, asks?: object) {
  const impl = join(dir, "fake-harness.ts");
  const script = join(dir, "fake-harness");
  const answersFile = join(dir, "harness-answers.log");
  const digest = `sha256:${"a".repeat(64)}`;
  writeFileSync(answersFile, "");
  writeFileSync(
    impl,
    `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const DIGEST = ${JSON.stringify(digest)};
if (process.argv[2] === "limits") {
  process.stdout.write(JSON.stringify({ state: "unknown" }) + "\\n");
  process.exit(0);
}
if (process.argv[2] === "verify") process.exit(0);
const rl = createInterface({ input: process.stdin });
let order;
let refreshed = false;
const question = ${JSON.stringify(asks ?? null)};
const finish = (frame) => {
  const { workId, attempt } = frame.payload;
  if (question && frame.kind === "followup.execute") {
    process.stdout.write(JSON.stringify({
      kind: "followup.asked",
      v: 1,
      id: "f".repeat(32),
      replyTo: frame.id,
      payload: { workId, attempt, question },
    }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    kind: "worker.refused",
    v: 1,
    id: "f".repeat(32),
    replyTo: frame.id,
    payload: {
      workId: frame.payload.workId,
      attempt: frame.payload.attempt,
      code: "work-stopped",
      message: "stub done",
    },
  }) + "\\n");
  process.exit(0);
};
for await (const line of rl) {
  if (!line.trim()) continue;
  appendFileSync(${JSON.stringify(answersFile)}, line + "\\n");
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
        supportedWorkflows: ["pickup", "review.respond", "ci.repair", "conflict.resolve", "followup.execute"],
        ready: true,
      },
    }) + "\\n");
  } else if (
    frame.kind === "pickup.execute" ||
    frame.kind === "review.respond" ||
    frame.kind === "ci.repair" ||
    frame.kind === "conflict.resolve" ||
    frame.kind === "followup.execute"
  ) {
    order = frame;
    if (${JSON.stringify(requestRefresh)} && !refreshed) {
      refreshed = true;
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
    } else {
      finish(frame);
    }
  } else if (order && frame.kind === "worker.evidence.updated") {
    finish(order);
  }
}
`,
  );
  writeFileSync(
    script,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-install ${JSON.stringify(impl)} "$@"\n`,
    { mode: 0o755 },
  );
  return { script, answersFile, digest };
}

export function makeGh(dir: string) {
  const stateFile = join(dir, "gh-state.json");
  const logFile = join(dir, "gh-calls.log");
  writeFileSync(logFile, "");
  writeFileSync(stateFile, JSON.stringify({ graphql: [], rest: {} }));
  const gh = join(dir, "gh");
  writeFileSync(
    gh,
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (args[0] === "api" && args[1] === "graphql") {
  appendFileSync(${JSON.stringify(logFile)}, "graphql\\n");
  const next = state.graphql.length > 1 ? state.graphql.shift() : state.graphql[0];
  writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  console.log(JSON.stringify(next ?? { data: { nodes: [] } }));
  process.exit(0);
}
const last = args.at(-1) ?? "";
appendFileSync(${JSON.stringify(logFile)}, last + "\\n");
const key = last.replace("repos/${REPO}/", "");
const entry = state.rest[key];
if (entry === undefined) process.exit(1);
if (entry && typeof entry === "object" && entry.__queue) {
  const next = entry.items.length > 1 ? entry.items.shift() : entry.items[0];
  writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  console.log(JSON.stringify(next));
} else {
  console.log(JSON.stringify(entry));
}
`,
    { mode: 0o755 },
  );
  return {
    gh,
    set(next: { graphql?: unknown[]; rest?: Record<string, unknown> }) {
      writeFileSync(
        stateFile,
        JSON.stringify({ graphql: next.graphql ?? [], rest: next.rest ?? {} }),
      );
    },
    calls() {
      const text = readFileSync(logFile, "utf8").trim();
      return text ? text.split("\n") : [];
    },
    clearCalls() {
      writeFileSync(logFile, "");
    },
  };
}

function makeHostConfig(
  dir: string,
  clone: string,
  gh: string,
  harness: string,
  runners?: readonly Runner[],
) {
  const state = join(dir, "state");
  const execution = {
    model: "claude-sonnet-5-5",
    procedure: "do-item",
    minutes: 5,
  };
  mkdirSync(state, { recursive: true, mode: 0o700 });
  return parseHostConfig({
    instance: "hub-test",
    state,
    harness: {
      program: harness,
      manifestDigest: `sha256:${"a".repeat(64)}`,
      packageDigest: `sha256:${"a".repeat(64)}`,
    },
    repositories: Object.fromEntries(
      [
        REPO,
        ...(runners?.flatMap((runner) => runner.repositories ?? []) ?? []),
      ].map((name) => [name, clone]),
    ),
    ...(runners
      ? {
          runners: runners.map((runner) => ({
            slots: 1,
            ...execution,
            ...runner,
          })),
        }
      : { execution }),
    git: unshimmedGit(),
    gh,
  });
}

type Runner = {
  name: string;
  kind: string;
  repositories?: string[];
  tiers?: string[];
};

export async function openPullWorld(
  options: {
    jigYaml?: string;
    requestRefresh?: boolean;
    asks?: object;
    runners?: readonly Runner[];
    prFiles?: Readonly<Record<string, string>>;
    baseOnlyFiles?: Readonly<Record<string, string>>;
    /** Stands between the dispatcher and the real Hub client. */
    tapHub?: (hub: HostHub) => HostHub;
  } = {},
) {
  const repo = makeRepo(
    options.jigYaml ?? JIG_YAML,
    options.prFiles,
    options.baseOnlyFiles,
  );
  const baseConfig =
    options.baseOnlyFiles?.[".config/jig.yaml"] ?? options.jigYaml ?? JIG_YAML;
  const workDir = mkdtempSync(join(tmpdir(), "jig-hold-rounds-host-"));
  const gh = makeGh(workDir);
  const harness = makeHarness(
    workDir,
    options.requestRefresh ?? false,
    options.asks,
  );
  const on = await pullOnHub(ISSUE);
  const { hub, scratch, enrollment } = on;
  const store = hub.hub;
  await store.addPartition(GITHUB_TRACKER);
  const reads = await openReads({ storage: store, nowMs: scratch.clock.now });
  const readPull = async (more: Record<string, unknown> = {}) => {
    scratch.advance(2_000);
    const updatedAt = Temporal.Instant.fromEpochMilliseconds(
      scratch.clock.now(),
    ).toString();
    reads.answer("JigPullReadiness", () =>
      success({
        repository: {
          databaseId: REPO_ID,
          nameWithOwner: REPO,
          owner: { databaseId: OWNER_ID },
          pullRequest: pullData({
            headRefOid: repo.headSha,
            baseRefOid: repo.baseSha,
            baseRefName: "main",
            headRefName: "topic",
            updatedAt,
            mergeable: "MERGEABLE",
            reviewDecision: null,
            witnessComments: list([]),
            latestOpinionatedReviews: list([]),
            reviewThreads: { ...list([]), totalCount: 0 },
            headRef: {
              target: {
                oid: repo.headSha,
                statusCheckRollup: { contexts: list([]) },
              },
            },
            baseRef: {
              target: {
                oid: repo.baseSha,
                file: {
                  object: {
                    __typename: "Blob",
                    oid: "e".repeat(40),
                    text: baseConfig,
                    isTruncated: false,
                  },
                },
              },
            },
            ...more,
          }),
        },
      }),
    );
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  };

  const readIssueOnHub = async (labels: readonly string[] = []) => {
    scratch.advance(2_000);
    const nowMs = scratch.clock.now();
    const target = issueTarget(String(REPO_ID), "12");
    const captured = store.captureSourceTarget({
      partition: GITHUB_TRACKER,
      target,
    });
    expect(
      await store.recordTrustedRead({
        captured,
        sourceUpdatedAtMs: nowMs,
        coverage: "complete",
        reads: [
          {
            kind: "tracker",
            observation: {
              sourceInstanceId: GITHUB_FORGE,
              namespace: String(REPO_ID),
              itemId: "12",
              observedAtMs: nowMs,
              state: "open",
              title: "Sample issue",
              issueLabels: [...labels],
            },
          },
        ],
      }),
    ).toMatchObject({ ok: true });
    // A real issue read carries the base branch's `.config/jig.yaml` too.
    await store.recordRepoHoldLabels(
      String(REPO_ID),
      parseHoldLabels(baseConfig) ?? null,
      nowMs,
    );
  };

  const events: { event: string; details?: object }[] = [];
  const launchTargets: Parameters<LaunchLedger["perform"]>[1]["target"][] = [];
  let finished = 0;
  const asked: object[] = [];
  const config = makeHostConfig(
    workDir,
    repo.clone,
    gh.gh,
    harness.script,
    options.runners,
  );
  const clock = { now: () => scratch.clock.now(), sleep };
  const realHub = hostHub(on.host.state, clock);
  const hubClient = options.tapHub?.(realHub) ?? realHub;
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
  const launchLedger: LaunchLedger = {
    async perform(_lease, effect, handOver, beforeHandOver, beforeReserve) {
      await beforeReserve?.();
      await beforeHandOver?.();
      launchTargets.push(effect.target);
      const result = await handOver();
      return "applied" in result ? { state: "running" } : { state: "refused" };
    },
    async exited() {
      return {};
    },
    async recover() {
      return {};
    },
  };
  const shutdown = new AbortController();
  const attempts = hostAttempts(
    {
      config,
      hub: hubClient,
      slots,
      disk: openDisk(),
      ledger: launchLedger,
      ownIssues: async () => new Set(),
      finish: async () => {
        finished += 1;
      },
      asked: (_held, { question }) => {
        asked.push(question);
      },
      clock,
      log: (event, details) =>
        events.push(details ? { event, details } : { event }),
    },
    seats,
    runners,
    shutdown.signal,
  );
  let cursor: string | null = null;
  const hostTerm = () => ({
    hostId: enrollment.hostId,
    boot: enrollment.incarnation,
    grantRevision: enrollment.grantRevision,
    offerId: randomBytes(16).toString("hex"),
    lifetimeMs: 60_000,
  });
  const nextOffer = async () => {
    const batch = await hubClient.feed(cursor, shutdown.signal);
    cursor = batch.cursor;
    const found = batch.events.findLast(
      (event) => event.kind === "work.offered",
    );
    assert(found?.kind === "work.offered", "expected work.offered");
    return found.payload;
  };

  return {
    repo,
    gh,
    harness,
    hub,
    store,
    scratch,
    attempts,
    config,
    slots,
    stopHost: () => shutdown.abort(),
    seats,
    events,
    readPull,
    readIssueOnHub,
    hostTerm,
    nextOffer,
    launches: () => launchTargets.length,
    launchTargets,
    finished: () => finished,
    asked,
    async [Symbol.asyncDispose]() {
      shutdown.abort();
      await on[Symbol.asyncDispose]();
      repo[Symbol.dispose]();
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}
