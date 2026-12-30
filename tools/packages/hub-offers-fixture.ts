import { claimRulesFor } from "../../packages/hub/src/program/claim-rules.ts";
import { providerRefusalFor } from "../../packages/hub/src/program/provider-policy.ts";
// Scope: a whole in-process Hub with one host that can join it, the governed
// reads of one issue behind it, and what a host does with an offer.
import { expect, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import {
  postgresAddress,
  recoveryDatabase,
} from "./recovery-log/postgres-fixture.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import {
  githubCloseLabelsFor,
  githubParkingFor,
  type IssueSource,
  takeTurns,
} from "../../packages/hub/src/program/issue-offers.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  type HostBatchReply,
  isHostBatchReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
  type Scratch,
  signedBy,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import {
  baseAnswer,
  issueAnswer,
  openReads,
  REPOSITORY,
} from "./hub-read-fixture.ts";
import { CLOCK_MS, HubFixtureError, INSTANCE_ID } from "./hub-server-data.ts";

export const REPO = "example-owner/sample";
export const ISSUE = { repo: REPO, number: "12" };
export const WORK_ID = `issue:${FORGE}:${REPO_ID}:12`;
export const PARTITION = trackerPartition(FORGE);
export const TARGET = JSON.stringify([String(REPO_ID), "12"]);
export const SCOPE = { repositories: [REPO], queues: ["default"] };
export const OFFER_MS = 600_000;
export const LEASE = "1".repeat(32);

export type Served = HostBatchReply["payload"];

/** A host's requests for its feed, from its own enrollment file. */
export function feedOf(
  host: ReturnType<typeof openHost>,
  hub: TestHub,
  scratch: Scratch,
) {
  async function ask(cursor: string | null, more: object = {}) {
    const enrollment = host.state.read();
    if (!enrollment) throw new HubFixtureError("the host is not enrolled");
    const message = {
      kind: "host.feed",
      v: 1,
      id: "poll",
      payload: { cursor, waitMs: 0, ...more },
    };
    return await signedBy(
      enrollment,
      hub.pin,
      scratch.clock,
      "/v1/feed",
      message,
      { "x-jig-recovery-epoch": String(enrollment.recoveryEpoch) },
    )();
  }
  return {
    ask,
    /** A long poll that the Hub holds by now. It looks again only for a poll it
     * admitted, had nothing for and let wait. Admission waits for the disk, so
     * no fixed time can stand for that. */
    async hold(cursor: string | null) {
      const look = hub.hub.feedAsked;
      using looks = spyOn(hub.hub, "feedAsked");
      const waiting = Promise.withResolvers<void>();
      looks.mockImplementation((...asked) => {
        if (looks.mock.calls.length > 1) waiting.resolve();
        return look(...asked);
      });
      const answer = ask(cursor, { waitMs: 30_000 });
      const early = answer.then(({ status }) => {
        throw new HubFixtureError(`the poll was not held: ${status}`);
      });
      await Promise.race([waiting.promise, early]);
      early.catch(() => undefined);
      return { answer };
    },
    async poll(cursor: string | null, more?: object): Promise<Served> {
      const reply = await ask(cursor, more);
      const { status, ...message } = reply;
      expect({ status, reply }).toMatchObject({ status: 200 });
      expect(isHostBatchReply(message)).toBe(true);
      return reply.payload as Served;
    },
  };
}

export async function openOffers({
  partition = true,
  withoutDeclines = false,
  readCapacity,
  checkProviderPolicy = false,
  rollout,
  wrapLog,
  teamRepositories,
  takeOverAuthors,
  dashboardApprovalHosts,
  agentQuestions,
  sourceInstanceClaimKeys = false,
  payingAccounts,
  forgeId = FORGE,
  relay,
  pickupLabel,
  repositories = [{ repositoryId: String(REPO_ID), repoId: REPO }],
  scope = SCOPE,
}: {
  /** The call budget of the fixture forge. */
  readCapacity?: number;
  /** The dashboard's files, where a test opens the page. */
  relay?: NonNullable<Parameters<typeof openHub>[2]>["relay"];
  /** Optional GitHub pickup label protected from follow-up label removals. */
  pickupLabel?: string;
  /** The repositories configured in the Hub, by ID and offer name. */
  repositories?: NonNullable<Parameters<typeof openHub>[2]>["repositories"];
  /** The repository names the joining host's grant allows. */
  scope?: typeof SCOPE;
  /** The hosts whose agents are known not to reach the dashboard. */
  dashboardApprovalHosts?: readonly string[];
  agentQuestions?: (() => boolean) | undefined;
  /** Whether the stored claim keys name the source instance. */
  sourceInstanceClaimKeys?: boolean;
  /** The accounts whose payers the administrator allowed. */
  payingAccounts?: NonNullable<Parameters<typeof openHub>[2]>["payingAccounts"];
  /** The forge of the repository, where a test needs GitHub's own name. */
  forgeId?: string;
  /** The authors whose pull requests the Hub takes over. */
  takeOverAuthors?: readonly string[];
  teamRepositories?: ReadonlyMap<string, string>;
  partition?: boolean;
  withoutDeclines?: boolean;
  checkProviderPolicy?: boolean;
  /** The local recovery log as a test bends it. */
  wrapLog?: NonNullable<Parameters<typeof openHub>[2]>["wrapLog"];
  rollout?: NonNullable<Parameters<typeof openHub>[2]>["rollout"];
} = {}) {
  const scratch = enrollmentScratch();
  const database = postgresAddress
    ? await recoveryDatabase(INSTANCE_ID, ["directory", "work"])
    : undefined;
  const recovery = database && {
    log: database.use(openPostgresRecoveryLog(database.login("writer"))),
    coordinator: database.use(
      openPostgresRecoveryCoordinator(database.login("operator")),
    ),
  };
  let sourceRef: IssueSource | undefined;
  const hub = await openHub(scratch, INSTANCE_ID, {
    ...(recovery ? { recovery } : {}),
    ...(rollout ? { rollout } : {}),
    ...(relay ? { relay } : {}),
    ...(dashboardApprovalHosts ? { dashboardApprovalHosts } : {}),
    ...(agentQuestions ? { agentQuestions } : {}),
    sourceInstanceClaimKeys,
    payingAccounts,
    withoutDeclines,
    ...(checkProviderPolicy
      ? {
          providerRefusal: (
            ...args: Parameters<ReturnType<typeof providerRefusalFor>>
          ) => providerRefusalFor(source)(...args),
        }
      : {}),
    claimRules: {
      isEpic: (...args) => claimRulesFor(sourceRef).isEpic(...args),
      listedValues: (id) => claimRulesFor(sourceRef).listedValues(id),
    },
    pickupLabels: ["ready"],
    githubParking: (repositoryId, scope) =>
      githubParkingFor(sourceRef)(repositoryId, scope),
    githubCloseLabels: (repositoryId, scope) =>
      githubCloseLabelsFor(sourceRef)(repositoryId, scope),
    ...(wrapLog ? { wrapLog } : {}),
    repositories,
  });
  if (partition)
    expect((await hub.hub.addPartition(trackerPartition(forgeId))).ok).toBe(
      true,
    );
  const host = openHost(scratch, hub);
  const asked = { ...request, scope };
  const reads = await openReads({
    // A restart opens the storage again: the readers follow it.
    storage: new Proxy(hub.hub, {
      get: (_, key) => Reflect.get(hub.hub, key, hub.hub),
    }),
    nowMs: scratch.clock.now,
    ...(readCapacity === undefined ? {} : { capacity: readCapacity }),
    forgeId,
    ...(teamRepositories ? { teamRepositories } : {}),
    ...(takeOverAuthors ? { takeOverAuthors } : {}),
  });
  reads.answer("JigBase", () => baseAnswer());
  reads.answer("JigIssue", () => issueAnswer());
  const inTurn = takeTurns();
  const source: IssueSource = {
    forgeId,
    repositories: [
      { ...REPOSITORY, ...(takeOverAuthors ? { takeOverAuthors } : {}) },
    ],
    scope: reads.scope,
    refresher: reads.refresher,
    reader: reads.github,
    ...(pickupLabel ? { pickupLabel } : {}),
  };
  sourceRef = source;
  const command = (
    change: Partial<IssueSource> = {},
    storage: RecoveredHubStorage = hub.hub,
    inTurn = takeTurns(),
  ) =>
    createDispatch({
      storage,
      clock: { wallMs: scratch.clock.now },
      random: randomBytes,
      inTurn,
      source: { ...source, ...change },
    });
  // The Hub has one command, which its callers share.
  const shared = command({}, hub.hub, inTurn);
  const dispatch = (
    issue: { repo: string; number: string } = ISSUE,
    ...own: Parameters<typeof command>
  ) => (own.length === 0 ? shared : command(...own))(issue);
  return {
    scratch,
    hub,
    host,
    reads,
    source,
    inTurn,
    dispatch,
    join: () => host.join(asked),
    feed: feedOf(host, hub, scratch),
    async [Symbol.asyncDispose]() {
      reads[Symbol.dispose]();
      await hub[Symbol.asyncDispose]();
      await database?.[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

export type Offers = Awaited<ReturnType<typeof openOffers>>;

export const refusal = (code: string) => expect.objectContaining({ code });

let deliveries = 0;
/** A webhook delivery for the issue, as the intake records it. */
export async function deliver({ hub }: Offers, target = TARGET) {
  deliveries += 1;
  const delivery = await hub.hub.recordWebhookDelivery({
    partition: PARTITION,
    target,
    authenticatedIdentity: `delivery-${deliveries}`,
    bodyDigest: `sha256:${"d".repeat(64)}`,
    receivedAtMs: CLOCK_MS,
  });
  expect(delivery.ok).toBe(true);
}

export const stop = (
  { hub }: Offers,
  target: string,
  action: "hold" | "stop",
) =>
  hub.hub.recordWorkControl({
    requestId: `${action}-1`,
    revision: 1,
    target,
    action,
    actor: "operator",
  });

/** Claim the served offer as its host would. */
export function claim(
  { hub, host, scratch }: Pick<Offers, "hub" | "host" | "scratch">,
  served: Served,
  leaseId = "lease",
  leaseMs = 60_000,
) {
  const [event] = served.events;
  const enrollment = host.state.read();
  if (event?.kind !== "work.offered" || !enrollment)
    throw new HubFixtureError("nothing was offered");
  const nowMs = scratch.clock.now();
  const { offerId, workId, evidenceRevision, evaluationGeneration } =
    event.payload;
  return hub.hub.claimWork({
    id: `claim-${leaseId}`,
    hostId: enrollment.hostId,
    boot: enrollment.incarnation,
    grantRevision: event.payload.grantRevision,
    authorityGeneration: 1,
    offerId,
    workId,
    expectedEvidenceRevision: evidenceRevision,
    evaluationGeneration,
    leaseId,
    expiresAtMs: nowMs + leaseMs,
    nowMs,
  });
}
