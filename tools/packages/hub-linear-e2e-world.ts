// Scope: full end-to-end Hub + stand-in Linear + stand-in GitHub test world
// and killable child-host runner for Linear pickup, claim, PR, and settlement tests.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyFingerprint } from "../../packages/protocol/src/host-proof.ts";
import {
  randomId,
  randomToken,
} from "../../packages/protocol/src/hub-client.ts";
import {
  exportKey,
  freshKeys,
  type JoinRequest,
} from "../../packages/dispatcher/src/enrollment/join.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { secretHash } from "../../packages/hub/src/identity/context.ts";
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
import { hostPartition } from "../../packages/hub/src/storage/records.ts";
import { isRecord } from "../../plugin/shared/guards.ts";
import { openTracker } from "./after-merge-forge.ts";
import { openForge } from "./first-run-forge.ts";
import {
  enrollmentScratch,
  openHub,
  request as joinRequest,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { SCOPE } from "./hub-offers-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { openSources, sourcesConfig } from "./hub-sources-fixture.ts";
import { openTrace, type Trace } from "./hub-linear-e2e-trace.ts";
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

/** Enroll a host directly through Hub storage so test setup does not race
 * the HTTP challenge lane's 2 s real-time deadline on a loaded runner. */
async function enrollHostDirect(
  scratch: Scratch,
  hub: TestHub,
  asked: JoinRequest,
  folder = "host",
) {
  const keys = freshKeys();
  const fingerprints = {
    keyFingerprint: keyFingerprint(keys.publicKey),
    encryptionKeyFingerprint: keyFingerprint(keys.encryptionPublicKey),
  };
  const started = await hub.hub.startJoin({
    joinId: randomId(),
    pollTokenHash: secretHash(randomToken()),
    userCode: "ABCDEFGH",
    role: asked.role,
    hostKind: asked.hostKind,
    totalSlots: asked.totalSlots,
    label: asked.label,
    requestedScope: asked.scope,
    publicKey: keys.publicKey,
    encryptionPublicKey: keys.encryptionPublicKey,
    ...fingerprints,
    challenge: randomToken(),
  });
  if (!started.ok)
    throw new HubFixtureError(`startJoin refused: ${started.code}`);
  const approval = await hub.admin.approve({
    userCode: started.join.userCode,
    ...fingerprints,
    ownerEligible: true,
    actor: "operator",
  });
  const { hostId } = approval;
  if (!hostId) throw new HubFixtureError("join approval returned no hostId");
  const part = await hub.hub.addPartition(hostPartition(hostId));
  if (!part.ok) throw new HubFixtureError(`addPartition refused: ${part.code}`);
  const incarnation = randomId();
  const credentialId = randomId();
  const credentialSecret = randomToken();
  const redeemed = await hub.hub.redeemJoin({
    joinId: started.join.joinId,
    boot: incarnation,
    credentialId,
    credentialHash: secretHash(credentialSecret),
  });
  if (!redeemed.ok)
    throw new HubFixtureError(`redeemJoin refused: ${redeemed.code}`);
  const propagated = await hub.hub.propagateGrant(hostId);
  if (!propagated.ok)
    throw new HubFixtureError(`propagateGrant refused: ${propagated.code}`);
  const state = openEnrollmentState(
    join(scratch.directory, folder),
    hub.pin.instanceId,
  );
  state.write({
    version: 1,
    hubUrl: hub.pin.hubUrl,
    instanceId: hub.pin.instanceId,
    hubKeyFingerprint: hub.pin.hubKeyFingerprint,
    recoveryEpoch: hub.hub.fence.recoveryEpoch,
    hostId,
    role: asked.role,
    credentialId,
    credentialSecret,
    privateKey: exportKey(keys.signing),
    incarnation,
    authorityGeneration: 1,
    grantRevision: redeemed.enrollment.grantRevision,
    grantExpiresAtMs: redeemed.enrollment.grantExpiresAtMs,
    scope: redeemed.enrollment.scope,
  });
}

/** `tellAtMs`: when to tell where the test stands, counted from here. */
export async function openE2eWorld(
  approval: boolean,
  tellAtMs: readonly number[] = [],
  /** A stand-in Jira beside the other two: its address, and its parts of the
   * Hub's and of the publisher's settings. */
  jira?: {
    readonly url: string;
    readonly partition: string;
    /** As the Hub storage names them. */
    readonly projects: readonly string[];
    readonly sources: (dir: string) => object;
    readonly publisher: (dir: string) => object;
  },
) {
  await using setup = new AsyncDisposableStack();
  const scratch = setup.use(enrollmentScratch({ realTime: true }));
  const stateDir = join(scratch.directory, "host");
  const trace = openTrace(stateDir);
  using reportsDuringSetup = new DisposableStack();
  reportsDuringSetup.use(trace.tellAt(...tellAtMs));
  const dir = mkdtempSync(join(tmpdir(), "jig-linear-full-"));
  setup.defer(() => rmSync(dir, { recursive: true, force: true }));
  const linear = setup.use(startStandInLinearServer());
  const forge = openForge(join(dir, "forge"), REPO, GH_TOKEN);
  setup.defer(() => forge.stop());
  const tracker = openTracker(forge, REPO);
  const apis = setup.use(await openSources(INSTANCE));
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
    ...jira?.sources(dir),
  });
  const secrets = readSourceSecrets(parsedSources);

  const hub = setup.use(
    await openHub(scratch, INSTANCE, {
      watched: trace.watched,
      repositories: [{ repositoryId: REPO_ID, repoId: REPO }],
      pickupLabels: ["ready-for-hub"],
      ...(jira ? { jiraProjects: jira.projects } : {}),
    }),
  );
  const storage = hub.hub as unknown as RecoveredHubStorage;
  const clock = createScriptedClock({ wallMs: scratch.clock.now() });

  const routedFetch = async (url: string, init?: RequestInit) => {
    const { host, pathname, search } = new URL(url);
    if (host === "api.linear.app")
      return await fetch(new URL(pathname + search, linear.url), init);
    if (jira && host === "api.atlassian.com")
      return await fetch(new URL(pathname + search, jira.url), init);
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
  if (jira) await hub.hub.addPartition(jira.partition);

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
      ...jira?.publisher(stateDir),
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
    await offerIssue(ORG_A, TEAM_A, issueId, "ready-for-hub");
  }

  /** Offer an issue that the Hub has read, as its evaluation does. */
  async function offerIssue(
    source: string,
    project: string,
    issueId: string,
    label: string,
    hostId = currentHost().hostId,
  ) {
    const host = storage.enrollments().find((e) => e.hostId === hostId);
    if (!host) throw new HubFixtureError(`No host ${hostId}`);
    const partition = trackerPartition(source);
    const target = JSON.stringify([project, issueId]);
    const workId = `issue:${source}:${project}:${issueId}`;
    const watermarks = storage.pickupWork({
      partition,
      repositoryIds: [project],
      label,
      workIdOf: (item) => `issue:${source}:${project}:${JSON.parse(item)[1]}`,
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
          sourceInstanceId: source,
          workspaceId: project,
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

  /** Another dispatcher of the same Hub, with the same settings. */
  async function addHost(label: string) {
    const known = new Set(storage.enrollments().map((e) => e.hostId));
    await enrollHostDirect(
      scratch,
      hub,
      { ...joinRequest, scope: SCOPE, label },
      label,
    );
    const added = storage.enrollments().find((e) => !known.has(e.hostId));
    if (!added) throw new HubFixtureError("No second host enrolled");
    const folder = mkdtempSync(join(dir, `${label}-`));
    const file = join(folder, "host.json");
    const first = JSON.parse(readFileSync(hostConfigFile, "utf8"));
    const second = join(scratch.directory, label);
    copyFileSync(
      join(stateDir, "publisher.json"),
      join(second, "publisher.json"),
    );
    writeFileSync(file, JSON.stringify({ ...first, state: second }));
    return {
      ...{ dir: folder, hostConfigFile: file, hostId: added.hostId },
      publisherFile: join(second, "publisher.json"),
    };
  }

  trace.enter("the test starts");
  const reports = reportsDuringSetup.move();
  const resources = setup.move();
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
    trace,
    patchFile,
    pollLinear,
    recordMergedPr,
    offerPickup,
    offerIssue,
    addHost,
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
      reports.dispose();
      await resources.disposeAsync();
    },
  };
}

export function approveWaitingLine(
  line: string,
  approveIn: string,
  trace?: Trace,
) {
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
    trace?.note(target ? "the test approved it" : "the test found it nowhere");
  } catch (error) {
    // Non-JSON line, or an approval that failed: the host waits on for it.
    if (!(error instanceof SyntaxError))
      trace?.note(`the test could not approve it: ${String(error)}`);
  }
}

export async function runChildHost(
  input: Record<string, unknown>,
  options: {
    readonly onSpawn?: (child: Bun.Subprocess) => void;
    readonly approveIn?: string;
    readonly trace?: Trace;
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
  const { trace } = options;
  const name = `the host process ${child.pid} (${String(input.mode)})`;
  trace?.enter(`${name} runs`);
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
        trace?.host(line);
        if (options.approveIn)
          approveWaitingLine(line, options.approveIn, trace);
      }
    }
  })();
  const stderrPromise = new Response(child.stderr).text();
  const exitCode = await child.exited;
  trace?.enter(`${name} ended with ${exitCode}, its output is still read`);
  await reader;
  const stderr = await stderrPromise;
  trace?.enter(`the test goes on after ${name}`);
  rmSync(join(inputFile, ".."), { recursive: true, force: true });
  return {
    exitCode,
    stdout: stdoutLines.join("\n"),
    stderr,
    stdoutLines,
    killed: exitCode !== 0,
  };
}
