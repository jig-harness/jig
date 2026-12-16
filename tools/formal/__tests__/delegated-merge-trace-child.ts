import { generateKeyPairSync } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  armMergeVerification,
  pendingMergeVerification,
  recordMergeMismatch,
} from "../../../plugin/dispatch/lib/merge-journal.ts";
import {
  hostStop,
  mergeVerificationNeed,
  recoverMergeVerification,
} from "../../../plugin/dispatch/lib/merge-pause.ts";
import {
  type CertifiedMergeRequest,
  type MergeTransportDependencies,
  mergeAtCertifiedHead,
} from "../../../plugin/dispatch/lib/merge-transport.ts";
import { Defect, ok } from "../../../plugin/shared/outcome.ts";

const first = "example/first";
const other = "example/other";
const head = "a".repeat(40);
const base = { name: "main", head: "b".repeat(40) };
const mergeCommit = "c".repeat(40);
const at = "2030-01-01T00:00:00Z";
const now = Temporal.Instant.from(at).epochMilliseconds;
const identity = { appId: 25, installationId: 32 };
const grant = {
  head,
  className: "routine",
  method: "squash",
  checks: [],
  certificate: { head, at },
} as const;
const target: CertifiedMergeRequest = {
  nodeId: "PR_abc",
  pr: 7,
  head,
  base,
  labels: [],
  body: "",
  checks: [],
  closing: [],
  method: "squash",
};
const permissions = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
  metadata: "read",
};

function currentSnapshot(hold: boolean) {
  return {
    nameWithOwner: first,
    defaultBranchRef: { name: base.name, target: { oid: base.head } },
    pullRequest: {
      id: target.nodeId,
      number: target.pr,
      state: "OPEN",
      headRefOid: head,
      baseRefName: base.name,
      isCrossRepository: false,
      isDraft: false,
      body: target.body,
      labels: hold
        ? { totalCount: 1, nodes: [{ name: "jig:hold" }] }
        : { totalCount: 0, nodes: [] },
      reviewThreads: { totalCount: 0, nodes: [] },
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      autoMergeRequest: null,
      isMergeQueueEnabled: false,
      isInMergeQueue: false,
      closingIssuesReferences: { pageInfo: { hasNextPage: false }, nodes: [] },
      commits: {
        nodes: [
          {
            commit: {
              oid: head,
              statusCheckRollup: {
                contexts: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        ],
      },
    },
  };
}

function forgeRead(path: string, init: RequestInit) {
  switch (path) {
    case "/repos/example/first/installation":
      return Response.json({
        id: identity.installationId,
        app_id: identity.appId,
        app_slug: "review-merger",
        repository_selection: "selected",
        permissions,
        suspended_at: null,
      });
    case "/app/installations/32/access_tokens": {
      const inventory =
        JSON.parse(String(init.body)).repository_ids === undefined;
      return Response.json({
        token: inventory ? "ghs_inventory" : "ghs_fixture",
        permissions: inventory ? { metadata: "read" } : permissions,
        expires_at: "2030-01-01T01:00:00Z",
      });
    }
    case "/installation/repositories":
      return Response.json({
        total_count: 1,
        repositories: [{ id: 41, full_name: first }],
      });
    default:
      throw new Defect(`unrecognized fixture route: ${path}`);
  }
}

function verifiedResponse() {
  return Response.json({
    data: {
      rateLimit: { cost: 1, limit: 5000, remaining: 4999 },
      repository: {
        pullRequest: {
          id: target.nodeId,
          state: "MERGED",
          headRefOid: head,
          baseRefName: base.name,
          mergeCommit: { oid: mergeCommit },
        },
      },
    },
  });
}

function recoveryState() {
  const pending = pendingMergeVerification();
  return {
    retained: pending?.slug ?? null,
    stopped: pending?.stopped ?? null,
    pauseFile: existsSync(join(process.env.JIG_HOME ?? "", "merge.pause")),
  };
}

async function send(
  mode: "crash" | "lostReply" | "holdArrived" | "holdBeforeRead",
) {
  let hold = mode === "holdBeforeRead";
  const mutations: { head: unknown; pending: string | null; hold: boolean }[] =
    [];
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const deps: MergeTransportDependencies = {
    readKey: () => ok(key),
    readProtection: async (path) =>
      ok(path.endsWith("/protection") ? null : []),
    readCurrent: async () => {
      const snapshot = currentSnapshot(hold);
      if (mode === "holdArrived") hold = true;
      return ok({ repository: snapshot });
    },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path !== "/graphql") return forgeRead(path, init);
      const body = JSON.parse(String(init.body));
      if (body.query.startsWith("query")) return verifiedResponse();
      mutations.push({
        head: body.variables.input.expectedHeadOid,
        pending: pendingMergeVerification()?.slug ?? null,
        hold,
      });
      if (mode === "crash") {
        // Exit inside fetch. The next child can recover only what was already
        // persisted when the first mutation reached the forge.
        writeFileSync(
          1,
          JSON.stringify({
            outcome: "interrupted",
            mutations,
            ...recoveryState(),
          }),
        );
        process.exit(0);
      }
      if (mode === "lostReply")
        throw new TypeError("no reply to merge mutation");
      return Response.json({
        data: {
          mergePullRequest: {
            pullRequest: {
              baseRefName: base.name,
              mergeCommit: { oid: mergeCommit },
            },
          },
        },
      });
    },
    governor: { admit: () => 0, observe: () => undefined },
    record: () => undefined,
    now: () => now,
  };

  const result = await mergeAtCertifiedHead(
    { path: "/checkout", slug: first, defaultBranch: base.name },
    identity,
    target,
    undefined,
    {
      admissionReadStartedAt: now,
      recordIntent: (app) =>
        armMergeVerification(first, target.pr, app, grant, base, null) !== null,
    },
    deps,
  );

  // A lost reply gets the same journal updates as the dispatch stage.
  if (mode === "lostReply" && !result.ok && result.stage === "verify") {
    const pending = pendingMergeVerification();
    if (pending === null) throw new Defect("missing recorded intent");
    const { stopped } = mergeVerificationNeed(
      first,
      target.pr,
      `https://github.com/${first}/pull/${target.pr}`,
      head,
      result.failure.reason,
    );
    recordMergeMismatch(first, pending.attempt, result.failure.reason, stopped);
  }

  return {
    outcome: result.ok ? "verified" : result.stage,
    mutations,
    ...recoveryState(),
  };
}

function nextRepository() {
  const recovery = recoverMergeVerification(other);
  const state = recoveryState();
  const armed =
    hostStop() === null &&
    armMergeVerification(other, 8, "review-merger[bot]", grant, base, null) !==
      null;
  return { ...state, armed, need: recovery?.action?.cause ?? null };
}

const input = process.env.JIG_QUINT_REPLAY_ACTION;
switch (input) {
  case "crash":
  case "lostReply":
  case "holdArrived":
  case "holdBeforeRead":
    console.log(JSON.stringify(await send(input)));
    break;
  case "nextRepository":
    console.log(JSON.stringify(nextRepository()));
    break;
  default:
    throw new Defect(`unknown trace input: ${input}`);
}
