// Scope: owner chores on an installed single-machine host: the per-repository
// opt-in switches, the token-rights preflight, the operator enable/disable
// and renewal flow, and the host keeping the owner lease of an opted-in repo.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  hasOwnerChores,
  ownerChoreNames,
  parseOwnerChores,
} from "../../packages/protocol/src/owner-chores.ts";
import {
  permissionsText,
  tokenText,
} from "../../packages/protocol/src/token-file.ts";
import { hostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { keepOwnerLeases } from "../../packages/dispatcher/src/host/owner-chores.ts";
import { cloneGit } from "../../packages/dispatcher/src/host/workspace.ts";
import { EnrollmentFailure } from "../../packages/protocol/src/enrollment-failure.ts";
import { git } from "../plugin/artifact.ts";
import {
  disableOwnerChores,
  enableOwnerChores,
  ownerChoresStateFile,
  ownerChoresStatus,
  readOwnerChoresState,
  renewOwnerChores,
  type OwnerChoresAdmin,
} from "../hub-install/owner-chores-flow.ts";
import { requiredPublisherRights } from "../hub-install/owner-rights.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  makeLoopConfig,
  makeLoopHarness,
  writeLimitsHarness,
} from "./dispatcher-loop-fixture.ts";
import {
  DEFAULT_LAYOUT,
  type HubInstallLayout,
} from "../hub-install/layout.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  scope,
} from "./hub-enrollment-fixture.ts";

const DAY = 86_400_000;
const REPO = "sample/widgets";

function scratchLayout(dir: string): HubInstallLayout {
  const layout: HubInstallLayout = {
    ...DEFAULT_LAYOUT,
    installRoot: join(dir, "opt"),
    etcDir: join(dir, "etc"),
    hubHome: join(dir, "hub-home"),
    agentsHome: join(dir, "agents-home"),
    runDir: join(dir, "run"),
    systemdDir: join(dir, "systemd"),
    tmpfilesDir: join(dir, "tmpfiles"),
    lockFile: join(dir, "lock", "install.lock"),
    marker: join(dir, "etc", "hub-install"),
  };
  mkdirSync(layout.etcDir, { recursive: true, mode: 0o755 });
  return layout;
}

function writePrivate(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600 });
}

function writePublisher(
  dir: string,
  hostState: string,
  tokenPermissions: Readonly<Record<string, "read" | "write" | "admin">>,
  nowMs: number,
  repository = REPO,
  more: object = {},
): string {
  const token = `ghp_${"a".repeat(36)}`;
  const endsAt = Temporal.Instant.fromEpochMilliseconds(nowMs + DAY);
  const tokenFile = join(dir, "publisher.token");
  writePrivate(tokenFile, tokenText({ token, endsAt }));
  writePrivate(
    `${tokenFile}.permissions`,
    permissionsText(token, endsAt, tokenPermissions),
  );
  const publisher = join(hostState, "publisher.json");
  writePrivate(
    publisher,
    JSON.stringify({
      repositories: [repository],
      tokenFile,
      committer: { name: "Jig", email: "jig@example.com" },
      ...more,
    }),
  );
  return publisher;
}

function writeHostConfig(
  dir: string,
  state: string,
  instance: string,
  clones: string | Readonly<Record<string, string>>,
  repository = REPO,
): string {
  const hostConfig = join(dir, "host.json");
  const repositories =
    typeof clones === "string" ? { [repository]: clones } : clones;
  writeFileSync(
    hostConfig,
    JSON.stringify({
      instance,
      state,
      harness: {
        program: "/bin/true",
        manifestDigest: `sha256:${"a".repeat(64)}`,
        packageDigest: `sha256:${"b".repeat(64)}`,
      },
      repositories,
      execution: {
        model: "claude-sonnet-5-5",
        procedure: "do-item",
        minutes: 15,
      },
      git: "/usr/bin/git",
      gh: "/usr/bin/gh",
    }),
  );
  return hostConfig;
}

/** A clone whose origin's default branch has this configuration. The clone has
 * another branch checked out, whose own configuration opts into nothing. */
function writeClone(dir: string, config: string, name = "clone"): string {
  const origin = join(dir, `${name}-origin`);
  mkdirSync(join(origin, ".config"), { recursive: true });
  git(origin, ["init", "-q", "-b", "main"]);
  commitConfig(origin, "repository:\n  base_branch: main\n");
  const clone = join(dir, name);
  git(dir, ["clone", "-q", origin, clone]);
  git(clone, ["checkout", "-q", "-b", "stale"]);
  commitConfig(origin, config);
  return clone;
}

function commitConfig(repository: string, config: string): void {
  writeFileSync(join(repository, ".config/jig.yaml"), config);
  git(repository, ["add", "."]);
  git(repository, [
    ...["-c", "user.name=Jig", "-c", "user.email=jig@example.com"],
    ...["commit", "-q", "--allow-empty", "-m", "configure"],
  ]);
}

function adminFor(hub: Awaited<ReturnType<typeof openHub>>): OwnerChoresAdmin {
  return {
    hosts: () => hub.admin.hosts(),
    grant: (hostId, hostScope, ownerEligible) =>
      hub.admin.changeGrant({
        hostId,
        scope: hostScope,
        ownerEligible,
        actor: "operator",
      }),
  };
}

test("owner chore opt-ins follow the per-repository switches", () => {
  const all = parseOwnerChores(
    [
      "dispatch:",
      "  labels:",
      "    enabled: true",
      "  notices_branch: jig/notices",
      "issue_tracker:",
      "  states:",
      "    in_progress: In Progress",
      "",
    ].join("\n"),
  );
  expect(all).toEqual({
    labels: true,
    notices: true,
    board: "github-labels",
  });
  expect(ownerChoreNames(all)).toEqual(["labels", "notices", "board"]);
  const none = parseOwnerChores("repository:\n  base_branch: main\n");
  expect(hasOwnerChores(none)).toBe(false);
  expect(
    parseOwnerChores(
      "issue_tracker:\n  github:\n    states_from: project\n    project: https://github.com/orgs/acme/projects/1\n",
    ).board,
  ).toBe("github-project");
});

test.each([
  [
    "labels",
    "dispatch:\n  labels:\n    enabled: true\n",
    ["issues", "pull_requests"],
  ],
  [
    "notices",
    "dispatch:\n  notices_branch: notes\n",
    ["issues", "pull_requests", "contents"],
  ],
  ["board", "issue_tracker:\n  states:\n    done: Done\n", ["issues"]],
  [
    "board",
    "issue_tracker:\n  github:\n    states_from: project\n    project: https://github.com/users/a/projects/1\n",
    ["projects"],
  ],
  [
    "board",
    "issue_tracker:\n  adapter: linear\n  states:\n    done: Done\n",
    [],
  ],
  ["board", "issue_tracker:\n  adapter: jira\n  states:\n    done: Done\n", []],
])("%s alone needs only its own forge rights: %j", (chore, config, rights) => {
  const optIn = parseOwnerChores(config);
  expect(ownerChoreNames(optIn)).toEqual([chore as "board"]);
  expect(Object.keys(requiredPublisherRights(optIn))).toEqual(rights);
});

test("a default install stays non-owner-eligible and renewal keeps it off", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  await host.join(undefined, { ownerEligible: false });
  expect(hub.admin.hosts()).toMatchObject([{ ownerEligible: false }]);
  const layout = scratchLayout(scratch.directory);
  const clone = writeClone(
    scratch.directory,
    "dispatch:\n  labels:\n    enabled: true\n",
  );
  const hostConfig = writeHostConfig(
    scratch.directory,
    join(scratch.directory, "host"),
    "hub",
    clone,
  );
  writePublisher(
    scratch.directory,
    join(scratch.directory, "host"),
    { issues: "write", pull_requests: "write", contents: "write" },
    scratch.clock.now(),
  );
  const admin = adminFor(hub);
  const status = await ownerChoresStatus({
    layout,
    hostConfig,
    admin,
  });
  expect(status.ownerEligible).toBe(false);
  expect(status.recordedOwnerEligible).toBe(false);
  const renewed = await renewOwnerChores({
    layout,
    hostConfig,
    admin,
    now: scratch.clock.now,
  });
  expect(renewed.ownerEligible).toBe(false);
  expect(hub.admin.hosts()).toMatchObject([{ ownerEligible: false }]);
  expect(readOwnerChoresState(ownerChoresStateFile(layout)).ownerEligible).toBe(
    false,
  );
});

test("an opted-in host receives --owner-eligible, keeps it across renewal, and may take an owner lease", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const { hostId } = await host.join(
    {
      role: "dispatcher",
      hostKind: "shared",
      totalSlots: 4,
      label: "runner",
      scope: {
        repositories: [REPO, "sample/quiet"],
        queues: ["default"],
      },
    },
    { ownerEligible: false },
  );
  const layout = scratchLayout(scratch.directory);
  const clone = writeClone(
    scratch.directory,
    [
      "dispatch:",
      "  labels:",
      "    enabled: true",
      "  notices_branch: jig/notices",
      "issue_tracker:",
      "  github:",
      "    states_from: project",
      "    project: https://github.com/orgs/acme/projects/1",
      "",
    ].join("\n"),
  );
  const quietClone = writeClone(
    scratch.directory,
    "repository:\n  base_branch: main\n",
    "quiet-clone",
  );
  const hostConfig = writeHostConfig(
    scratch.directory,
    join(scratch.directory, "host"),
    "hub",
    { [REPO]: clone, "sample/quiet": quietClone },
  );
  writePublisher(
    scratch.directory,
    join(scratch.directory, "host"),
    {
      issues: "write",
      pull_requests: "write",
      contents: "write",
      projects: "write",
    },
    scratch.clock.now(),
  );
  const admin = adminFor(hub);
  const enabled = await enableOwnerChores({
    layout,
    hostConfig,
    admin,
    now: scratch.clock.now,
  });
  expect(enabled).toMatchObject({
    hostId,
    ownerEligible: true,
    repositories: [{ repo: REPO, chores: ["labels", "notices", "board"] }],
    checkedTokens: [REPO],
  });
  expect(hub.admin.hosts()).toMatchObject([
    { hostId, ownerEligible: true, grantRevision: 2 },
  ]);
  expect(readOwnerChoresState(ownerChoresStateFile(layout)).ownerEligible).toBe(
    true,
  );

  // The host learns its new grant revision, then acquires the lease.
  await host.status();
  expect(host.state.current().grantRevision).toBe(2);
  expect(
    await hostHub(host.state, scratch.clock).acquireOwnerLease(
      REPO,
      "acquire",
      new AbortController().signal,
    ),
  ).toMatchObject({
    repo: REPO,
    ownerGeneration: 1,
    leaseExpiresAtMs: scratch.clock.now() + 5 * 60_000,
    drainMarginMs: 60_000,
  });

  // A renewal re-grants with --owner-eligible still set, and the host's
  // 90-day key rotation keeps its owner eligibility.
  const landed: boolean[] = [];
  const counted: OwnerChoresAdmin = {
    hosts: () => hub.admin.hosts(),
    grant: (id, hostScope, ownerEligible) => {
      landed.push(ownerEligible);
      return hub.admin.changeGrant({
        hostId: id,
        scope: hostScope,
        ownerEligible,
        actor: "operator",
      });
    },
  };
  expect(
    await renewOwnerChores({
      layout,
      hostConfig,
      admin: counted,
      now: scratch.clock.now,
    }),
  ).toMatchObject({ hostId, ownerEligible: true });
  expect(landed).toEqual([true]);
  await host.status();
  const beforeRotate = scratch.clock.now();
  scratch.advance(77 * DAY);
  const rotated = await host.rotate();
  expect(rotated).toMatchObject({
    grantExpiresAtMs: scratch.clock.now() + 90 * DAY,
  });
  expect(scratch.clock.now()).toBeGreaterThan(beforeRotate);
  expect(hub.admin.hosts()).toMatchObject([
    {
      hostId,
      ownerEligible: true,
      grantExpiresAtMs: scratch.clock.now() + 90 * DAY,
    },
  ]);
});

test("disabling removes --owner-eligible and records the opt-out", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const { hostId } = await host.join(undefined, { ownerEligible: true });
  const layout = scratchLayout(scratch.directory);
  const clone = writeClone(
    scratch.directory,
    "dispatch:\n  labels:\n    enabled: true\n",
  );
  const hostConfig = writeHostConfig(
    scratch.directory,
    join(scratch.directory, "host"),
    "hub",
    clone,
  );
  writePublisher(
    scratch.directory,
    join(scratch.directory, "host"),
    { issues: "write", pull_requests: "write", contents: "write" },
    scratch.clock.now(),
  );
  const admin = adminFor(hub);
  const disabled = await disableOwnerChores({
    layout,
    hostConfig,
    admin,
    now: scratch.clock.now,
  });
  expect(disabled).toMatchObject({ hostId, ownerEligible: false });
  expect(readOwnerChoresState(ownerChoresStateFile(layout)).ownerEligible).toBe(
    false,
  );
  expect(hub.admin.hosts()).toMatchObject([{ hostId, ownerEligible: false }]);
});

test("enabling is refused before the grant when the publisher token lacks rights", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const { hostId } = await host.join(undefined, { ownerEligible: false });
  const layout = scratchLayout(scratch.directory);
  const clone = writeClone(
    scratch.directory,
    "dispatch:\n  labels:\n    enabled: true\n",
  );
  const hostConfig = writeHostConfig(
    scratch.directory,
    join(scratch.directory, "host"),
    "hub",
    clone,
  );
  writePublisher(
    scratch.directory,
    join(scratch.directory, "host"),
    { issues: "read", pull_requests: "write", contents: "write" },
    scratch.clock.now(),
  );
  await expect(
    enableOwnerChores({
      layout,
      hostConfig,
      admin: adminFor(hub),
      now: scratch.clock.now,
    }),
  ).rejects.toThrow("lacks the rights for labels: issues: write");
  expect(hub.admin.hosts()).toMatchObject([
    { hostId, ownerEligible: false, grantRevision: 1 },
  ]);
  expect(readOwnerChoresState(ownerChoresStateFile(layout)).ownerEligible).toBe(
    false,
  );
});

test("the hub refuses an owner lease to a host without owner eligibility", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const contributor = openHost(scratch, hub, "contributor");
  await contributor.join(undefined, { ownerEligible: false });
  const client = hostHub(contributor.state, scratch.clock);
  await expect(
    client.acquireOwnerLease(REPO, "key", new AbortController().signal),
  ).rejects.toMatchObject({
    code: "owner-ineligible",
  });
  expect(scope.repositories).toContain(REPO);
});

const LABELS = "dispatch:\n  labels:\n    enabled: true\n";
const live = () => new AbortController().signal;

/** An owner-eligible host of these repositories, each with its own opt-in. */
async function openOwner(
  scratch: ReturnType<typeof enrollmentScratch>,
  hub: Awaited<ReturnType<typeof openHub>>,
  configs: Readonly<Record<string, string>>,
) {
  const host = openHost(scratch, hub);
  const repositories = Object.keys(configs);
  const { hostId } = await host.join(
    {
      role: "dispatcher",
      hostKind: "shared",
      totalSlots: 4,
      label: "runner",
      scope: { repositories, queues: ["default"] },
    },
    { ownerEligible: true },
  );
  const config = {
    ...makeLoopConfig(
      join(scratch.directory, "loop"),
      "hub",
      writeLimitsHarness(scratch.directory, "quiet", "exit 2"),
      [],
    ),
    repositories: Object.fromEntries(
      Object.entries(configs).map(([repo, text], index) => [
        repo,
        writeClone(scratch.directory, text, `clone-${index}`),
      ]),
    ),
  };
  const client = hostHub(host.state, scratch.clock);
  return {
    host,
    hostId,
    config,
    client,
    owned: () =>
      hub.hub.hostCapacityFacts(hostId, scratch.clock.now()).ownerLeaseRepos,
  };
}

test("a starting host takes the owner lease of each repository that opts into any chore", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const on = await openOwner(scratch, hub, {
    "sample/board": "issue_tracker:\n  states:\n    done: Done\n",
    "sample/labels": LABELS,
    "sample/notices": "dispatch:\n  notices_branch: notes\n",
    "sample/quiet": "repository:\n  base_branch: main\n",
  });
  const loop = makeLoopHarness(on.config, {
    now: scratch.clock.now,
    sleep: () => Promise.resolve(),
  });
  const { acquireOwnerLease, renewOwnerLease } = on.client;
  Object.assign(loop.ports.hub, { acquireOwnerLease, renewOwnerLease });
  const stop = new AbortController();
  const done = runHost(loop.ports, stop.signal);
  await eventually("three owner leases", () => on.owned().length === 3);
  expect([...on.owned()].sort()).toEqual([
    "sample/board",
    "sample/labels",
    "sample/notices",
  ]);
  stop.abort();
  expect(await done).toBe(true);
});

test("a Hub that drops the acquisition keeps no work waiting, and the same request is asked again", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const on = await openOwner(scratch, hub, { [REPO]: LABELS });
  const loop = makeLoopHarness(on.config, {
    now: scratch.clock.now,
    sleep: () => Promise.resolve(),
  });
  const keys: string[] = [];
  const declined: string[] = [];
  Object.assign(loop.ports.hub, {
    renewOwnerLease: on.client.renewOwnerLease,
    acquireOwnerLease: async (
      ...asked: Parameters<typeof on.client.acquireOwnerLease>
    ) => {
      keys.push(asked[1]);
      const lease = await on.client.acquireOwnerLease(...asked);
      if (keys.length === 1)
        throw new EnrollmentFailure("hub-unreachable", "The answer was lost");
      return lease;
    },
    decline: async ({ offerId }: { offerId: string }) => {
      declined.push(offerId);
      return true;
    },
  });
  const events: string[] = [];
  const stop = new AbortController();
  const done = runHost(
    { ...loop.ports, log: (event) => void events.push(event) },
    stop.signal,
  );
  await eventually("the lost answer", () =>
    events.includes("owner-lease-waiting"),
  );
  await eventually("the feed", () => loop.polls() > 0);
  loop.tickFeed([
    {
      kind: "work.offered",
      v: 1,
      id: "event-1",
      payload: {
        offerId: "offer",
        workId: "work",
        repo: REPO,
        actionKind: "pickup",
        target: { targetKind: "pickup", itemId: "1", baseSha: "a".repeat(40) },
        evidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: 1,
        offerExpiresAtMs: scratch.clock.now() + 60_000,
        streamSeq: 1,
      },
    },
  ]);
  // This host has no runner, so its answer to the offer is to decline it.
  await eventually("an answer to the offer", () => declined.length > 0);
  await eventually("the owner lease", () =>
    events.includes("owner-lease-acquired"),
  );
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0] as string);
  stop.abort();
  expect(await done).toBe(true);
});

test("a host renews its owner lease, and takes it again after a refusal and after losing it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const on = await openOwner(scratch, hub, { [REPO]: LABELS });
  // An earlier process of the host holds the lease until it drains.
  await on.client.acquireOwnerLease(REPO, "earlier", live());
  const started = scratch.clock.now();
  const stop = new AbortController();
  const events: { event: string; atMs: number; details?: object }[] = [];
  const waits: number[] = [];
  const admin = adminFor(hub);
  let regranted = false;
  await keepOwnerLeases(
    on.config,
    on.client,
    scratch.clock,
    (event, details) =>
      void events.push({
        event,
        atMs: scratch.clock.now() - started,
        ...(details ? { details } : {}),
      }),
    stop.signal,
    async (ms) => {
      waits.push(ms);
      scratch.advance(ms);
      if (scratch.clock.now() - started > 20 * 60_000 && !regranted) {
        regranted = true;
        expect(on.owned()).toEqual([REPO]);
        const [view] = hub.admin.hosts();
        await admin.grant(on.hostId, view?.scope as typeof scope, true);
        await on.host.status();
      }
      if (events.filter(({ event }) => event.endsWith("acquired")).length === 2)
        stop.abort();
    },
  );
  expect(events.map(({ event }) => event)).toEqual([
    "owner-lease-waiting",
    "owner-lease-acquired",
    "owner-lease-ended",
    "owner-lease-waiting",
    "owner-lease-acquired",
  ]);
  expect(events[0]?.details).toMatchObject({ reason: "exclusivity-held" });
  expect(events[1]?.details).toMatchObject({ ownerGeneration: 2 });
  expect(events[1]?.atMs).toBeGreaterThanOrEqual(6 * 60_000);
  expect(events[2]?.details).toMatchObject({ reason: "grant-stale" });
  expect(events[4]?.details).toMatchObject({ ownerGeneration: 3 });
  expect(waits.slice(0, 7)).toEqual([
    1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000,
  ]);
});

test("the Hub answers a repeated acquisition with the lease it gave, while that stands", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const { client } = await openOwner(scratch, hub, { [REPO]: LABELS });
  const given = await client.acquireOwnerLease(REPO, "one", live());
  scratch.advance(1_000);
  expect(await client.acquireOwnerLease(REPO, "one", live())).toMatchObject({
    ownerLeaseId: given.ownerLeaseId,
    ownerGeneration: 1,
    leaseExpiresAtMs: given.leaseExpiresAtMs,
  });
  await expect(
    client.acquireOwnerLease(REPO, "two", live()),
  ).rejects.toMatchObject({ code: "exclusivity-held" });
  await expect(
    client.acquireOwnerLease("sample/other", "three", live()),
  ).rejects.toMatchObject({ code: "outside-scope" });
  expect(await client.renewOwnerLease(given, live())).toMatchObject({
    status: "renewed",
    endsAtMs: scratch.clock.now() + 5 * 60_000,
  });
  expect(
    await client.renewOwnerLease({ ...given, ownerGeneration: 2 }, live()),
  ).toMatchObject({ status: "lease-lost" });
  scratch.advance(5 * 60_000);
  expect(await client.renewOwnerLease(given, live())).toMatchObject({
    status: "lease-expired",
  });
  await expect(
    client.acquireOwnerLease(REPO, "one", live()),
  ).rejects.toMatchObject({ code: "lease-expired" });
});

test("a Hub in quarantine says so, and gives the lease afterwards", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const { client } = await openOwner(scratch, hub, { [REPO]: LABELS });
  {
    using db = new Database(hub.config.databasePath);
    db.run("UPDATE instance_root SET quarantine_until=?", [
      scratch.clock.now() + 6 * 60_000,
    ]);
  }
  await expect(
    client.acquireOwnerLease(REPO, "one", live()),
  ).rejects.toMatchObject({ code: "quarantine-active" });
  scratch.advance(6 * 60_000);
  expect(await client.acquireOwnerLease(REPO, "one", live())).toMatchObject({
    ownerGeneration: 1,
  });
});

/** An installed host that is not owner-eligible yet, and what enables it. */
async function openInstalled(
  scratch: ReturnType<typeof enrollmentScratch>,
  hub: Awaited<ReturnType<typeof openHub>>,
  config = LABELS,
) {
  const { hostId } = await openHost(scratch, hub).join(undefined, {
    ownerEligible: false,
  });
  const state = join(scratch.directory, "host");
  const layout = scratchLayout(scratch.directory);
  const clone = writeClone(scratch.directory, config);
  const publish = (more?: object) =>
    writePublisher(
      scratch.directory,
      state,
      { issues: "write", pull_requests: "write" },
      scratch.clock.now(),
      REPO,
      more,
    );
  publish();
  return {
    hostId,
    clone,
    publish,
    recorded: () => readOwnerChoresState(ownerChoresStateFile(layout)),
    options: {
      layout,
      hostConfig: writeHostConfig(scratch.directory, state, "hub", clone),
      admin: adminFor(hub),
      now: scratch.clock.now,
    },
  };
}

test("an enable cut short after the grant is completed by a renewal", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const on = await openInstalled(scratch, hub);
  const { admin } = on.options;
  const cutShort: OwnerChoresAdmin = {
    ...admin,
    async grant(...asked) {
      await admin.grant(...asked);
      throw new Error("the machine stopped");
    },
  };
  await expect(
    enableOwnerChores({ ...on.options, admin: cutShort }),
  ).rejects.toThrow("the machine stopped");
  expect(on.recorded()).toMatchObject({ ownerEligible: true, pending: true });
  expect(await ownerChoresStatus(on.options)).toMatchObject({ pending: true });
  expect(await renewOwnerChores(on.options)).toMatchObject({
    ownerEligible: true,
    checkedTokens: [REPO],
  });
  expect(hub.admin.hosts()).toMatchObject([{ ownerEligible: true }]);
  expect(on.recorded()).not.toHaveProperty("pending");
});

test("a renewal is refused for a host that the record is not about", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const on = await openInstalled(scratch, hub);
  await enableOwnerChores(on.options);
  const other = openHost(scratch, hub, "other");
  const { hostId } = await other.join(undefined, { ownerEligible: false });
  await expect(renewOwnerChores({ ...on.options, hostId })).rejects.toThrow(
    `The recorded choice is for host ${on.hostId}, not ${hostId}`,
  );
  const eligible = () =>
    hub.admin.hosts().find((host) => host.hostId === hostId)?.ownerEligible;
  expect(eligible()).toBe(false);
  // Nor does a missing record take away what the Hub has.
  rmSync(ownerChoresStateFile(on.options.layout));
  await expect(
    renewOwnerChores({ ...on.options, hostId: on.hostId }),
  ).rejects.toThrow("no record of it");
});

test("the publisher token goes to no forge that the operator did not name", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const on = await openInstalled(scratch, hub);
  on.publish({ server: "https://forge.example" });
  rmSync(join(scratch.directory, "publisher.token.permissions"));
  const sent: string[] = [];
  const options = {
    ...on.options,
    readOAuthScopes: (_token: string, api: string) => {
      sent.push(api);
      return ["repo"];
    },
  };
  await expect(enableOwnerChores(options)).rejects.toThrow(
    "only with --forge-api",
  );
  await expect(
    enableOwnerChores({
      ...options,
      forgeApi: "https://forge.example.test/api/v3",
    }),
  ).rejects.toThrow("only with --forge-api");
  expect(sent).toEqual([]);
  const forgeApi = "https://forge.example/api/v3";
  await enableOwnerChores({ ...options, forgeApi });
  expect(sent).toEqual([forgeApi]);
});

test("a board outside GitHub needs the publisher's credential for that tracker", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const on = await openInstalled(
    scratch,
    hub,
    "issue_tracker:\n  adapter: linear\n  states:\n    done: Done\n",
  );
  await expect(enableOwnerChores(on.options)).rejects.toThrow(
    "names no team for it",
  );
  const tokenFile = join(scratch.directory, "linear.token");
  writePrivate(
    tokenFile,
    tokenText({
      token: `lin_api_${"b".repeat(40)}`,
      endsAt: Temporal.Instant.fromEpochMilliseconds(scratch.clock.now() + DAY),
    }),
  );
  on.publish({
    linear: { acme: { tokenFile, teams: { team: { repository: REPO } } } },
  });
  expect(await enableOwnerChores(on.options)).toMatchObject({
    checkedTokens: [REPO],
  });
  commitConfig(
    `${on.clone}-origin`,
    "issue_tracker:\n  adapter: jira\n  states:\n    done: Done\n",
  );
  await expect(enableOwnerChores(on.options)).rejects.toThrow(
    "holds no Jira credential",
  );
});

test("a repository whose default branch cannot be read stops the enable", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const on = await openInstalled(scratch, hub);
  rmSync(`${on.clone}-origin`, { recursive: true });
  await expect(enableOwnerChores(on.options)).rejects.toThrow(
    `Reading the default branch of ${REPO} failed`,
  );
  expect(hub.admin.hosts()).toMatchObject([
    { ownerEligible: false, grantRevision: 1 },
  ]);
  // Turning them off needs no repository.
  expect(await disableOwnerChores(on.options)).toMatchObject({
    ownerEligible: false,
  });
});

test("an origin that does not answer the opt-in fetch keeps no other git command of the clone waiting", async () => {
  using scratch = enrollmentScratch();
  const clone = writeClone(scratch.directory, LABELS);
  const connections: unknown[] = [];
  // Takes the connection and never answers, like a stalled forge.
  const silent = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: (socket) => void connections.push(socket),
      data() {
        // What git asks for gets no answer.
      },
    },
  });
  git(clone, [
    "remote",
    "set-url",
    "origin",
    `http://127.0.0.1:${silent.port}/w.git`,
  ]);
  const refused = () => Promise.reject(new Error("no lease is asked for"));
  const stop = new AbortController();
  const keeping = keepOwnerLeases(
    { repositories: { [REPO]: clone }, git: "git" },
    { acquireOwnerLease: refused, renewOwnerLease: refused },
    scratch.clock,
    () => undefined,
    stop.signal,
  );
  try {
    await eventually("the opt-in fetch", () => connections.length > 0);
    const read = cloneGit("git", clone, live(), 10_000);
    expect((await read(["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      "stale",
    );
  } finally {
    stop.abort();
    await keeping;
    silent.stop(true);
  }
}, 8_000);
