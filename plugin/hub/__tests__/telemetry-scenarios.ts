/**
 * Runs of the hub over fixtures, for the emission-coverage test: webhook
 * intake and its apply, the change feed held and woken, the host protocol,
 * a host's read, the sweep and the re-validation, the redrive, a defect,
 * and the process adapter's jobs, sources and sinks. Each run emits through
 * one recorder, which keeps every metric name, the export form of every
 * other record, and the local log's lines.
 */
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import type { FakePorts } from "../core/__tests__/fake-ports.ts";
import { fakePorts } from "../core/__tests__/fake-ports.ts";
import {
  context as redriveContext,
  entry,
  fakeGithub,
} from "../core/__tests__/redrive-fakes.ts";
import { intakeHarness } from "../core/__tests__/webhook-harness.ts";
import { applyHandler } from "../core/apply-deliveries.ts";
import { signalingStorage } from "../core/change-wait.ts";
import { hostChanges } from "../core/changes.ts";
import {
  generateIdentity,
  hashText,
  openIdentity,
  randomToken,
} from "../core/host-crypto.ts";
import { observedHostRoutes } from "../core/host-observed.ts";
import type { Authorized } from "../core/host-operations.ts";
import { approveJoin, openJoin, redeemJoin } from "../core/host-operations.ts";
import { beginQuarantine, QUARANTINE_MS } from "../core/claims.ts";
import { hostRoutes } from "../core/host-routes.ts";
import { DRIVE_POLLS_KIND } from "../core/host-wire.ts";
import { DRAIN_MS } from "../core/claim-operations.ts";
import {
  beginOwnerRelease,
  completeOwnerUndo,
  requestOwnerUndo,
} from "../core/owner-control.ts";
import type { ObservabilityPort } from "../core/observability.ts";
import type { OutboundRequest } from "../core/outbound.ts";
import {
  DIRECTORY_PARTITION,
  repositoryPartition,
} from "../core/partitions.ts";
import type { HubPorts } from "../core/ports.ts";
import { FIRST_PAGE, REDRIVE_JOB, redriveHandler } from "../core/redrive.ts";
import type { HubResponse } from "../core/serving.ts";
import { runUnit, type UnitContext } from "../core/unit.ts";
import { APPLY_JOB } from "../core/webhooks.ts";
import { hostWorldReader } from "../core/world-host-read.ts";
import { type TargetWrite, writeWorld } from "../core/world-operations.ts";
import type { WorldReader } from "../core/world-reader.ts";
import { NO_LINEAR_ROWS } from "../storage/__tests__/linear-stubs.ts";
import {
  ACTIVE_JOB,
  reconciliationHandler,
  SWEEP_JOB,
} from "../core/world-scheduling.ts";
import { processChanges } from "../process/changes.ts";
import { processScheduling } from "../process/scheduling.ts";
import { countSources } from "../process/observe.ts";
import { observedRunner } from "../process/job-runs.ts";
import {
  processObservability,
  type TelemetryRecord,
  tappedObservability,
} from "../process/observability.ts";
import { hubSinks } from "../process/sinks.ts";
import { openHubSqlite } from "../process/sqlite.ts";
import { createStorage } from "../storage/storage.ts";

const REPOSITORY = "acme/widgets";
const PARTITION = repositoryPartition(REPOSITORY);
const HEAD = "a".repeat(40);
const encoder = new TextEncoder();
const DAY_MS = 24 * 60 * 60_000;

export interface Recorder {
  readonly port: ObservabilityPort;
  /** Every metric name emitted. */
  readonly metrics: Set<string>;
  /** The export form of every event, span and defect. */
  readonly records: TelemetryRecord[];
  /** The export form of every record, metrics included. */
  readonly exported: TelemetryRecord[];
  /** The local log's lines. */
  readonly lines: string[];
}

export function recorder(now: () => number = currentMs): Recorder {
  const metrics = new Set<string>();
  const records: TelemetryRecord[] = [];
  const exported: TelemetryRecord[] = [];
  const lines: string[] = [];
  const port = tappedObservability(
    processObservability((line) => lines.push(line), now),
    [
      (record) => {
        exported.push(record);
        if (record.kind === "metric") metrics.add(record.name);
        else records.push(record);
      },
    ],
    now,
  );
  return { port, metrics, records, exported, lines };
}

/** Polls `done` until it holds, or fails after five seconds. */
async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = currentMs() + 5_000;
  while (!done()) {
    if (currentMs() > deadline)
      throw new Error(`${what} did not happen within 5 seconds`);
    await new Promise((resume) => setTimeout(resume, 5));
  }
}

function authorized(host: string): Authorized {
  return {
    host,
    request: {
      name: host,
      user: host,
      machineId: host,
      publicKey: "test",
      releaseAt: 0,
      version: "0.0.0",
      repositories: [REPOSITORY],
      queues: [],
    },
    scope: { repositories: [REPOSITORY], queues: [] },
    kind: "host",
    nextExpiresAt: null,
    revokedAt: null,
    enrolledAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
}

function pullPayload(at: number, action: string, secret = "") {
  return {
    action,
    repository: { full_name: REPOSITORY },
    pull_request: {
      number: 7,
      updated_at: Temporal.Instant.fromEpochMilliseconds(at).toString(),
      title: `Fix ${secret}`,
      body: secret,
      head: { sha: HEAD },
      draft: false,
      labels: [],
      state: "open",
    },
  };
}

function unit<T>(
  ports: Pick<HubPorts, "clock" | "observability">,
  name: string,
  work: (context: UnitContext) => Promise<Outcome<T>>,
) {
  return runUnit(ports, { name, timeoutMs: 30_000 }, work);
}

/** Enrolls the host `host` in `ports`' directory; its credential. */
async function enroll(ports: HubPorts, host: string): Promise<string> {
  const credential = randomToken();
  const scope = { repositories: [REPOSITORY], queues: [] };
  const request = {
    ...scope,
    name: host,
    user: host,
    machineId: host,
    version: "0.1.0",
    releaseAt: ports.clock.now(),
    publicKey: "test-key",
  };
  const now = ports.clock.now();
  const directory = <I, R>(
    op: Parameters<typeof ports.storage.run<I, R>>[2],
    input: I,
  ) =>
    unit(ports, "test:enroll", (context) =>
      ports.storage.run(context, DIRECTORY_PARTITION, op, input),
    );
  await directory(openJoin, {
    code: "ABCD2345",
    request,
    expiresAt: now + 60_000,
    pollHash: "poll",
    address: "127.0.0.1",
  });
  await directory(approveJoin, {
    code: "ABCD2345",
    now,
    actor: "admin",
    grant: "grant",
    refused: false,
    scope,
    fingerprint: host,
  });
  await directory(redeemJoin, {
    code: "ABCD2345",
    now,
    grant: "grant",
    host,
    request,
    scope,
    credentialHash: await hashText(credential),
    watchHash: await hashText(randomToken()),
    expiresAt: now + DAY_MS,
  });
  return credential;
}

/**
 * Webhook intake (a signed delivery that holds `secret` in its text, one
 * with a bad signature), its apply, the change feed held and woken by it,
 * an expired cursor, and the host protocol's calls (a report with the
 * polls a host's drive passes did not make, a refused hello).
 */
export async function intakeAndFeed(
  rec: Recorder,
  secret: string,
): Promise<void> {
  const harness = intakeHarness();
  try {
    const changes = processChanges(harness.ports, 60_000);
    let waits = 0;
    Object.assign(harness.ports, {
      observability: rec.port,
      storage: signalingStorage(harness.ports.storage, changes),
      changes: {
        moved: changes.moved,
        wait: (...args: Parameters<typeof changes.wait>) => {
          waits += 1;
          return changes.wait(...args);
        },
      },
    });
    const ports: FakePorts = harness.ports;
    const identity = await openIdentity(await generateIdentity());
    const feed = hostChanges({ ports, identity });
    const auth = authorized("host");
    const call = (body: Record<string, unknown>) =>
      unit(ports, "host:/v1/changes", (context) => feed(context, auth, body));
    const answer = (sent: Outcome<HubResponse>) =>
      sent.ok ? (JSON.parse(sent.value.body) as { cursor?: string }) : {};
    const target = { kind: "pull", repository: REPOSITORY, pull: 7 };
    const first = answer(await call({ targets: [target] }));
    const held = call({
      targets: [target],
      cursor: first.cursor,
      holdMs: 20_000,
    });
    await until(() => waits > 0, "the held call's wait");
    await harness.github(
      pullPayload(ports.clock.now(), "opened", secret),
      "d1",
      {
        event: "pull_request",
      },
    );
    await harness.github(
      pullPayload(ports.clock.now(), "edited", secret),
      "d1",
      {
        secret: "not-the-secret",
        event: "pull_request",
      },
    );
    ports.advance(1_500);
    await unit(ports, "job:webhooks:apply", (context) =>
      applyHandler(ports, (_context, after) =>
        ok([PARTITION].filter((name) => name > after)),
      )(context, { job: APPLY_JOB, dueAt: ports.clock.now() }),
    );
    const woken = answer(await held);
    ports.advance(DAY_MS + 60_000);
    await call({ targets: [target], cursor: woken.cursor });

    const credential = await enroll(ports, "reporter");
    const routes = observedHostRoutes(
      ports,
      hostRoutes({ ports, identity, releaseAt: ports.clock.now() }),
    );
    const host = (path: string, body: unknown, bearer: string) =>
      unit(ports, `host:/v1/${path}`, (context) => {
        const handler = routes.get(path);
        if (handler === undefined) throw new Error(`no route ${path}`);
        return handler(context, {
          method: "POST",
          path: `/v1/${path}`,
          query: {},
          credential: bearer,
          signatureHeaders: {},
          body: encoder.encode(JSON.stringify(body)),
          receivedAt: ports.clock.now(),
        });
      });
    await host(
      "report",
      {
        incarnation: "one",
        records: [
          {
            repository: REPOSITORY,
            kind: DRIVE_POLLS_KIND,
            key: "2027-01-15",
            generation: 0,
            revision: 1,
            body: { day: "2027-01-15", polls: 12 },
          },
        ],
      },
      credential,
    );
    await host("hello", {}, "x".repeat(43));
    await claimCalls(ports, host, credential, secret);
    await ownerCalls(ports, host, credential);
  } finally {
    harness.close();
  }
}

async function ownerCalls(
  ports: FakePorts,
  host: (
    path: string,
    body: unknown,
    bearer: string,
  ) => Promise<Outcome<HubResponse>>,
  credential: string,
): Promise<void> {
  const at = ports.clock.now;
  const hello = (local: boolean, token?: string) =>
    host(
      "hello",
      {
        version: "0.1.0",
        releaseAt: at(),
        incarnation: "one",
        capabilities: [],
        repositories: [REPOSITORY],
        queues: [],
        ownerClaims: {
          complete: true,
          repositories: [{ repository: REPOSITORY, local, running: false }],
          challenges:
            token === undefined ? [] : [{ repository: REPOSITORY, token }],
        },
      },
      credential,
    );
  await hello(true);
  await host(
    "renew",
    { leases: [], ownerRepositories: [REPOSITORY] },
    credential,
  );
  await unit(ports, "hub:release-owner", (context) =>
    beginOwnerRelease(ports, context, REPOSITORY, at(), DRAIN_MS),
  );
  await unit(ports, "hub:undo-owner", (context) =>
    requestOwnerUndo(ports, context, REPOSITORY, randomToken(), at()),
  );
  await hello(true);
  const undo = await unit(ports, "hub:undo-owner", (context) =>
    requestOwnerUndo(ports, context, REPOSITORY, randomToken(), at()),
  );
  if (!undo.ok) throw new Error(undo.failure.reason);
  await hello(false);
  await hello(false, undo.value.token);
  ports.advance(DRAIN_MS);
  await unit(ports, "hub:undo-owner", (context) =>
    completeOwnerUndo(ports, context, undo.value, at()),
  );
}

/**
 * The claim calls after a quarantine: a refused grant, a hello that
 * declares a slot and replays a claim no forge claim backs, a grant, its
 * renewal and its end. The launch metadata and the end hold `secret`,
 * which no emission carries.
 */
async function claimCalls(
  ports: FakePorts,
  host: (
    path: string,
    body: unknown,
    bearer: string,
  ) => Promise<Outcome<HubResponse>>,
  credential: string,
  secret: string,
): Promise<void> {
  await unit(ports, "hub:quarantine", (context) =>
    beginQuarantine(ports, context, ports.clock.now()),
  );
  const claim = { repository: REPOSITORY, stage: "drive", pr: 8 };
  await host("claim", { ...claim, claim: { note: secret } }, credential);
  ports.advance(QUARANTINE_MS);
  await host(
    "hello",
    {
      version: "0.1.0",
      releaseAt: ports.clock.now(),
      incarnation: "one",
      capabilities: [],
      repositories: [REPOSITORY],
      queues: [],
      slots: 1,
      claims: [{ ...claim, pr: 7, attempt: 1 }],
    },
    credential,
  );
  await host("claim", { ...claim, claim: { note: secret } }, credential);
  await host("renew", { leases: [{ ...claim, attempt: 1 }] }, credential);
  await host(
    "end",
    { ...claim, attempt: 1, end: { state: "died", reason: secret } },
    credential,
  );
}

const draftPull = (
  number: number,
  draft: boolean,
  version: number,
): TargetWrite => ({
  target: `pull:${number}`,
  kind: "pull",
  open: { value: true, version },
  facts: [{ fact: "draft", value: draft, version }],
});

/** A host's read through to the forge, then the re-validation and the sweep, each walked to its end. */
export async function worldPasses(rec: Recorder): Promise<void> {
  const opened = openHubSqlite(":memory:");
  if (!opened.ok) throw new Error(opened.failure.reason);
  const sqlite = opened.value;
  try {
    const base = fakePorts();
    const ports = {
      ...base,
      observability: rec.port,
      storage: createStorage(sqlite.db, sqlite),
    };
    const start = ports.clock.now();
    await unit(ports, "test:put", (context) =>
      ports.storage.run(context, PARTITION, writeWorld, {
        writes: [
          {
            ...draftPull(1, false, start),
            driveLabel: { value: true, version: start },
          },
          draftPull(2, false, start),
        ],
        applied: [],
        now: start - 60_000,
        read: { at: start - 60_000, swept: false },
      }),
    );
    let draft = false;
    const reader: WorldReader = {
      ...NO_LINEAR_ROWS,
      read: async (_context, input) =>
        ok({
          writes:
            input.kind === "repo"
              ? [{ target: input.target, kind: "repo", facts: [] }]
              : [
                  draftPull(
                    input.target === "pull:1" ? 1 : 2,
                    draft,
                    draft ? ports.clock.now() : start,
                  ),
                ],
          notModified: !draft,
        }),
      inventory: async () => ok({ writes: [], next: null }),
    };
    draft = true;
    const read = hostWorldReader(ports, reader);
    await unit(ports, "host:/v1/read", (context) =>
      read(context, authorized("reader"), {
        targets: [{ kind: "pull", repository: REPOSITORY, pull: 1 }],
        notOlderThan: ports.clock.now(),
      }),
    );
    const setup = {
      github: true,
      queues: [],
      repositories: () => ok([REPOSITORY]),
    };
    for (const active of [true, false])
      for (let run = 0; run < 3; run++)
        await unit(ports, "job:world", (context) =>
          reconciliationHandler(
            ports,
            reader,
            setup,
            active,
          )(context, {
            job: active ? ACTIVE_JOB : SWEEP_JOB,
            dueAt: ports.clock.now(),
          }),
        );
  } finally {
    sqlite.close();
  }
}

/** The redrive asking GitHub again for a delivery that failed. */
export async function redrive(rec: Recorder): Promise<void> {
  const harness = intakeHarness();
  try {
    Object.assign(harness.ports, { observability: rec.port });
    const at = harness.ports.clock.now();
    const forge = fakeGithub({
      [FIRST_PAGE]: { entries: [entry(1, "failed", "Failed", at)], next: null },
    });
    const ports = {
      ...harness.ports,
      outbound: {
        call: (context: UnitContext, request: OutboundRequest) =>
          forge.call(context, request),
      },
    };
    await redriveHandler(ports, { configured: true })(redriveContext(), {
      job: REDRIVE_JOB,
      dueAt: at,
    });
  } finally {
    harness.close();
  }
}

/** A unit that throws: a defect, caught at its boundary. */
export async function defect(rec: Recorder): Promise<void> {
  await runUnit(
    { clock: { now: currentMs }, observability: rec.port },
    { name: "webhook:github", timeoutMs: 1_000 },
    async () => {
      throw new Error("a fixture's bug");
    },
  );
}

/**
 * The process adapter's own signals: a job run handed to the worker, the
 * gathered sources' gauges, and a collector that refuses, past a full
 * buffer.
 */
export async function processSignals(
  rec: Recorder,
  ledger: string,
): Promise<void> {
  const clock = { now: currentMs };
  const { runner } = observedRunner(
    { run: async () => ok(undefined), stop: async () => undefined },
    { clock, observability: rec.port },
  );
  await runner.run(APPLY_JOB, clock.now());
  countSources(
    rec.port,
    {
      walks: [],
      hosts: [
        {
          host: "h",
          lastReportAt: clock.now() - 1_000,
          cadenceMs: 300_000,
          graceMs: 300_000,
        },
      ],
      sources: [],
      budgets: [
        {
          credential: "github:app",
          window: "requests",
          remaining: 10,
          limit: 100,
        },
      ],
      spend: [],
      quota: [
        {
          credential: "github:app",
          repository: REPOSITORY,
          operation: "GET /repos",
          unit: "requests",
          spent: 4,
        },
      ],
    },
    clock.now(),
  );
  const sinks = hubSinks({
    settings: {
      collector: { endpoint: "http://127.0.0.1:9", headers: {} },
      monitor: null,
      spendBaseline: {},
    },
    ledger,
    version: "0.0.0",
    ports: { clock, observability: rec.port },
    fetchImpl: (async () =>
      new Response("", { status: 503 })) as unknown as typeof fetch,
  });
  for (let index = 0; index < 5_001; index++)
    sinks.tap({
      kind: "event",
      unit: "test",
      name: "hub.sink.test",
      at: clock.now(),
      fields: { sink: "collector" },
    });
  await sinks.flush();
}

/**
 * An emission point that makes every mistake the telemetry check stops:
 * a body, a comment and a header as fields, prose and a token as values,
 * a URL with credentials, a reason and a defect that quote a token.
 */
export function leakyEmissions(
  rec: Recorder,
  token: string,
  comment: string,
): void {
  const context: UnitContext = {
    unit: "webhook:github",
    signal: new AbortController().signal,
    deadlineAt: Number.MAX_SAFE_INTEGER,
  };
  const at = currentMs();
  rec.port.event(context, {
    name: "hub.webhook.admitted",
    at,
    code: "admitted",
    fields: {
      source: "github",
      outcome: "admitted",
      body: comment,
      comment,
      headers: `authorization: Bearer ${token}`,
      title: comment,
      note: comment,
      credential: token,
      address: `https://user:${token}@example.com/hook`,
      reason: `GitHub answered with ${token}`,
    },
  });
  rec.port.metric(context, {
    name: "hub_webhook_received",
    value: 1,
    at,
    labels: { source: "github", token, text: comment },
  });
  rec.port.span(context, {
    name: "hub.webhook.span",
    startedAt: at,
    endedAt: at,
    fields: { comment, value: token },
  });
  const error = new Error(`a unit threw while holding ${token}`);
  rec.port.defect(context, error);
}

/**
 * A scheduled job whose failure's reason quotes comment text, as an
 * upstream error that repeats what it was sent might: the scheduler
 * reports it as `hub.job.failed`. Resolves once the report was emitted.
 */
export async function failureQuotingComment(
  rec: Recorder,
  comment: string,
): Promise<void> {
  const base = fakePorts();
  const scheduling = processScheduling({
    ports: { ...base, observability: rec.port },
    runner: {
      run: async () => failed("unavailable", `GitHub answered: ${comment}`),
    },
    knownJobs: [APPLY_JOB],
  });
  await scheduling.runSoon(redriveContext(), APPLY_JOB);
  await until(
    () => rec.records.some((record) => record.name === "hub.job.failed"),
    "the job's failure report",
  );
  scheduling.stop();
}
