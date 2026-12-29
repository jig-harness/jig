// Scope: the work a whole test Hub keeps before any host has joined: issues and
// pull requests as a trusted read found them, in a repository that Alice may
// see and in one that she may not.
import { strict as assert } from "node:assert";
import type { Database } from "bun:sqlite";
import { databaseAt } from "../design/hub-storage-fixture.ts";
import { expect } from "bun:test";
import { connectHub } from "../../packages/harness/src/hub/client.ts";
import {
  type LinkAssertion,
  repoPartition,
  sourceItemOf,
  trackerPartition,
  type TrustedRead,
} from "../../packages/hub/src/storage/index.ts";
import {
  openHub,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { browser, issue, terms, tokens } from "./hub-viewer-requests.ts";

export const FORGE = "github.com";
export const WIDGETS = { repositoryId: "1001", repoId: "sample/widgets" };
export const SECRETS = { repositoryId: "1002", repoId: "sample/secrets" };
export const ISSUE = `issue:${FORGE}:1001:12`;
export const PULL = `pull:${FORGE}:1001:7`;
export const HIDDEN = `issue:${FORGE}:1002:3`;
export const MINUTE = 60_000;
const ACCEPTED = { ok: true, changed: true } as const;

type Tracker = Extract<TrustedRead, { kind: "tracker" }>["observation"];

type Coverage = Parameters<TestHub["hub"]["recordTrustedRead"]>[0]["coverage"];

async function keep(
  { hub }: Pick<TestHub, "hub">,
  workId: string,
  sourceUpdatedAtMs: number,
  read: TrustedRead,
  links: readonly LinkAssertion[] = [],
  coverage: Coverage = "complete",
  pullReadiness?: Parameters<
    TestHub["hub"]["recordTrustedRead"]
  >[0]["pullReadiness"],
) {
  const ref = sourceItemOf(workId);
  assert(ref);
  const captured = hub.captureSourceTarget({
    partition: ref.partition,
    target: ref.item,
  });
  const reads = [read];
  expect(
    await hub.recordTrustedRead({
      captured,
      sourceUpdatedAtMs,
      coverage,
      reads,
      links,
      ...(pullReadiness ? { pullReadiness } : {}),
    }),
  ).toEqual(ACCEPTED);
}

/** An issue as a trusted read found it. */
export async function keepIssue(
  hub: TestHub,
  workId: string,
  atMs: number,
  facts: Partial<Tracker> = {},
  coverage?: Coverage,
) {
  const [, , namespace = "", itemId = ""] = workId.split(":");
  const read: TrustedRead = {
    kind: "tracker",
    ...(namespace === "unbound" ? {} : { verifiedRepositoryId: namespace }),
    observation: {
      sourceInstanceId: FORGE,
      namespace,
      itemId,
      observedAtMs: atMs + 1,
      state: "open",
      title: `Issue ${itemId}`,
      ...facts,
    },
  };
  await keep(hub, workId, atMs, read, [], coverage);
}

type Forge = Extract<TrustedRead, { kind: "forge" }>["observation"];

interface PullCase {
  readonly coverage?: Coverage;
  readonly facts?: Partial<Forge>;
  readonly readiness?: Parameters<
    TestHub["hub"]["recordTrustedRead"]
  >[0]["pullReadiness"];
  /** The issues it says it closes. */
  readonly closes?: readonly string[];
  readonly repository?: typeof WIDGETS;
}

/** The pull request as a trusted read found it, with this approval history. */
export async function keepPull(
  hub: Pick<TestHub, "hub">,
  atMs: number,
  history: Pick<
    NonNullable<Forge["approvalEvidence"]>,
    "coverage" | "events"
  > = { coverage: "unknown", events: [] },
  {
    facts = {},
    closes,
    repository = WIDGETS,
    coverage = "complete",
    readiness,
  }: PullCase = {},
) {
  const source = facts.sourceInstanceId ?? FORGE;
  const workId = `pull:${source}:${repository.repositoryId}:${facts.prNumber ?? 7}`;
  const links = closes && [
    {
      producer: source,
      scope: repository.repositoryId,
      factFamily: "closing-references",
      relation: "closes" as const,
      peers: closes.map((id) => {
        const peer = sourceItemOf(id);
        assert(peer);
        return peer;
      }),
    },
  ];
  const read: TrustedRead = {
    kind: "forge",
    repositoryId: repository.repositoryId,
    observation: {
      sourceInstanceId: FORGE,
      repo: repository.repoId,
      prNumber: 7,
      observedAtMs: atMs,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      mergeableState: "clean",
      state: "open",
      unresolvedThreadCount: 1,
      title: "Add a widget",
      author: "person-1",
      approvalEvidence: {
        baseRef: "main",
        forgeDecision: "review-required",
        ...history,
      },
      ...facts,
    },
  };
  await keep(hub, workId, atMs, read, links, coverage, readiness);
}

export async function openWork(
  scratch: Scratch,
  options: Omit<Parameters<typeof openHub>[2] & object, "repositories"> = {},
) {
  const hub = await openHub(scratch, "hub", {
    ...options,
    repositories: [WIDGETS, SECRETS],
  });
  for (const { repositoryId } of [WIDGETS, SECRETS])
    expect(
      await hub.hub.addPartition(repoPartition(FORGE, repositoryId)),
    ).toEqual(ACCEPTED);
  expect(await hub.hub.addPartition(trackerPartition(FORGE))).toEqual(ACCEPTED);
  const start = scratch.clock.now();
  await keepIssue(hub, ISSUE, start - 3 * MINUTE, {
    title: "Fix the widget",
    issueLabels: ["bug"],
    assignee: null,
  });
  await keepIssue(hub, HIDDEN, start - MINUTE, { title: "A secret" });
  await keepPull(hub, start - 2 * MINUTE);
  await hub.admin.allowViewer(terms);
  return hub;
}

export async function cliToken(hub: TestHub) {
  const issued = await tokens(
    hub,
    await browser(hub),
    "issue",
    issue("issue-cli"),
  );
  expect(issued.status).toBe(200);
  return issued.payload.token;
}

/** The harness's own client, as `jig hub` opens it. */
export function client(hub: TestHub, token: string) {
  const connection = connectHub(
    {
      JIG_HUB_URL: hub.listeners.feed?.origin ?? "",
      JIG_HUB_TOKEN: token,
    },
    new AbortController().signal,
  );
  assert("client" in connection);
  return connection.client;
}

/** Rows that the tracks which offer, claim and end work will store. */
export function storeWork(hub: TestHub, run: (db: Database) => void) {
  using db = databaseAt(hub.config.databasePath);
  run(db);
}

/** Record work that has already started before any viewer opens the fixture. */
export function storeRunningAttempts(
  hub: TestHub,
  workIds: readonly string[],
  now: number,
) {
  storeWork(hub, (db) => {
    for (const id of workIds) {
      db.run(`INSERT INTO work_order VALUES ('work',?, ?,1,1,NULL,1,'{}')`, [
        id,
        id,
      ]);
      db.run(
        `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,?,?,NULL,NULL,NULL,?)`,
        [id, "d".repeat(32), `lease-${id}`, now + 10 * MINUTE, now],
      );
    }
  });
}

/** One item as it is read alone, and as the list has it. */
export const bothReads = (hub: TestHub, workId: string) => [
  hub.hub.workItem(workId, [WIDGETS.repositoryId]),
  hub.hub
    .openWorkItems([WIDGETS.repositoryId], 100, 0)
    .items.find((item) => item.workId === workId),
];
