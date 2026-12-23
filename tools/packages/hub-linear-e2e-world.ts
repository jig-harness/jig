// Scope: full end-to-end Hub + stand-in Linear + stand-in GitHub test world
// and killable child-host runner for Linear pickup, claim, PR, and settlement tests.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  readSources,
  readSourceSecrets,
} from "../../packages/hub/src/program/sources-config.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { isRecord } from "../../plugin/shared/guards.ts";
import { openTracker } from "./after-merge-forge.ts";
import { openForge } from "./first-run-forge.ts";
import { enrollHostDirect } from "./hub-direct-enrollment-fixture.ts";
import {
  enrollmentScratch,
  openHub,
  request as joinRequest,
} from "./hub-enrollment-fixture.ts";
import { SCOPE } from "./hub-offers-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openSources, sourcesConfig } from "./hub-sources-fixture.ts";
import {
  LINEAR_WRITE_KEY_A,
  ORG_A,
  REPO,
  REPO_ID,
  startStandInLinearServer,
  TEAM_A,
} from "./hub-linear-e2e-fixture.ts";

export const HOST_PACKAGE = "c".repeat(64);
const INSTANCE = "linear-e2e-hub";
const GH_TOKEN = "ghp_linear_e2e_forge_token_001";

/** Fake `gh` binary that routes `gh api --method GET repos/<repo>/<path>` to our stand-in forge. */
function makeGhShim(dir: string, forgeApi: string): string {
  const path = join(dir, "gh-shim");
  writeFileSync(
    path,
    `#!/usr/bin/env bash
set -euo pipefail
url="${forgeApi}/\${@: -1}"
exec curl -fsS -H "Authorization: Bearer ${GH_TOKEN}" "$url"
`,
    { mode: 0o755 },
  );
  return path;
}

export async function openE2eWorld(approval: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "jig-linear-full-"));
  const linear = startStandInLinearServer();
  const forge = openForge(join(dir, "forge"), REPO, GH_TOKEN);
  const tracker = openTracker(forge, REPO);
  const apis = await openSources(INSTANCE);
  apis.showPulls(tracker.read, tracker.openPulls);
  apis.state.base = forge.baseSha;
  apis.state.branches = { main: forge.baseSha };

  const rawSources = sourcesConfig(dir, apis.registry);
  writeFileSync(rawSources.linear.tokenFile, `${LINEAR_WRITE_KEY_A}\n`, {
    mode: 0o600,
  });
  const { webhookSecretFiles: _omit, ...linearNoHooks } = rawSources.linear;
  const parsedSources = readSources({
    ...rawSources,
    linear: {
      ...linearNoHooks,
      callsPerHour: 1000,
      pickupLabel: "ready-for-hub",
      teamRepositories: { [TEAM_A]: REPO_ID },
    },
  });
  const secrets = readSourceSecrets(parsedSources);

  const scratch = enrollmentScratch({ realTime: true });
  const hub = await openHub(scratch, INSTANCE, {
    repositories: [{ repositoryId: REPO_ID, repoId: REPO }],
    pickupLabels: ["ready-for-hub"],
  });
  const storage = hub.hub as unknown as RecoveredHubStorage;
  const clock = createScriptedClock({ wallMs: scratch.clock.now() });

  const routedFetch = async (url: string, init?: RequestInit) => {
    const { host, pathname, search } = new URL(url);
    if (host === "api.linear.app")
      return await fetch(new URL(pathname + search, linear.url), init);
    return await fetch(
      new URL(
        `/${host}${pathname}${search}`,
        apis.start.env.JIG_TEST_SOURCES_URL,
      ),
      init,
    );
  };

  const intake = connectSources({
    config: parsedSources,
    secrets,
    instanceId: INSTANCE,
    storage,
    clock,
    fetch: routedFetch,
    onDefect: () => undefined,
  });

  await enrollHostDirect(scratch, hub, { ...joinRequest, scope: SCOPE });
  await hub.hub.addPartition(repoPartition("github.com", REPO_ID));
  await hub.hub.addPartition(trackerPartition("github.com"));
  await hub.hub.addPartition(trackerPartition(ORG_A));

  const stateDir = join(scratch.directory, "host");
  const ghTokenFile = join(stateDir, "gh.token");
  const linearTokenFile = join(stateDir, "linear-a.token");
  writeFileSync(ghTokenFile, `${GH_TOKEN}\n`, { mode: 0o600 });
  writeFileSync(linearTokenFile, `${LINEAR_WRITE_KEY_A}\n`, { mode: 0o600 });
  writeFileSync(
    join(stateDir, "publisher.json"),
    JSON.stringify({
      repositories: [REPO],
      tokenFile: ghTokenFile,
      committer: { name: "Jig", email: "jig@example.test" },
      approval,
      server: forge.server,
      linear: {
        [ORG_A]: {
          tokenFile: linearTokenFile,
          endpoint: linear.url,
          teams: {
            [TEAM_A]: {
              repository: REPO,
              claim: { state: "In Progress", assignee: "viewer" },
              settleState: "Done",
            },
          },
        },
      },
    }),
    { mode: 0o600 },
  );

  const ghShim = makeGhShim(dir, `${forge.server}/api/v3`);
  const hostConfigFile = join(dir, "host.json");
  writeFileSync(
    hostConfigFile,
    JSON.stringify({
      instance: INSTANCE,
      state: stateDir,
      harness: {
        program: "/usr/bin/true",
        manifestDigest: `sha256:${"a".repeat(64)}`,
        packageDigest: `sha256:${"b".repeat(64)}`,
      },
      repositories: { [REPO]: join(dir, "forge", "clone") },
      execution: {
        model: "claude-opus-5-5",
        procedure: "do-item",
        minutes: 10,
      },
      git: "/usr/bin/git",
      gh: ghShim,
    }),
  );

  const patchFile = join(dir, "fix.patch");
  writeFileSync(patchFile, forge.patchOf("Fixed queue.\n", "main"));

  const currentHost = () => {
    const active = storage
      .enrollments()
      .find((e) => e.role === "dispatcher" && e.status === "active");
    if (!active) throw new HubFixtureError("No active host enrollment");
    return active;
  };

  async function pollLinear() {
    await clock.advance(1_000);
    for (const issue of linear.issues.values()) {
      if (issue.orgId !== ORG_A || issue.teamId !== TEAM_A) continue;
      await intake.issues?.refresher.refresh({
        partition: trackerPartition(ORG_A),
        target: JSON.stringify([TEAM_A, issue.id]),
      });
    }
  }

  async function offerPickup(issueId: string) {
    await pollLinear();
    const host = currentHost();
    const partition = trackerPartition(ORG_A);
    const target = JSON.stringify([TEAM_A, issueId]);
    const workId = `issue:${ORG_A}:${TEAM_A}:${issueId}`;
    const watermarks = storage.pickupWork({
      partition,
      repositoryIds: [TEAM_A],
      label: "ready-for-hub",
      workIdOf: (item) => `issue:${ORG_A}:${TEAM_A}:${JSON.parse(item)[1]}`,
      host,
    });
    const found = watermarks.issues.find((i) => i.workId === workId);
    if (!found)
      throw new HubFixtureError(`Pickup issue ${workId} not found in storage`);
    const offered = await storage.offerWork({
      workId,
      target: JSON.stringify([partition, target]),
      targets: [
        {
          kind: "tracker-assignment",
          sourceInstanceId: ORG_A,
          workspaceId: TEAM_A,
          itemId: issueId,
        },
      ],
      publishTo: { sourceInstanceId: "github.com", repositoryId: REPO_ID },
      inputs: [{ partition, target, watermark: found.watermark }],
      evidenceRevision: found.watermark,
      offerId: crypto.randomUUID().replaceAll("-", ""),
      hostId: host.hostId,
      boot: host.boot,
      grantRevision: host.grantRevision,
      repo: REPO,
      actionKind: "pickup",
      offered: {
        targetKind: "pickup",
        itemId: issueId,
        baseSha: forge.baseSha,
        baseBranch: "main",
      },
      lifetimeMs: 600_000,
    });
    if (!offered.ok)
      throw new HubFixtureError(`offerWork refused: ${offered.code}`);
  }

  async function recordMergedPr(prNumber: number) {
    await intake.issues?.refresher.refresh({
      partition: repoPartition("github.com", REPO_ID),
      target: JSON.stringify(["pull", prNumber]),
    });
  }

  async function offerFollowup(prNumber: number) {
    const due = storage.followupsToOffer("github.com", REPO_ID);
    const pullId = `pull:github.com:${REPO_ID}:${prNumber}`;
    expect(due).toContain(pullId);
    const host = currentHost();
    const res = await storage.offerFollowup({
      workId: pullId,
      hostId: host.hostId,
      boot: host.boot,
      grantRevision: host.grantRevision,
      offerId: crypto.randomUUID().replaceAll("-", ""),
      lifetimeMs: 600_000,
    });
    if (!res.ok)
      throw new HubFixtureError(`offerFollowup refused: ${res.code}`);
  }

  /** Decide on the work as its owner does on the dashboard. */
  async function decide(
    action: "retry" | "release",
    workId: string,
    holdId?: string,
  ) {
    const requestId = `${action}-${crypto.randomUUID()}`;
    const res = await storage.decideViewerWork(requestId, (rows) => {
      const err = rows.record({
        requestId,
        key: requestId,
        principalId: "owner",
        principalKind: "human",
        workId,
        attempt: null,
        action,
        requestRevision: 1,
        repoId: REPO,
        arguments: holdId
          ? { holdId }
          : { attempt: rows.workState(workId)?.newestAttempt },
        reason: null,
        payloadDigest: `sha256:${"0".repeat(64)}`,
        outcome: { ok: true },
      });
      if (err)
        throw new HubFixtureError(`${action} refused: ${JSON.stringify(err)}`);
      return { keep: true, value: true };
    });
    if (!res.ok)
      throw new HubFixtureError(`decideViewerWork refused: ${res.code}`);
  }

  const grantRetry = (workId: string) => decide("retry", workId);

  /** Lift the hold that an agent's refusal left on the work. */
  async function releaseRefusal(workId: string) {
    const hold = storage.workItem(workId, [REPO_ID])?.refusalHold;
    if (!hold) throw new HubFixtureError(`No refusal holds ${workId}`);
    await decide("release", workId, hold.requestId);
  }

  return {
    dir,
    linear,
    forge,
    tracker,
    hub,
    storage,
    intake,
    hostConfigFile,
    stateDir,
    patchFile,
    pollLinear,
    recordMergedPr,
    offerPickup,
    offerFollowup,
    grantRetry,
    releaseRefusal,
    /** Both reports of an attempt name what it used, whichever process sent them. */
    expectMeasured(attempt: number) {
      using db = new Database(hub.config.databasePath, { readonly: true });
      expect(
        db
          .query(
            `SELECT json_extract(details,'$.resultKind'),run_id IS NOT NULL,coverage FROM observation
              WHERE p='work' AND attempt_no=? AND substr(event_id,1,10)='["result",' ORDER BY 1`,
          )
          .values(attempt),
      ).toEqual([
        ["proposal", 1, "complete"],
        ["terminal", 1, "complete"],
      ]);
    },
    async [Symbol.asyncDispose]() {
      await linear[Symbol.asyncDispose]();
      forge.stop();
      await apis[Symbol.asyncDispose]();
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function approveWaitingLine(line: string, approveIn: string) {
  try {
    const raw: unknown = JSON.parse(line);
    const parsed = isRecord(raw) ? raw : {};
    if (
      parsed.event !== "waiting" ||
      parsed.for !== "approval" ||
      typeof parsed.reason !== "string" ||
      !parsed.reason.startsWith("approve ")
    )
      return;
    const id = parsed.reason.slice("approve ".length);
    const pubs = openPublications(join(approveIn, "publisher"));
    const target = pubs.waiting().find(({ prepared }) => prepared.id === id);
    target?.publication.approve(id, Temporal.Now.instant().epochMilliseconds);
  } catch {
    // Non-JSON line.
  }
}

export async function runChildHost(
  input: Record<string, unknown>,
  options: {
    readonly onSpawn?: (child: Bun.Subprocess) => void;
    readonly approveIn?: string;
  } = {},
) {
  const inputFile = join(
    mkdtempSync(join(tmpdir(), "jig-linear-run-")),
    "input.json",
  );
  writeFileSync(inputFile, JSON.stringify(input));
  const script = join(import.meta.dir, "hub-linear-e2e-host.ts");
  const child = Bun.spawn([process.execPath, script, inputFile], {
    stdout: "pipe",
    stderr: "pipe",
  });
  options.onSpawn?.(child);
  const stdoutLines: string[] = [];
  const reader = (async () => {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of child.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        stdoutLines.push(line);
        if (options.approveIn) approveWaitingLine(line, options.approveIn);
      }
    }
  })();
  const stderrPromise = new Response(child.stderr).text();
  const exitCode = await child.exited;
  await reader;
  const stderr = await stderrPromise;
  rmSync(join(inputFile, ".."), { recursive: true, force: true });
  return {
    exitCode,
    stdout: stdoutLines.join("\n"),
    stderr,
    stdoutLines,
    killed: exitCode !== 0,
  };
}
