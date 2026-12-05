import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { BudgetGovernor } from "../../shared/outbound/budget-governor.ts";
import {
  mergeAtCertifiedHead,
  type MergeTransportDependencies,
} from "../lib/merge-transport.ts";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const repo = {
  path: "/checkout",
  slug: "example/project",
  defaultBranch: "main",
};
const identity = { appId: 25, installationId: 32 };
const head = "4".repeat(40);
const base = { name: "main", head: "6".repeat(40) };
const request = {
  pr: 7,
  nodeId: "PR_abc",
  head,
  base,
  labels: ["small"],
  checks: [
    {
      name: "gates",
      app: null,
      required: true,
      state: "success",
      id: null,
      startedAt: null,
      completedAt: null,
    },
  ],
  closing: [{ number: 1, repository: repo.slug }],
  body: "Closes #1",
  method: "squash",
} as const;
const permissions = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
  metadata: "read",
};
const noLimit: BudgetGovernor = {
  admit: () => 0,
  observe: () => undefined,
};

function fixture(
  options: {
    bypass?: unknown;
    classic?: unknown;
    anotherRepository?: boolean;
    broadInstallation?: boolean;
    elevatedInventoryToken?: boolean;
    movedHead?: boolean;
    movedBase?: boolean;
    addedLabel?: boolean;
    changedBody?: boolean;
    unresolvedThread?: boolean;
    changedCheck?: boolean;
    changedClosing?: boolean;
    lostAnswer?: boolean;
    noKey?: boolean;
  } = {},
) {
  const events: Array<{
    path: string;
    auth: string | null;
    body: Record<string, unknown>;
  }> = [];
  const deps: MergeTransportDependencies = {
    readKey: () =>
      options.noKey
        ? {
            ok: false,
            failure: outboundFailure("unauthorized", "no merge key"),
          }
        : ok(key),
    readProtection: async (path) => {
      if (path.includes("/branches/main/protection"))
        return ok(options.classic ?? { required_pull_request_reviews: null });
      if (path.includes("/rules/branches/main")) return ok([]);
      if (path.endsWith("rulesets/17"))
        return ok({
          id: 17,
          ...(options.bypass === "withheld"
            ? {}
            : { bypass_actors: options.bypass ?? [] }),
        });
      return ok([{ id: 17 }]);
    },
    readCurrent: async () => {
      events.push({ path: "host-current", auth: null, body: {} });
      return ok({
        repository: {
          nameWithOwner: repo.slug,
          defaultBranchRef: {
            name: "main",
            target: { oid: options.movedBase ? "7".repeat(40) : base.head },
          },
          pullRequest: {
            id: request.nodeId,
            number: request.pr,
            state: "OPEN",
            headRefOid: options.movedHead ? "5".repeat(40) : head,
            baseRefName: "main",
            isCrossRepository: false,
            isDraft: false,
            body: options.changedBody ? "Closes #2" : request.body,
            labels: {
              totalCount: 1,
              nodes: [{ name: options.addedLabel ? "hitl" : "small" }],
            },
            reviewThreads: {
              totalCount: 1,
              nodes: [{ isResolved: !options.unresolvedThread }],
            },
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            autoMergeRequest: null,
            isMergeQueueEnabled: false,
            isInMergeQueue: false,
            closingIssuesReferences: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  number: options.changedClosing ? 2 : 1,
                  repository: { nameWithOwner: repo.slug },
                },
              ],
            },
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          {
                            __typename: "StatusContext",
                            context: "gates",
                            state: options.changedCheck ? "PENDING" : "SUCCESS",
                            isRequired: true,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      });
    },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const auth = new Headers(init.headers).get("authorization");
      const body = JSON.parse(typeof init.body === "string" ? init.body : "{}");
      events.push({ path, auth, body });
      if (path.endsWith("/installation"))
        return Response.json({
          id: 32,
          app_id: 25,
          app_slug: "review-merger",
          repository_selection: "selected",
          permissions,
          suspended_at: null,
        });
      if (path.endsWith("/access_tokens")) {
        const inventoryToken =
          body.permissions?.metadata === "read" &&
          body.repository_ids === undefined &&
          body.repositories === undefined;
        return Response.json({
          token: inventoryToken ? "ghs_inventory" : "ghs_fixture",
          permissions:
            inventoryToken && !options.elevatedInventoryToken
              ? { metadata: "read" }
              : permissions,
          expires_at: "2030-01-01T01:00:00Z",
        });
      }
      if (path === "/installation/repositories") {
        const broad =
          options.broadInstallation && auth === "Bearer ghs_inventory";
        return Response.json({
          total_count: broad ? 2 : 1,
          repositories: [
            {
              id: 41,
              full_name: options.anotherRepository
                ? "example/elsewhere"
                : repo.slug,
            },
            ...(broad ? [{ id: 42, full_name: "example/additional" }] : []),
          ],
        });
      }
      if (typeof body.query === "string" && body.query.startsWith("query"))
        return Response.json(
          { errors: [{ message: "The App cannot read a status context" }] },
          { status: 403 },
        );
      if (options.lostAnswer) throw new Error("connection stopped");
      return Response.json({
        data: {
          mergePullRequest: {
            pullRequest: {
              id: request.nodeId,
              merged: true,
              mergedAt: "2030-01-01T00:00:33Z",
              mergedBy: { __typename: "Bot", login: "review-merger" },
              headRefOid: head,
              baseRefName: "main",
            },
          },
        },
      });
    },
    governor: noLimit,
    record: () => undefined,
    now: () => Date.parse("2030-01-01T00:00:00Z"),
  };
  return { events, deps };
}

describe("delegated merge transport", () => {
  test("mints one repository's credential and sends one head-pinned mutation as the App", async () => {
    const { events, deps } = fixture();
    const res = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      {
        recordIntent(login) {
          expect(login).toBe("review-merger[bot]");
          expect(events.at(-1)?.path).toBe("host-current");
          return true;
        },
      },
      deps,
    );
    expect(res).toEqual(
      ok({ mergedAt: "2030-01-01T00:00:33Z", appLogin: "review-merger[bot]" }),
    );
    expect(events[1]?.body).toEqual({ permissions: { metadata: "read" } });
    expect(events[2]).toMatchObject({
      path: "/installation/repositories",
      auth: "Bearer ghs_inventory",
    });
    expect(events[3]?.body).toEqual({
      repository_ids: [41],
      permissions: {
        contents: "write",
        pull_requests: "write",
        checks: "read",
      },
    });
    const mutation = events.filter((event) =>
      String(event.body.query).startsWith("mutation"),
    );
    expect(mutation).toHaveLength(1);
    expect(mutation[0]?.auth).toBe("Bearer ghs_fixture");
    expect(mutation[0]?.body.variables).toEqual({
      input: {
        pullRequestId: request.nodeId,
        expectedHeadOid: head,
        mergeMethod: "SQUASH",
      },
    });
  });

  test.each([
    { noKey: true },
    { bypass: "withheld" },
    {
      bypass: [
        {
          actor_type: "Integration",
          actor_id: 25,
          bypass_mode: "pull_request",
        },
      ],
    },
    {
      classic: {
        required_pull_request_reviews: {
          bypass_pull_request_allowances: { apps: [{ slug: "review-merger" }] },
        },
      },
    },
    { anotherRepository: true },
    { movedHead: true },
    { movedBase: true },
    { addedLabel: true },
    { changedBody: true },
    { unresolvedThread: true },
    { changedCheck: true },
    { changedClosing: true },
  ])(
    "refuses missing, bypassing, mis-scoped, or stale merge evidence (%j)",
    async (options) => {
      const { events, deps } = fixture(options);
      const res = await mergeAtCertifiedHead(
        repo,
        identity,
        request,
        undefined,
        {
          recordIntent() {
            throw new Error(
              "transport tried to record a merge with ineligible evidence",
            );
          },
        },
        deps,
      );
      expect(res).toMatchObject({ ok: false, stage: "preflight" });
      expect(
        events.some((event) => String(event.body.query).startsWith("mutation")),
      ).toBe(false);
    },
  );

  test.each([{ broadInstallation: true }, { elevatedInventoryToken: true }])(
    "refuses an unsafe installation inventory before minting the write token (%j)",
    async (options) => {
      const { events, deps } = fixture(options);
      const result = await mergeAtCertifiedHead(
        repo,
        identity,
        request,
        undefined,
        { recordIntent: () => true },
        deps,
      );
      expect(result).toMatchObject({
        ok: false,
        stage: "preflight",
        failure: { code: "unauthorized" },
      });
      expect(
        events.filter((event) => event.path.endsWith("/access_tokens")),
      ).toHaveLength(1);
      expect(events.some((event) => event.path === "/graphql")).toBe(false);
    },
  );

  test("a lost mutation answer is marked as a sent attempt and receives no retry", async () => {
    const { events, deps } = fixture({ lostAnswer: true });
    const res = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      { recordIntent: () => true },
      deps,
    );
    expect(res).toMatchObject({
      ok: false,
      stage: "merge",
      failure: { code: "unreachable", sent: true },
    });
    expect(
      events.filter((event) => String(event.body.query).startsWith("mutation")),
    ).toHaveLength(1);
  });

  test("refuses changed tracker or drive evidence before recording the merge intent", async () => {
    const { events, deps } = fixture();
    const result = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      {
        async verifyEvidence(signal) {
          expect(signal.aborted).toBe(false);
          expect(events.at(-1)?.path).toEndWith("/access_tokens");
          return "the linked tracker item changed";
        },
        recordIntent() {
          throw new Error("a stale snapshot reached merge intent");
        },
      },
      deps,
    );
    expect(result).toMatchObject({
      ok: false,
      stage: "preflight",
      failure: { code: "invalid", reason: "the linked tracker item changed" },
    });
    expect(
      events.some((event) => ["host-current", "/graphql"].includes(event.path)),
    ).toBe(false);
  });

  test("refuses when the caller cannot persist the merge intent", async () => {
    const { events, deps } = fixture();
    const res = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      { recordIntent: () => false },
      deps,
    );
    expect(res).toMatchObject({ ok: false, stage: "preflight" });
    expect(
      events.some((event) => String(event.body.query).startsWith("mutation")),
    ).toBe(false);
  });
});
