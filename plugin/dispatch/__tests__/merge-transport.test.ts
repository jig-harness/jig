import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { BudgetGovernor } from "../../shared/outbound/budget-governor.ts";
import type { CallRecord } from "../../shared/outbound/ledger.ts";
import { currentMs } from "../../shared/time.ts";
import type { HeadCheck } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import {
  checkMergeAuthority,
  mergeAtCertifiedHead,
  type MergeTransportDependencies,
} from "../lib/merge-transport.ts";
import { answerUnread } from "../lib/merge-transport-app.ts";
import {
  protectionReader,
  verifyProtection,
} from "../lib/merge-transport-protection.ts";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const repo = {
  path: "/checkout",
  slug: "example/project",
  defaultBranch: "main",
};
const identity = { appId: 25, installationId: 32 };
const now = Date.parse("2030-01-01T00:00:00Z");
const mergeCommit = "8".repeat(40);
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
  workflows: "write",
  metadata: "read",
};
const { workflows: _workflows, ...withoutWorkflows } = permissions;
const noLimit: BudgetGovernor = {
  admit: () => 0,
  observe: () => undefined,
};

function checkList(count: number): HeadCheck[] {
  return Array.from({ length: count }, (_, index) => ({
    ...request.checks[0],
    name: `gates-${String(index).padStart(3, "0")}`,
  }));
}

function fixture(
  options: {
    bypass?: unknown;
    classic?: unknown;
    anotherRepository?: boolean;
    broadInstallation?: boolean;
    elevatedInventoryToken?: boolean;
    missingWorkflowPermission?: boolean;
    writeTokenPermissions?: "ordinary" | "workflow";
    movedHead?: boolean;
    movedBase?: boolean;
    addedLabel?: boolean;
    changedBody?: boolean;
    unresolvedThread?: boolean;
    changedCheck?: boolean;
    changedClosing?: boolean;
    checks?: readonly HeadCheck[];
    noKey?: boolean;
    mutation?: unknown;
    observed?: unknown;
    missingAnswer?: "mutation" | "reread";
    delayBeforeSend?: number;
    /** An HTTP status the App's installation, token or repository listing answers with. */
    deny?: {
      at: "installation" | "token" | "repositories";
      status: 401 | 403;
      rateLimited?: boolean;
    };
  } = {},
) {
  const events: Array<{
    path: string;
    auth: string | null;
    body: Record<string, unknown>;
  }> = [];
  let elapsed = 0;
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
      if (path.includes("/rules/branches/main"))
        return ok([{ type: "pull_request", ruleset_id: 17 }]);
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
      elapsed += options.delayBeforeSend ?? 0;
      const checks = options.checks ?? request.checks;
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
                        pageInfo: { hasNextPage: checks.length > 100 },
                        nodes: checks.map((check, index) => ({
                          __typename: "StatusContext",
                          context: check.name,
                          state:
                            options.changedCheck && index === 0
                              ? "PENDING"
                              : "SUCCESS",
                          isRequired: true,
                        })),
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
      const denied = options.deny;
      if (
        denied !== undefined &&
        path ===
          {
            installation: "/repos/example/project/installation",
            token: "/app/installations/32/access_tokens",
            repositories: "/installation/repositories",
          }[denied.at]
      )
        return deniedResponse(denied);
      if (path.endsWith("/installation"))
        return Response.json({
          id: 32,
          app_id: 25,
          app_slug: "review-merger",
          repository_selection: "selected",
          permissions: options.missingWorkflowPermission
            ? withoutWorkflows
            : permissions,
          suspended_at: null,
        });
      if (path.endsWith("/access_tokens")) {
        const inventoryToken =
          body.permissions?.metadata === "read" &&
          body.repository_ids === undefined &&
          body.repositories === undefined;
        const writePermissions =
          options.writeTokenPermissions === "ordinary"
            ? withoutWorkflows
            : options.writeTokenPermissions === "workflow" ||
                body.permissions?.workflows === "write"
              ? permissions
              : withoutWorkflows;
        return Response.json({
          token: inventoryToken ? "ghs_inventory" : "ghs_fixture",
          permissions:
            inventoryToken && !options.elevatedInventoryToken
              ? { metadata: "read" }
              : writePermissions,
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
      if (typeof body.query !== "string")
        throw new Error(`unrecognized fixture route: ${path}`);
      return graphqlResponse(body.query);
    },
    governor: noLimit,
    record: () => undefined,
    now: () => now + elapsed,
  };
  function graphqlResponse(query: string): Response {
    if (query.startsWith("query")) {
      if (options.missingAnswer === "reread") throw new Error("no answer");
      return Response.json({
        data: {
          rateLimit: { cost: 1, limit: 5000, remaining: 4999 },
          repository: {
            pullRequest: options.observed ?? {
              id: request.nodeId,
              state: "MERGED",
              headRefOid: head,
              baseRefName: "main",
              mergeCommit: { oid: mergeCommit },
            },
          },
        },
      });
    }
    if (options.missingAnswer === "mutation") throw new Error("no answer");
    return Response.json({
      data: {
        mergePullRequest: {
          pullRequest: options.mutation ?? {
            baseRefName: "main",
            mergeCommit: { oid: mergeCommit },
          },
        },
      },
    });
  }
  return {
    events,
    deps,
    advance: (ms: number) => {
      elapsed += ms;
    },
  };
}

function deniedResponse(denied: { status: 401 | 403; rateLimited?: boolean }) {
  return Response.json(
    {
      message: denied.rateLimited
        ? "API rate limit exceeded"
        : "Bad credentials",
    },
    {
      status: denied.status,
      ...(denied.rateLimited ? { headers: { "Retry-After": "120" } } : {}),
    },
  );
}

describe("delegated merge transport", () => {
  test("admits 100 checks and pins the write to the certified head", async () => {
    const checks = checkList(100);
    const { events, deps } = fixture({ checks });
    const res = await mergeAtCertifiedHead(
      repo,
      identity,
      { ...request, checks },
      undefined,
      {
        admissionReadStartedAt: now,
        recordIntent(app) {
          expect(app).toBe("review-merger[bot]");
          expect(events.at(-1)?.path).toBe("host-current");
          return true;
        },
      },
      deps,
    );
    expect(res).toMatchObject({ ok: true });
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
    expect(mutation[0]).toMatchObject({
      path: "/graphql",
      auth: "Bearer ghs_fixture",
      body: {
        variables: {
          input: {
            pullRequestId: request.nodeId,
            expectedHeadOid: head,
            mergeMethod: "SQUASH",
          },
        },
      },
    });
    expect(
      events.filter((event) => String(event.body.query).startsWith("query")),
    ).toHaveLength(1);
  });

  test("an ordinary merge neither requires nor requests Workflows write", async () => {
    const { events, deps } = fixture({ missingWorkflowPermission: true });
    const result = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      { admissionReadStartedAt: now, recordIntent: () => true },
      deps,
    );
    expect(result).toMatchObject({ ok: true });
    expect(events[3]?.body).toEqual({
      repository_ids: [41],
      permissions: {
        contents: "write",
        pull_requests: "write",
        checks: "read",
      },
    });
    expect(
      events.some((event) => String(event.body.query).startsWith("mutation")),
    ).toBe(true);
  });

  test("an admitted workflow change requests Workflows write", async () => {
    const { events, deps } = fixture();
    const result = await mergeAtCertifiedHead(
      repo,
      identity,
      { ...request, workflowChanges: true },
      undefined,
      { admissionReadStartedAt: now, recordIntent: () => true },
      deps,
    );
    expect(result).toMatchObject({ ok: true });
    expect(events[3]?.body).toEqual({
      repository_ids: [41],
      permissions: {
        contents: "write",
        pull_requests: "write",
        checks: "read",
        workflows: "write",
      },
    });
    expect(
      events.some((event) => String(event.body.query).startsWith("mutation")),
    ).toBe(true);
  });

  test("an ordinary merge refuses a token response that adds Workflows write", async () => {
    const { events, deps } = fixture({ writeTokenPermissions: "workflow" });
    const result = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      { admissionReadStartedAt: now, recordIntent: () => true },
      deps,
    );
    expect(result).toMatchObject({
      ok: false,
      stage: "preflight",
      failure: { code: "unauthorized" },
    });
    expect(
      events.some((event) => String(event.body.query).startsWith("mutation")),
    ).toBe(false);
  });

  test.each([
    { missingWorkflowPermission: true },
    { writeTokenPermissions: "ordinary" as const },
  ])(
    "a workflow-changing merge refuses missing Workflows permission (%j)",
    async (options) => {
      const { events, deps } = fixture(options);
      const result = await mergeAtCertifiedHead(
        repo,
        identity,
        { ...request, workflowChanges: true },
        undefined,
        { admissionReadStartedAt: now, recordIntent: () => true },
        deps,
      );
      expect(result).toMatchObject({
        ok: false,
        stage: "preflight",
        failure: { code: "unauthorized" },
      });
      expect(
        events.some((event) => String(event.body.query).startsWith("mutation")),
      ).toBe(false);
    },
  );

  test("treats a rate-limited HTTP 403 from the App as an unread answer", async () => {
    const { deps } = fixture({
      deny: { at: "installation", status: 403, rateLimited: true },
    });
    const checked = await checkMergeAuthority(
      repo,
      identity,
      false,
      undefined,
      deps,
    );
    expect(checked).toMatchObject({
      ok: false,
      failure: { code: "rate-limited" },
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
          admissionReadStartedAt: now,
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
        { admissionReadStartedAt: now, recordIntent: () => true },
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

  test("refuses changed tracker or drive evidence before recording the merge intent", async () => {
    const { events, deps } = fixture();
    const result = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      {
        admissionReadStartedAt: now,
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

  test.each([
    { mutation: { baseRefName: "other", mergeCommit: { oid: mergeCommit } } },
    { mutation: { baseRefName: "main", mergeCommit: null } },
    { missingAnswer: "mutation" as const },
    {
      observed: {
        id: request.nodeId,
        state: "MERGED",
        headRefOid: "9".repeat(40),
        baseRefName: "main",
        mergeCommit: { oid: mergeCommit },
      },
    },
    {
      observed: {
        id: request.nodeId,
        state: "MERGED",
        headRefOid: head,
        baseRefName: "other",
        mergeCommit: { oid: mergeCommit },
      },
    },
    { observed: { state: "MERGED" } },
    { missingAnswer: "reread" as const },
  ])(
    "reports an unconfirmed merge as a verification failure (%j)",
    async (options) => {
      const { events, deps } = fixture(options);
      const result = await mergeAtCertifiedHead(
        repo,
        identity,
        request,
        undefined,
        { admissionReadStartedAt: now, recordIntent: () => true },
        deps,
      );
      expect(result).toMatchObject({
        ok: false,
        stage: "verify",
        failure: { sent: true, reason: expect.stringContaining(head) },
      });
      expect(
        events.filter((event) =>
          String(event.body.query).startsWith("mutation"),
        ),
      ).toHaveLength(1);
      expect(
        events.filter((event) => String(event.body.query).startsWith("query")),
      ).toHaveLength(
        "mutation" in options ||
          ("missingAnswer" in options && options.missingAnswer === "mutation")
          ? 0
          : 1,
      );
    },
  );

  test("identifies evidence that expires during preflight without sending", async () => {
    const { events, deps } = fixture({ delayBeforeSend: 2_000 });
    const result = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      {
        admissionReadStartedAt: now - 59_000,
        recordIntent() {
          throw new Error("stale admission reached merge intent");
        },
      },
      deps,
    );
    expect(result).toMatchObject({ ok: false, stage: "stale" });
    expect(events.some((event) => event.path === "/graphql")).toBe(false);
  });

  test("releases the merge reservation if evidence expires during budget admission", async () => {
    const { events, deps, advance } = fixture();
    const released: string[] = [];
    deps.governor = {
      ...noLimit,
      admit(_system, _key, options) {
        if (options?.reserve === "complexity") {
          options.onReserved?.("complexity");
          advance(2_000);
        }
        return now;
      },
      release(_key, window) {
        released.push(window);
      },
    };
    const result = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      {
        admissionReadStartedAt: now - 59_000,
        recordIntent() {
          throw new Error("expired evidence reached merge intent");
        },
      },
      deps,
    );
    expect(result).toMatchObject({ ok: false, stage: "stale" });
    expect(events.some((event) => event.path === "/graphql")).toBe(false);
    expect(released).toEqual(["complexity"]);
  });

  test("checks the merge after the admission window and accounts for the read", async () => {
    const { deps, advance } = fixture();
    const records: CallRecord[] = [];
    const fetch = deps.fetch;
    deps.fetch = async (url, init) => {
      const answer = await fetch(url, init);
      if (String(init.body).includes("mutation JigMergePull")) advance(2_000);
      return answer;
    };
    deps.record = (record) => records.push(record);
    const result = await mergeAtCertifiedHead(
      repo,
      identity,
      request,
      undefined,
      { admissionReadStartedAt: now - 59_000, recordIntent: () => true },
      deps,
    );
    expect(result).toMatchObject({ ok: true, value: { mergeCommit } });
    expect(records.at(-1)).toMatchObject({
      operation: "dispatch.merge-app.verify-merge",
      repository: repo.slug,
      cost: 1,
      estimated: false,
      requests: 1,
      failure: null,
    });
  });

  test("refuses more than 100 admitted checks before App preflight", async () => {
    const checks = checkList(101);
    const { events, deps } = fixture({ checks });
    const res = await mergeAtCertifiedHead(
      repo,
      identity,
      { ...request, checks },
      undefined,
      { admissionReadStartedAt: now, recordIntent: () => true },
      deps,
    );
    expect(res).toMatchObject({
      ok: false,
      stage: "preflight",
      failure: { code: "invalid", reason: expect.stringMatching(/100/) },
    });
    expect(events).toEqual([]);
  });

  test("checks only the rulesets active for the destination", async () => {
    const reads: string[] = [];
    const result = await verifyProtection(
      repo,
      25,
      "review-merger[bot]",
      async (path) => {
        reads.push(path);
        if (path.endsWith("/protection")) return ok(null);
        if (path.includes("/rules/branches/main"))
          return ok([{ type: "pull_request", ruleset_id: 17 }]);
        if (path.includes("/rulesets?"))
          return ok([
            { id: 17, target: "branch", enforcement: "active" },
            { id: 18, target: "tag", enforcement: "active" },
            { id: 19, target: "branch", enforcement: "disabled" },
          ]);
        if (path.endsWith("/rulesets/17"))
          return ok({ id: 17, bypass_actors: [] });
        return ok({ id: Number(path.split("/").at(-1)) });
      },
    );
    expect(result).toEqual(ok(undefined));
    expect(reads.filter((path) => /rulesets\/\d+$/.test(path))).toEqual([
      "repos/example/project/rulesets/17",
    ]);
  });

  test("still refuses an applicable ruleset that names the App as a bypass actor", async () => {
    const result = await verifyProtection(
      repo,
      25,
      "review-merger[bot]",
      async (path) => {
        if (path.endsWith("/protection")) return ok(null);
        if (path.includes("/rules/branches/main"))
          return ok([{ type: "pull_request", ruleset_id: 17 }]);
        if (path.includes("/rulesets?")) return ok([{ id: 17 }]);
        return ok({
          id: 17,
          bypass_actors: [{ actor_type: "Integration", actor_id: 25 }],
        });
      },
    );
    expect(result).toMatchObject({
      ok: false,
      failure: { code: "unauthorized" },
    });
  });

  test("reads a structured 404 as absent classic protection regardless of its diagnostic", async () => {
    const reader = protectionReader(
      { ...repo, path: "/tmp/opencode/no-merge-protection-checkout" },
      {
        deadline: currentMs() + 5_000,
        signal: AbortSignal.timeout(5_000),
      },
      async () => ({
        code: 1,
        stdout:
          'HTTP/2 404\r\nContent-Type: application/json\r\n\r\n{"message":"Classic protection is unavailable"}',
        stderr: "HTTP 404: Classic protection is unavailable",
        timedOut: false,
        bufferExceeded: false,
        spawnFailed: false,
        stderrTail: "",
      }),
    );
    const result = await reader(
      "repos/example/project/branches/main/protection",
    );
    expect(result).toEqual(ok(null));
    const otherEndpoint = await reader("repos/example/project/rulesets/17");
    expect(otherEndpoint).toMatchObject({
      ok: false,
      failure: { code: "not-found" },
    });
  });
});

describe("the read-only merge authority check", () => {
  test("tells an answer that does not read from a refusal", async () => {
    const check = async (options: Parameters<typeof fixture>[0]) => {
      const { deps } = fixture(options);
      const checked = await checkMergeAuthority(
        repo,
        identity,
        false,
        undefined,
        deps,
      );
      return checked.ok ? null : answerUnread(checked.failure);
    };
    expect(await check({ classic: "not protection" })).toBe(true);
    expect(
      await check({
        bypass: [
          {
            actor_type: "Integration",
            actor_id: 25,
            bypass_mode: "pull_request",
          },
        ],
      }),
    ).toBe(false);
    expect(await check({ noKey: true })).toBe(false);
  });

  test("reaches no App and reads no protection for a target a merge would not send", async () => {
    const { events, deps } = fixture();
    const checked = await checkMergeAuthority(
      { ...repo, slug: "example/.." },
      identity,
      false,
      undefined,
      deps,
    );
    expect(checked).toMatchObject({ ok: false, failure: { code: "invalid" } });
    expect(events).toEqual([]);
  });

  test("calls a protection endpoint that fails, or a ruleset outside the listing, unread", async () => {
    const answers: Record<string, unknown> = {
      "repos/example/project/rules/branches/main?per_page=100": [
        { type: "pull_request", ruleset_id: 17 },
      ],
      "repos/example/project/rulesets?includes_parents=true&per_page=100": [],
    };
    const unlisted = await verifyProtection(
      repo,
      25,
      "example-merger[bot]",
      async (path) => ok(answers[path] ?? null),
    );
    const refusedRead = await verifyProtection(
      repo,
      25,
      "example-merger[bot]",
      async () => ({
        ok: false,
        failure: outboundFailure("unauthorized", "not visible"),
      }),
    );
    for (const checked of [unlisted, refusedRead])
      expect(!checked.ok && answerUnread(checked.failure)).toBe(true);
  });

  test.each([
    ["installation", 401],
    ["installation", 403],
    ["token", 401],
    ["token", 403],
    ["repositories", 401],
    ["repositories", 403],
  ] as const)(
    "an HTTP %s %s from the App is a refusal, not an unread answer",
    async (at, status) => {
      const { deps } = fixture({ deny: { at, status } });
      const checked = await checkMergeAuthority(
        repo,
        identity,
        false,
        undefined,
        deps,
      );
      expect(checked).toMatchObject({
        ok: false,
        failure: { code: "unauthorized" },
      });
      expect(!checked.ok && answerUnread(checked.failure)).toBe(false);
    },
  );

  test("reads the App and the protection a merge reads, and writes nothing", async () => {
    const { events, deps } = fixture();
    const protection: string[] = [];
    const checked = await checkMergeAuthority(repo, identity, true, undefined, {
      ...deps,
      readProtection: (path) => {
        protection.push(path);
        return deps.readProtection(path);
      },
    });
    expect(checked).toEqual(ok(undefined));
    expect(events.map((event) => event.path)).toEqual([
      "/repos/example/project/installation",
      "/app/installations/32/access_tokens",
      "/installation/repositories",
      "/app/installations/32/access_tokens",
    ]);
    expect(events[3]?.body.permissions).toMatchObject({ workflows: "write" });
    expect(protection).toEqual([
      "repos/example/project/branches/main/protection",
      "repos/example/project/rules/branches/main?per_page=100",
      "repos/example/project/rulesets?includes_parents=true&per_page=100",
      "repos/example/project/rulesets/17",
    ]);
  });

  test.each([
    { noKey: true },
    { anotherRepository: true },
    {
      bypass: [
        {
          actor_type: "Integration",
          actor_id: 25,
          bypass_mode: "pull_request",
        },
      ],
    },
  ])("refuses as a merge would (%j)", async (options) => {
    const { events, deps } = fixture(options);
    const checked = await checkMergeAuthority(
      repo,
      identity,
      false,
      undefined,
      deps,
    );
    expect(checked).toMatchObject({ ok: false });
    expect(
      events.some(
        (event) => event.path === "/graphql" || event.path === "host-current",
      ),
    ).toBe(false);
  });
});
