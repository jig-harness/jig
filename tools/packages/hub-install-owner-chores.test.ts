// Scope: owner chores on an installed single-machine host: the per-repository
// opt-in switches, the token-rights preflight, the operator enable/disable
// and renewal flow, and the host acquiring an owner lease for an opted-in repo.
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { acquireOwnerLeases } from "../../packages/dispatcher/src/host/owner-chores.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import {
  disableOwnerChores,
  enableOwnerChores,
  ownerChoresStateFile,
  ownerChoresStatus,
  readOwnerChoresState,
  renewOwnerChores,
  requiredPublisherRights,
  type OwnerChoresAdmin,
} from "../hub-install/owner-chores.ts";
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

function writeClone(dir: string, config: string, name = "clone"): string {
  const clone = join(dir, name);
  mkdirSync(join(clone, ".config"), { recursive: true });
  writeFileSync(join(clone, ".config/jig.yaml"), config);
  return clone;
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
  expect(all).toEqual({ labels: true, notices: true, board: true });
  expect(ownerChoreNames(all)).toEqual(["labels", "notices", "board"]);
  const none = parseOwnerChores("repository:\n  base_branch: main\n");
  expect(hasOwnerChores(none)).toBe(false);
  expect(
    parseOwnerChores(
      "issue_tracker:\n  github:\n    states_from: project\n    project: https://github.com/orgs/acme/projects/1\n",
    ).board,
  ).toBe(true);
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

test("an opted-in host receives --owner-eligible, keeps it across renewal, and acquires an owner lease", async () => {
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
  expect(
    requiredPublisherRights(
      parseOwnerChores(readFileSync(join(clone, ".config/jig.yaml"), "utf8")),
    ),
  ).toEqual({
    issues: "write",
    pull_requests: "write",
    contents: "write",
    projects: "write",
  });
  expect(hub.admin.hosts()).toMatchObject([
    { hostId, ownerEligible: true, grantRevision: 2 },
  ]);
  expect(readOwnerChoresState(ownerChoresStateFile(layout)).ownerEligible).toBe(
    true,
  );

  // The host learns its new grant revision, then acquires the owner lease of
  // the repository whose .config/jig.yaml opts into the chores.
  await host.status();
  expect(host.state.current().grantRevision).toBe(2);
  const client = hostHub(host.state, scratch.clock);
  const attempts = await acquireOwnerLeases(
    parseHostConfig(
      JSON.parse(readFileSync(hostConfig, "utf8")) as Record<string, unknown>,
    ),
    client,
  );
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toMatchObject({
    repo: REPO,
    chores: ["labels", "notices", "board"],
    lease: {
      repo: REPO,
      ownerGeneration: 1,
      leaseExpiresAtMs: scratch.clock.now() + 5 * 60_000,
      drainMarginMs: 60_000,
    },
  });
  expect(
    hub.hub.hostCapacityFacts(hostId, scratch.clock.now()).ownerLeaseRepos,
  ).toEqual([REPO]);
  // Another repository outside the host's scope is refused.
  await expect(client.acquireOwnerLease("sample/other")).rejects.toMatchObject({
    code: "outside-scope",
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
  await expect(client.acquireOwnerLease(REPO)).rejects.toMatchObject({
    code: "owner-ineligible",
  });
  expect(scope.repositories).toContain(REPO);
});
