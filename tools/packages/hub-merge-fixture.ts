// Shared fixtures of the merge-wish tests: a kept pull, the viewer's merge
// controls, and a publisher enrolled for dashboard merges.
import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
import type {
  PublisherMergeRequest,
  MergeStatusReply,
  MergeWishRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import {
  FRONT_SECRET,
  openHost,
  ORIGIN,
  signedBy,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { ask, browser, frame, terms } from "./hub-viewer-requests.ts";
import { ISSUE, keepPull, PULL, WIDGETS } from "./hub-work-fixture.ts";

export const HEAD = "a".repeat(40);
export const BASE = "b".repeat(40);
export const EVIDENCE = `sha256:${"f".repeat(64)}`;
const NONE = {
  nodes: [],
  pageInfo: { hasNextPage: false, endCursor: null },
};
/** A pull request into the default branch without a label, a review thread or
 * an issue that it closes. */
export const CLOSES_NOTHING = {
  labels: NONE,
  reviewThreads: { ...NONE, totalCount: 0 },
  baseRepository: {
    url: "https://github.com/sample/widgets",
    defaultBranchRef: { name: "main" },
  },
  closingIssuesReferences: NONE,
  commits: NONE,
};
export const PROTECTED = ".github/workflows/build.yml";
export const DESKTOP = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/140",
  "Sec-CH-UA-Mobile": "?0",
};
export const PHONE = {
  "User-Agent": "Mozilla/5.0 (Linux; Android) Chrome/140 Mobile",
  "Sec-CH-UA-Mobile": "?1",
};
export const mergeTerms = {
  ...terms,
  forgeLogin: "alice-github",
  capabilities: ["work.read", "work.merge"],
} as const;

export async function keep(
  hub: TestHub,
  at: number,
  options: {
    whenReady?: boolean;
    coverage?: "complete" | "partial";
    failed?: boolean;
    missingChecks?: boolean;
    readiness?: Partial<PullReadinessFacts>;
    conflict?: boolean;
    headBranch?: string;
    reviewer?: "human" | "bot";
    closed?: boolean;
    paths?: readonly string[];
    prNumber?: number;
    head?: string;
    base?: string;
    ref?: string;
    hold?: boolean;
    draft?: boolean;
    behind?: boolean;
    title?: string;
    closes?: readonly string[];
    mergeState?: string;
    repository?: typeof WIDGETS;
    wire?: Parameters<typeof readReadiness>;
  } = {},
) {
  const {
    whenReady = true,
    coverage,
    failed,
    missingChecks,
    conflict,
    headBranch,
    reviewer,
    closed,
    paths,
    prNumber = 7,
    head = HEAD,
    base = BASE,
    ref = "main",
    hold,
    draft,
    behind,
    mergeState = behind ? "BEHIND" : "CLEAN",
    repository = WIDGETS,
    title = "Add a widget",
    closes = repository === WIDGETS ? [ISSUE] : [],
    wire,
  } = options;
  const readiness: PullReadinessFacts = {
    policy: {
      revision: BASE,
      requiredChecks: [],
      reviewerApp: null,
      reviewerPattern: null,
      reviewWitness: null,
      holdLabels: ["jig:hold"],
      dashboardMerge: {
        whenReady,
        checkRequired: false,
        protectedGlobs: ["sensitive/**"],
      },
    },
    fingerprint: EVIDENCE,
    points: [],
    ...(headBranch
      ? { headBranch: { name: headBranch, repositoryId: "1001" } }
      : {}),
    checks: failed
      ? [
          {
            id: "1",
            kind: "CheckRun",
            name: "test",
            app: "ci",
            required: true,
            status: "failed",
            startedAtMs: at,
            reviewSkipped: false,
          },
        ]
      : missingChecks
        ? null
        : [],
    mergeable: conflict ? "CONFLICTING" : "MERGEABLE",
    mergeState,
    threadsComplete: true,
    reviewedHead: true,
    ...(wire ? readReadiness(...wire) : {}),
    ...options.readiness,
    ...(paths ? { changedFiles: { headSha: head, baseSha: base, paths } } : {}),
  };
  await keepPull(
    hub,
    at,
    { coverage: "complete", events: [] },
    {
      closes,
      repository,
      ...(coverage === undefined ? {} : { coverage }),
      readiness,
      facts: {
        title,
        prNumber,
        state: closed ? "closed" : "open",
        headSha: head,
        baseSha: base,
        isDraft: draft ?? false,
        unresolvedThreadCount: 0,
        pullLabels: hold ? ["jig:hold"] : [],
        approvalEvidence: {
          baseRef: ref,
          coverage: "complete",
          events: reviewer
            ? [
                {
                  action: "changes-requested",
                  reviewerId: "42",
                  reviewerKind: reviewer,
                  actorId: "42",
                  actorKind: reviewer,
                  reviewId: "42",
                  eventId: "42",
                  occurredAtMs: at,
                  revision: 1,
                  reviewedHeadSha: head,
                },
              ]
            : [],
          forgeDecision: reviewer ? "changes-requested" : "none",
        },
      },
    },
  );
}

export function browserPost(
  hub: TestHub,
  headers: Record<string, string>,
  verb: string,
  payload: object,
) {
  return ask(
    hub,
    "feed",
    `/feed/merge/${verb}`,
    headers,
    frame(`merge.${verb}`, payload),
  );
}

export async function show(
  hub: TestHub,
  headers: Record<string, string>,
  workIds = [PULL],
) {
  const reply = await browserPost(hub, headers, "show", { workIds });
  expect(reply.status).toBe(200);
  return reply.payload as unknown as MergeStatusReply["payload"];
}

export async function firstControl(
  hub: TestHub,
  headers: Record<string, string>,
) {
  const [control] = (await show(hub, headers)).items;
  assert(control, "The requested pull has no merge control");
  return control;
}

export function wish(
  evidence: number,
  patch: Partial<MergeWishRequest["payload"]> = {},
) {
  return {
    workId: PULL,
    prNumber: 7,
    mode: "merge",
    expectedHeadSha: HEAD,
    expectedBaseRef: "main",
    expectedEvidenceRevision: evidence,
    idempotencyKey: "wish-1",
    ...patch,
  } as const;
}

export const publisherPoll: Extract<
  PublisherMergeRequest["payload"],
  { step: "poll" }
> = {
  step: "poll",
  repositories: ["sample/widgets"],
  dashboardOrigin: ORIGIN,
  frontSecretDigest: `sha256:${createHash("sha256").update(FRONT_SECRET).digest("hex")}`,
  identity: "publisher",
  isolated: true,
};

export async function configuredPublisher(
  scratch: Scratch,
  hub: TestHub,
  wire?: Parameters<typeof readReadiness>,
) {
  const enrollment = await openHost(scratch, hub).join();
  let next = 0;
  const signed = (payload: PublisherMergeRequest["payload"]) =>
    signedBy(enrollment, hub.pin, scratch.clock, "/v1/merge/send", {
      kind: "merge.send",
      v: 1,
      id: `publisher-${++next}`,
      payload,
    })();
  await hub.admin.allowViewer(mergeTerms);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    ...(wire ? { wire } : {}),
  });
  expect(await signed({ ...publisherPoll, isolated: false })).toMatchObject({
    status: 200,
  });
  const headers = {
    ...(await browser(hub)),
    ...DESKTOP,
    "x-jig-merge-wait-reason": "1",
    "x-jig-merge-blockers": "2",
  };
  expect(await firstControl(hub, headers)).toMatchObject({ button: "none" });
  expect(await signed(publisherPoll)).toMatchObject({
    status: 200,
    payload: { step: "idle" },
  });
  expect(await firstControl(hub, headers)).toMatchObject({ button: "merge" });
  return { headers, signed, enrollment };
}

export async function newWish(
  hub: TestHub,
  headers: Record<string, string>,
  key: string,
  mode: MergeWishRequest["payload"]["mode"] = "merge",
) {
  const control = await firstControl(hub, headers);
  const added = await browserPost(
    hub,
    headers,
    "wish",
    wish(control.evidenceRevision, { idempotencyKey: key, mode }),
  );
  expect(added.status).toBe(200);
  const recorded = (await firstControl(hub, headers)).wish;
  assert(recorded);
  return recorded.requestId;
}
