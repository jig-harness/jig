import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptBranch } from "@jig/protocol/attempt-branch";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import {
  hostAttempts,
  type HostPorts,
} from "../../packages/dispatcher/src/host/attempt.ts";
import { attemptRelease } from "../../packages/dispatcher/src/host/attempt-cleanup.ts";
import { removeTree } from "../../packages/dispatcher/src/host/dependencies.ts";
import type { Grant, HostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { runHost } from "../../packages/dispatcher/src/host/loop.ts";
import { openRunners } from "../../packages/dispatcher/src/host/runners.ts";
import { openSeats } from "../../packages/dispatcher/src/host/seats.ts";
import type { Offer } from "../../packages/dispatcher/src/host/slot.ts";
import { cleanupIdentity } from "../../packages/dispatcher/src/host/workspace-cleanup.ts";
import { git } from "../plugin/artifact.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  makeLoopConfig,
  makeLoopHarness,
  openDisk,
} from "./dispatcher-loop-fixture.ts";

const REPO = "sample/app";
const WORK = "issue:github.com:repo:12";
const TIME = 1_767_000_000_000;

function fixture(root: string) {
  const checkout = join(root, "clone");
  mkdirSync(checkout);
  git(checkout, ["init", "-q"]);
  writeFileSync(join(checkout, "tracked"), "committed\n");
  writeFileSync(join(checkout, ".gitignore"), "node_modules/\n");
  git(checkout, ["add", "."]);
  git(checkout, [
    "-c",
    "user.name=Jig",
    "-c",
    "user.email=jig@example.invalid",
    "commit",
    "-qm",
    "base",
  ]);
  const baseSha = git(checkout, ["rev-parse", "HEAD"]).trim();
  const target = {
    targetKind: "pickup",
    itemId: "12",
    baseBranch: "main",
    baseSha,
  } as const;
  const offer: Offer = {
    workId: WORK,
    repo: REPO,
    offerId: "offer",
    streamSeq: 1,
    actionKind: "pickup",
    evidenceRevision: 1,
    evaluationGeneration: 1,
    grantRevision: 1,
    offerExpiresAtMs: TIME + 1_000,
    target,
  };
  const grant: Grant = {
    instanceId: "instance",
    hostId: "1".repeat(32),
    incarnation: "boot",
    workId: WORK,
    attempt: 1,
    leaseId: "a".repeat(32),
    authorityGeneration: 1,
    evidenceRevision: 1,
    evaluationGeneration: 1,
    grantRevision: 1,
    leaseExpiresAtMs: TIME + 1_000,
    serverTimeMs: TIME,
    endsAtMs: TIME + 1_000,
    target,
  };
  let nowMs = TIME;
  const clock = { now: () => nowMs, sleep: async () => undefined };
  const config = {
    ...makeLoopConfig(
      join(root, "state"),
      "instance",
      {
        program: "/unused",
        packageDigest: `sha256:${"a".repeat(64)}`,
        manifestDigest: `sha256:${"a".repeat(64)}`,
      },
      [],
    ),
    repositories: { [REPO]: checkout },
  };
  const { ports, polls, tickFeed } = makeLoopHarness(config, clock);
  const slot = ports.slots.open();
  slot.write({ phase: "granted", offer, grant });
  const directory = join(config.attempts, grant.leaseId);
  mkdirSync(directory, { recursive: true });
  const tree = join(directory, "workspace");
  git(checkout, ["worktree", "add", "--detach", tree, baseSha]);
  const dependency = join(tree, "node_modules", "package");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(join(dependency, "index.js"), "installed\n");

  let released = false;
  let refusal: string | undefined;
  let listed = false;
  let signedHost = grant.hostId;
  let pruneAfter = TIME;
  const log: string[] = [];
  const hub = {
    ...ports.hub,
    hostId: () => signedHost,
    release: async () => {
      if (refusal) throw new HubRefusal(refusal, "release refused");
      released = true;
      return TIME;
    },
    gcCandidates: async () => ({
      repo: REPO,
      serverTimeMs: TIME,
      candidates: listed
        ? [
            {
              workId: WORK,
              branch: attemptBranch(WORK, grant.attempt),
              safeToPruneAfterAtMs: pruneAfter,
            },
          ]
        : [],
    }),
  } as HostHub;
  const shutdown = new AbortController().signal;
  const open = (over?: () => void, gitProgram = config.git) => {
    const input = {
      ...ports,
      config: { ...config, git: gitProgram },
      disk: openDisk(),
      hub,
      log: (event: string) => {
        log.push(event);
      },
      ...(over ? { over } : {}),
    } satisfies HostPorts;
    return hostAttempts(
      input,
      openSeats(
        config,
        () => true,
        () => undefined,
      ),
      openRunners({
        config,
        clock,
        unitSignIn: {},
        log: input.log,
        changed: () => undefined,
      }),
      shutdown,
    );
  };
  return {
    checkout,
    config,
    dependency,
    directory,
    grant,
    log,
    offer,
    open,
    released: () => released,
    refuseRelease: (code?: string) => {
      refusal = code;
    },
    list: (after = TIME) => {
      listed = true;
      pruneAfter = after;
    },
    signAs: (hostId: string) => {
      signedHost = hostId;
    },
    slot,
    lapse: (remove: () => Promise<void>) =>
      attemptRelease(
        {
          ...ports,
          config,
          disk: openDisk(),
          hub,
          log: (event) => void log.push(event),
        },
        () => ({ remove }),
        shutdown,
      ).leaveToLapse(slot, offer, grant)(),
    tree,
    follow: (signal: AbortSignal) => runHost({ ...ports, hub }, signal),
    polls,
    tickFeed,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

async function failRemovalAtRelease(host: ReturnType<typeof fixture>) {
  const attempt = host.open(() => chmodSync(host.config.attempts, 0));
  try {
    await attempt.release(host.slot, host.offer, host.grant, "completed");
  } finally {
    chmodSync(host.config.attempts, 0o700);
  }
}

test("a later pass reclaims an attempt whose release could not remove its directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-"));
  try {
    const host = fixture(root);
    await failRemovalAtRelease(host);
    expect(host.released()).toBe(true);
    expect(host.log).toContain("cleanup-failed");
    expect(existsSync(host.dependency)).toBe(true);

    const later = host.open();
    await later.sweepCleanup();
    expect(existsSync(host.dependency)).toBe(true);
    host.list(TIME + 1);
    await later.sweepCleanup();
    expect(existsSync(host.dependency)).toBe(true);
    host.list();
    await later.sweepCleanup();
    expect(existsSync(host.directory)).toBe(false);
    expect(git(host.checkout, ["worktree", "list"])).not.toContain(host.tree);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a lapsing attempt removes its unstarted workspace without the Hub", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-lapse-"));
  try {
    const host = fixture(root);
    let duringRemoval: unknown;
    await host.lapse(async () => {
      duringRemoval = host.slot.read();
      removeTree(host.directory);
    });
    // A dispatcher killed while it removes must not release the lease.
    expect(duringRemoval).toMatchObject({
      phase: "cleanup",
      waitForLapse: true,
    });
    expect(existsSync(host.directory)).toBe(false);
    expect(host.slot.read()).toBeUndefined();
    expect(host.released()).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a lapsing attempt records a workspace it could not remove", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-lapse-kept-"));
  try {
    const host = fixture(root);
    await host.lapse(() => Promise.reject(new Error("The directory is busy")));
    expect(host.log).toContain("cleanup-failed");
    expect(host.slot.read()).toMatchObject({
      phase: "cleanup",
      waitForLapse: true,
    });
    host.list();
    await host.open().sweepCleanup();
    expect(existsSync(host.directory)).toBe(false);
    expect(host.released()).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a lapsing attempt keeps a directory that replaced its workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-lapse-replaced-"));
  try {
    const host = fixture(root);
    host.slot.write({
      phase: "granted",
      offer: host.offer,
      grant: host.grant,
      workspace: {
        identity: cleanupIdentity(host.directory),
        setupEnded: true,
      },
    });
    renameSync(host.directory, `${host.directory}.moved`);
    mkdirSync(host.directory);
    const replacement = join(host.directory, "replacement");
    writeFileSync(replacement, "keep");
    await host.lapse(async () => removeTree(host.directory));
    expect(existsSync(replacement)).toBe(true);
    expect(host.slot.read()).toMatchObject({ phase: "cleanup" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lapse cleanup waits for Hub evidence without releasing the lease", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-lapse-"));
  try {
    const host = fixture(root);
    host.slot.write({
      phase: "cleanup",
      offer: host.offer,
      grant: host.grant,
      reason: "refused-before-launch",
      cleanup: {
        identity: cleanupIdentity(host.directory),
        exitObserved: true,
      },
      waitForLapse: true,
    });
    await host.open().sweepCleanup();
    expect(host.released()).toBe(false);
    expect(existsSync(host.dependency)).toBe(true);
    host.list();
    await host.open().sweepCleanup();
    expect(host.released()).toBe(false);
    expect(host.slot.read()).toBeUndefined();
    expect(existsSync(host.directory)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a running dispatcher collects the leftover without a restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-loop-"));
  try {
    const host = fixture(root);
    await failRemovalAtRelease(host);
    host.list();
    const stop = new AbortController();
    const done = host.follow(stop.signal);
    try {
      await eventually("the first feed poll", () => host.polls() > 0);
      expect(existsSync(host.dependency)).toBe(true);
      host.advance(60_000);
      host.tickFeed();
      await eventually("the later pass", () => !host.slot.read());
    } finally {
      stop.abort();
      await done;
    }
    expect(existsSync(host.directory)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the advisory reply leaves ownership, live or uncertain attempts and local holds intact", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-holds-"));
  try {
    const host = fixture(root);
    host.list();
    const later = host.open();
    // A signed advisory cannot authorize collecting a directory of an
    // attempt that did not record an acknowledged release.
    for (const phase of ["granted", "launched"] as const) {
      host.slot.write({ phase, offer: host.offer, grant: host.grant });
      await later.sweepCleanup();
      expect(existsSync(host.dependency)).toBe(true);
    }
    await failRemovalAtRelease(host);
    const keep = async () => {
      await later.sweepCleanup();
      expect(existsSync(host.dependency)).toBe(true);
    };
    host.signAs("2".repeat(32));
    await keep();
    host.signAs(host.grant.hostId);

    const publication = join(host.config.unpublished, host.grant.leaseId);
    mkdirSync(publication, { recursive: true });
    writeFileSync(join(publication, "result.json"), "{}");
    await keep();
    rmSync(publication, { recursive: true });

    const output = join(host.directory, "output");
    mkdirSync(output);
    writeFileSync(join(output, "unsent.patch"), "work");
    await keep();
    rmSync(output, { recursive: true });

    const unknown = join(host.directory, "other-workspace");
    mkdirSync(unknown);
    await keep();
    rmSync(unknown, { recursive: true });

    git(host.checkout, ["worktree", "lock", host.tree]);
    await keep();
    git(host.checkout, ["worktree", "unlock", host.tree]);

    const other = `${host.directory}.old`;
    renameSync(host.directory, other);
    mkdirSync(host.dependency, { recursive: true });
    await keep();
    rmSync(host.directory, { recursive: true });
    renameSync(other, host.directory);

    writeFileSync(join(host.tree, "tracked"), "work in progress");
    await keep();
    git(host.tree, ["add", "tracked"]);
    await keep();
    git(host.tree, [
      "-c",
      "user.name=Jig",
      "-c",
      "user.email=jig@example.invalid",
      "commit",
      "-qm",
      "only on this machine",
    ]);
    await keep();
    git(host.tree, ["reset", "--hard", "HEAD^"]);
    await keep();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an acknowledged release cannot supply missing proof that the worker ended", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-uncertain-"));
  try {
    const host = fixture(root);
    host.slot.write({
      phase: "launched",
      offer: host.offer,
      grant: host.grant,
    });
    await host
      .open()
      .release(host.slot, host.offer, host.grant, "host-shutdown", false);
    expect(host.released()).toBe(true);
    expect(host.slot.read()).toMatchObject({
      phase: "cleanup",
      cleanup: { exitObserved: false },
    });
    host.list();
    await host.open().sweepCleanup();
    expect(existsSync(host.dependency)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an uncertain release keeps the cleanup record until the Hub acknowledges it", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-release-"));
  try {
    const host = fixture(root);
    host.refuseRelease("not-found");
    await failRemovalAtRelease(host);
    expect(host.slot.read()).toMatchObject({ phase: "cleanup" });
    host.list();
    const later = host.open();
    await later.sweepCleanup();
    expect(existsSync(host.dependency)).toBe(true);
    host.refuseRelease();
    await later.sweepCleanup();
    expect(existsSync(host.directory)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup can prove the checkout's identity when release cannot read it", async () => {
  const root = mkdtempSync(
    join(tmpdir(), "jig-dispatcher-cleanup-inaccessible-"),
  );
  try {
    const host = fixture(root);
    chmodSync(host.config.attempts, 0);
    try {
      await host.open().release(host.slot, host.offer, host.grant, "completed");
    } finally {
      chmodSync(host.config.attempts, 0o700);
    }
    expect(host.released()).toBe(true);
    expect(host.slot.read()).toMatchObject({ phase: "cleanup" });
    host.list();
    await host.open().sweepCleanup();
    expect(existsSync(host.directory)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing directory can still have a worktree registration to collect", async () => {
  const root = mkdtempSync(
    join(tmpdir(), "jig-dispatcher-cleanup-registration-"),
  );
  try {
    const host = fixture(root);
    await failRemovalAtRelease(host);
    rmSync(host.directory, { recursive: true });
    expect(git(host.checkout, ["worktree", "list"])).toContain(host.tree);
    host.list();
    await host.open().sweepCleanup();
    expect(git(host.checkout, ["worktree", "list"])).not.toContain(host.tree);
    expect(host.slot.read()).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a completed setup with no possible launch can be collected after recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-prelaunch-"));
  try {
    const host = fixture(root);
    host.slot.write({
      phase: "granted",
      offer: host.offer,
      grant: host.grant,
      workspace: { setupEnded: true },
    });
    const recovered = host.open(() => chmodSync(host.config.attempts, 0));
    try {
      await recovered.release(
        host.slot,
        host.offer,
        host.grant,
        "completed",
        false,
      );
    } finally {
      chmodSync(host.config.attempts, 0o700);
    }
    expect(existsSync(host.dependency)).toBe(true);
    host.list();
    await host.open().sweepCleanup();
    expect(existsSync(host.directory)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("releasing a recovered attempt preserves a replacement until verification", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-recovered-cleanup-"));
  try {
    const host = fixture(root);
    host.slot.write({
      phase: "granted",
      offer: host.offer,
      grant: host.grant,
      workspace: {
        identity: cleanupIdentity(host.directory),
        setupEnded: true,
      },
    });
    const moved = `${host.directory}.moved`;
    renameSync(host.directory, moved);
    mkdirSync(host.directory);
    const replacement = join(host.directory, "replacement");
    writeFileSync(replacement, "keep");
    await host
      .open()
      .release(host.slot, host.offer, host.grant, "completed", false);
    expect(existsSync(replacement)).toBe(true);
    host.list();
    await host.open().sweepCleanup();
    expect(existsSync(replacement)).toBe(true);
    rmSync(host.directory, { recursive: true });
    renameSync(moved, host.directory);
    await host.open().sweepCleanup();
    expect(existsSync(host.directory)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a replacement that appears while Git removes a worktree is kept", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-race-"));
  try {
    const host = fixture(root);
    await failRemovalAtRelease(host);
    host.list();
    const substitute = join(root, "git-substitute");
    writeFileSync(
      substitute,
      `#!/usr/bin/env bun
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const status = Bun.spawnSync([${JSON.stringify(requireUnshimmedGit())}, ...args], {
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
if (status.exitCode === 0 && args.includes("worktree") && args.includes("remove")) {
  const original = ${JSON.stringify(host.directory)};
  if (existsSync(original)) renameSync(original, original + ".moved");
  mkdirSync(original);
  writeFileSync(join(original, "replacement"), "keep");
}
process.exitCode = status.exitCode;
`,
      { mode: 0o700 },
    );
    await host.open(undefined, substitute).sweepCleanup();
    expect(existsSync(join(host.directory, "replacement"))).toBe(true);
    expect(host.slot.read()).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unused Git filters and unrelated attributes do not hold a clean checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-"));
  try {
    const host = fixture(root);
    git(host.checkout, ["config", "filter.jig-test.clean", "false"]);
    // Enumerating every attribute for both tracked paths exceeds the Git
    // command's output limit even though none of them applies a filter.
    const unrelated = Array.from(
      { length: 2_100 },
      (_, number) => `* jig-metadata-${number}=${"x".repeat(1_100)}\n`,
    ).join("");
    writeFileSync(join(host.checkout, ".git", "info", "attributes"), unrelated);
    await failRemovalAtRelease(host);
    host.list();

    await host.open().sweepCleanup();

    expect(existsSync(host.directory)).toBe(false);
    expect(host.slot.read()).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an applicable Git filter holds the checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "jig-dispatcher-cleanup-"));
  try {
    const host = fixture(root);
    git(host.checkout, ["config", "filter.jig-test.clean", "false"]);
    const attributes = join(host.checkout, ".git", "info", "attributes");
    writeFileSync(attributes, "tracked filter=jig-test\n");
    await failRemovalAtRelease(host);
    host.list();

    const dispatcher = host.open();
    await dispatcher.sweepCleanup();
    expect(existsSync(host.dependency)).toBe(true);

    rmSync(attributes);
    await dispatcher.sweepCleanup();
    expect(existsSync(host.directory)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
