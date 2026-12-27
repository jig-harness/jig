// One Hub, its host and the trusted front, for the direct dispatch tests.
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createFront } from "../../packages/front/src/front.ts";
import {
  type IssueSource,
  takeTurns,
} from "../../packages/hub/src/program/issue-offers.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHost,
  openHub,
  ORIGIN,
  request,
  type Scratch,
} from "./hub-enrollment-fixture.ts";
import { FORGE, REPO_ID, TEAM } from "./hub-intake-fixture.ts";
import { feedOf, REPO, SCOPE, WORK_ID } from "./hub-offers-fixture.ts";
import {
  baseAnswer,
  issueAnswer,
  openReads,
  REPOSITORY,
} from "./hub-read-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import { frame, terms } from "./hub-viewer-requests.ts";

export const PARTITION = trackerPartition(FORGE);
const SERVE = "http://localhost";
export const opened = { "X-Forwarded-Host": new URL(ORIGIN).host };
export const as = (person: string) => ({
  ...opened,
  "Tailscale-User-Login": person,
});
export const asAlice = as("alice@example.com");
export const PICKUP_LABEL = "jig:hub-pickup";
export const DIGEST = `sha256:${"d".repeat(64)}`;

export const helloFrame = frame("viewer.hello", {
  clientKind: "browser",
  protocolVersions: [1],
});

interface FixtureOptions {
  /** The folder of a caller who needs one before the Hub is open. */
  readonly scratch?: Scratch;
  readonly capacity?: number;
  readonly quarantine?: boolean;
  /** The repositories bound to the Hub, by ID and name. */
  readonly repositories?: readonly { repositoryId: string; repoId: string }[];
  readonly joinHost?: boolean;
  /** Sign-in with a company's provider, and the socket it is served on. */
  readonly signIn?: Pick<
    NonNullable<Parameters<typeof openHub>[2]>,
    "oidc" | "authSocket"
  >;
}

export async function openDirectDispatch(options: FixtureOptions = {}) {
  const { capacity = 100, quarantine = false, joinHost = true } = options;
  const scratch = options.scratch ?? enrollmentScratch();
  const inTurn = takeTurns();
  let sourceRef: IssueSource | undefined;
  const hub = await openHub(scratch, INSTANCE_ID, {
    repositories: options.repositories ?? [
      { repositoryId: String(REPO_ID), repoId: REPO },
    ],
    githubPickupLabel: PICKUP_LABEL,
    dispatchSource: () => sourceRef,
    inTurn,
    quarantine,
    ...options.signIn,
  });
  expect((await hub.hub.addPartition(PARTITION)).ok).toBe(true);
  // A restart opens the storage again: the readers follow it.
  const storage = new Proxy(hub.hub, {
    get(_, key) {
      const value: unknown = Reflect.get(hub.hub, key, hub.hub);
      return typeof value === "function" ? value.bind(hub.hub) : value;
    },
  });
  const reads = await openReads({
    storage,
    nowMs: scratch.clock.now,
    capacity,
    teamRepositories: new Map([[TEAM, String(REPO_ID)]]),
  });
  reads.answer("JigBase", () => baseAnswer());
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: variables.number }),
  );
  sourceRef = {
    forgeId: FORGE,
    repositories: [REPOSITORY],
    scope: reads.scope,
    refresher: reads.refresher,
    reader: reads.github,
    pickupLabel: PICKUP_LABEL,
  };
  await hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities: ["work.read", "work.operate", "health.read"],
  });
  const host = openHost(scratch, hub);
  if (joinHost) await host.join({ ...request, scope: SCOPE });
  let unix = "";
  let frontServer: ReturnType<typeof createFront>;
  async function openFront() {
    unix = join(scratch.directory, `front-${randomBytes(4).toString("hex")}`);
    frontServer = createFront({
      hubUrl: hub.listeners.feed.origin,
      dashboardOrigin: ORIGIN,
      secret: FRONT_SECRET,
    });
    await new Promise<void>((resolve) => frontServer.listen(unix, resolve));
  }
  function closeFront() {
    frontServer.closeAllConnections();
    frontServer.close();
  }
  await openFront();
  const post = (
    path: string,
    message: object,
    headers: Record<string, string> = asAlice,
  ) =>
    fetch(`${SERVE}${path}`, {
      unix,
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(message),
    });
  const hello = await post("/feed/hello", helloFrame);
  const { csrfToken: token = "" } = (
    (await hello.json()) as { payload: { csrfToken?: string } }
  ).payload;
  const authHeaders = { ...asAlice, Origin: ORIGIN, "X-Jig-Csrf": token };
  const feed = feedOf(host, hub, scratch);
  const dispatchRequest = (
    payload: {
      workId?: string;
      expectedEvidenceRevision?: number;
      idempotencyKey?: string;
      attempt?: number | null;
    } = {},
    headers: Record<string, string> = authHeaders,
  ) =>
    post(
      "/feed/work/dispatch",
      frame("work.dispatch", {
        workId: WORK_ID,
        expectedEvidenceRevision: 1,
        idempotencyKey: `dispatch-${randomBytes(8).toString("hex")}`,
        ...payload,
      }),
      headers,
    );
  return {
    scratch,
    hub,
    host,
    reads,
    source: sourceRef,
    inTurn,
    feed,
    post,
    token,
    authHeaders,
    dispatchRequest,
    storage,
    async restart() {
      const { port } = new URL(hub.listeners.host.origin);
      closeFront();
      await hub.restart(Number(port));
      await openFront();
    },
    async seedIssue(number = 12, extra: Record<string, unknown> = {}) {
      reads.answer("JigIssue", ({ variables }) =>
        issueAnswer({ number: variables.number, ...extra }),
      );
      const target = JSON.stringify([String(REPO_ID), String(number)]);
      const res = await reads.refresher.refresh({
        partition: PARTITION,
        target,
      });
      expect(res).toMatchObject({ kind: "refreshed" });
      const work = hub.hub.workItem(`issue:${FORGE}:${REPO_ID}:${number}`, [
        String(REPO_ID),
      ]);
      return work?.order?.evidenceRevision ?? work?.item.evidenceRevision ?? 0;
    },
    async [Symbol.asyncDispose]() {
      closeFront();
      reads[Symbol.dispose]();
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}
