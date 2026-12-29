import { expect, test } from "bun:test";
import {
  mergeGithub,
  type Target,
} from "../../packages/dispatcher/src/publisher/merge-github.ts";
import { mergeReadFingerprint } from "../../packages/protocol/src/merge-readiness.ts";
import { CLOSES_NOTHING } from "./hub-merge-fixture.ts";

const target: Target = {
  actionKind: "merge.send",
  repo: "sample/widgets",
  repositoryId: "1001",
  prNumber: 7,
  baseRef: "main",
  baseSha: "b".repeat(40),
  headSha: "a".repeat(40),
  forgeLogin: "alice-github",
  requestId: "wish-1",
};
const appCommit = "c".repeat(40);
const empty = { nodes: [], pageInfo: { hasNextPage: false } };
const origin = "https://forge.example.test";
const fixturePull = () => ({
  number: target.prNumber,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  headRefOid: target.headSha,
  baseRefName: target.baseRef,
  baseRef: { target: { oid: target.baseSha, file: null } },
  headRef: { target: { oid: target.headSha, statusCheckRollup: null } },
  ...CLOSES_NOTHING,
});

test("head check cursors preserve mixed-version merge evidence", () => {
  const check = {
    __typename: "CheckRun",
    databaseId: 1,
    conclusion: "SUCCESS",
  };
  const checked = (nodes: readonly object[], pageInfo: object) => ({
    ...fixturePull(),
    headRef: {
      target: {
        oid: target.headSha,
        statusCheckRollup: { contexts: { nodes, pageInfo } },
      },
    },
  });
  const legacyPage = { hasNextPage: false };
  const currentPage = { ...legacyPage, endCursor: "opaque-cursor" };
  const legacyEvidence =
    "sha256:3bbd99c8938aa95498e56d9c80b746d83ad78b38222e5dc4608de0ed938cb448";
  expect(mergeReadFingerprint(checked([check], legacyPage))).toBe(
    legacyEvidence,
  );
  expect(mergeReadFingerprint(checked([check], currentPage))).toBe(
    legacyEvidence,
  );

  const late = { ...check, databaseId: 101 };
  expect(mergeReadFingerprint(checked([check, late], currentPage))).not.toBe(
    mergeReadFingerprint(
      checked([check, { ...late, conclusion: "FAILURE" }], currentPage),
    ),
  );
});

test("publisher mode requires the exact GitHub CLEAN comparison and requester write access", async () => {
  const pull = fixturePull();
  let permission = "write";
  const request = async (url: string) => {
    if (url.endsWith("/permission")) return Response.json({ permission });
    if (url.includes("/rules/branches/")) return Response.json([]);
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: "Sample/Widgets",
          mergeCommitAllowed: true,
          squashMergeAllowed: true,
          pullRequest: pull,
        },
      },
    });
  };
  const forge = mergeGithub({
    api: origin,
    identity: "publisher",
    token: () => "fake",
    fetch: request as typeof fetch,
  });
  expect(await forge.inspect(target)).toEqual({
    kind: "ready",
    evidence: mergeReadFingerprint(pull),
    method: "merge",
    allowed: { merge: true, squash: true },
  });
  for (const [patch, code] of [
    [{ mergeStateStatus: "HAS_HOOKS" }, "rules-blocked"],
    [{ headRefOid: "d".repeat(40) }, "moved"],
    [
      { headRef: { target: { oid: appCommit, statusCheckRollup: null } } },
      "moved",
    ],
    [{ isDraft: true }, "draft"],
    [{ labels: { ...empty, nodes: [{ name: "jig:hold" }] } }, "hold-label"],
    [{ labels: { ...empty, nodes: [{ name: "JIG:Hold" }] } }, "hold-label"],
    [{ reviewThreads: { ...empty, totalCount: 1 } }, "github-unread"],
    [{ baseRef: { target: { oid: appCommit } } }, "moved"],
  ] as const) {
    Object.assign(pull, patch);
    expect(await forge.inspect(target)).toEqual({ kind: "waiting", code });
    Object.assign(pull, fixturePull());
  }
  permission = "read";
  expect(await forge.inspect(target)).toEqual({ kind: "access-ended" });
});

test("the publisher follows checks and review threads beyond the first page", async () => {
  const headPage = (nodes: readonly object[], next?: string) => ({
    target: {
      oid: target.headSha,
      statusCheckRollup: {
        contexts: {
          nodes,
          pageInfo: {
            hasNextPage: next !== undefined,
            endCursor: next ?? null,
          },
        },
      },
    },
  });
  let first = {
    ...fixturePull(),
    headRef: headPage([], "checks-next"),
    reviewThreads: {
      nodes: [],
      totalCount: 1,
      pageInfo: { hasNextPage: true, endCursor: "threads-next" },
    },
  };
  const thread = {
    id: "thread-1",
    isResolved: false,
    comments: { totalCount: 0, nodes: [] },
  };
  const check = {
    __typename: "CheckRun",
    databaseId: 1,
    name: "gates",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    isRequired: true,
    checkSuite: { app: { slug: "github-actions" } },
  };
  const second = {
    ...fixturePull(),
    headRef: headPage([check]),
    reviewThreads: {
      nodes: [thread],
      totalCount: 1,
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
  const variables: Record<string, unknown>[] = [];
  let nextHead = second.headRef;
  let replayFirst = first.headRef;
  const request = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (url.includes("/rules/branches/")) return Response.json([]);
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    variables.push(body.variables);
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: "Sample/Widgets",
          mergeCommitAllowed: true,
          squashMergeAllowed: true,
          pullRequest: body.query.includes("query JigPullCheckReplay")
            ? { ...first, checkPage0: replayFirst, checkPage1: nextHead }
            : body.variables.checks !== undefined ||
                body.variables.threads !== undefined
              ? { ...second, headRef: nextHead }
              : first,
        },
      },
    });
  };
  const forge = mergeGithub({
    api: origin,
    identity: "publisher",
    token: () => "fake",
    fetch: request as typeof fetch,
  });
  expect(await forge.inspect(target)).toEqual({
    kind: "waiting",
    code: "threads-open",
  });
  expect(variables).toHaveLength(3);
  expect(variables[1]).toMatchObject({
    checks: "checks-next",
    threads: "threads-next",
  });
  expect(variables[2]).toMatchObject({ check0: null, check1: "checks-next" });

  replayFirst = headPage([], "changed-cursor");
  expect(await forge.inspect(target)).toEqual({
    kind: "waiting",
    code: "github-unread",
  });

  replayFirst = first.headRef;
  thread.isResolved = true;
  const before = await forge.inspect(target);
  expect(before.kind).toBe("ready");
  nextHead = headPage([{ ...check, conclusion: "FAILURE" }]);
  const after = await forge.inspect(target);
  expect(after.kind).toBe("ready");
  expect(after).not.toEqual(before);

  nextHead = { target: { ...second.headRef.target, oid: appCommit } };
  expect(await forge.inspect(target)).toEqual({
    kind: "waiting",
    code: "github-unread",
  });

  // Even when all checks fit on one page, a thread continuation can
  // report that one of those checks has changed.
  first = { ...first, headRef: headPage([check]) };
  nextHead = first.headRef;
  expect((await forge.inspect(target)).kind).toBe("ready");
  nextHead = headPage([{ ...check, conclusion: "FAILURE" }]);
  expect(await forge.inspect(target)).toEqual({
    kind: "waiting",
    code: "github-unread",
  });
});

test("the publisher accepts a check replay larger than any one page", async () => {
  const pages = Array.from({ length: 19 }, (_, page) => ({
    target: {
      oid: target.headSha,
      statusCheckRollup: {
        contexts: {
          nodes: Array.from({ length: 100 }, (_, index) => ({
            __typename: "CheckRun",
            databaseId: page * 100 + index + 1,
            name: "integration / ".repeat(12),
            title: "All integration tests passed. ".repeat(12),
            status: "COMPLETED",
            conclusion: "SUCCESS",
            isRequired: true,
            startedAt: "2026-12-16T10:00:00Z",
            completedAt: "2026-12-16T10:00:02Z",
            checkSuite: { app: { slug: "github-actions" } },
          })),
          pageInfo: { hasNextPage: page < 18, endCursor: String(page + 1) },
        },
      },
    },
  }));
  const wrap = (pullRequest: object) => ({
    data: {
      repository: {
        databaseId: 1001,
        nameWithOwner: "Sample/Widgets",
        squashMergeAllowed: true,
        mergeCommitAllowed: true,
        pullRequest,
      },
    },
  });
  const replay = wrap({
    ...fixturePull(),
    ...Object.fromEntries(
      pages.map((ref, index) => [`checkPage${index}`, ref]),
    ),
  });
  expect(JSON.stringify(replay).length).toBeGreaterThan(1024 * 1024);
  const request = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (url.includes("/rules/branches/")) return Response.json([]);
    const { query, variables } = JSON.parse(String(init?.body));
    return Response.json(
      query.includes("query JigPullCheckReplay")
        ? replay
        : wrap({
            ...fixturePull(),
            headRef: pages[Number(variables.checks ?? 0)],
          }),
    );
  };
  const forge = mergeGithub({
    api: origin,
    identity: "publisher",
    token: () => "fake",
    fetch: request as typeof fetch,
  });
  expect((await forge.inspect(target)).kind).toBe("ready");
});

test("a checks page the publisher cannot read leaves the merge unknown", async () => {
  const first = {
    ...fixturePull(),
    headRef: {
      target: {
        oid: target.headSha,
        statusCheckRollup: {
          contexts: {
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: "checks-next" },
          },
        },
      },
    },
  };
  let continuation: unknown;
  const request = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (url.includes("/rules/branches/")) return Response.json([]);
    const body = JSON.parse(String(init?.body)) as {
      variables: Record<string, unknown>;
    };
    if (body.variables.checks !== undefined) {
      continuation = body.variables.checks;
      return Response.json({ errors: [{ message: "cut short" }] });
    }
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: "Sample/Widgets",
          mergeCommitAllowed: true,
          squashMergeAllowed: true,
          pullRequest: first,
        },
      },
    });
  };
  const forge = mergeGithub({
    api: origin,
    identity: "publisher",
    token: () => "fake",
    fetch: request as typeof fetch,
  });
  expect(await forge.inspect(target)).toEqual({
    kind: "waiting",
    code: "github-unread",
  });
  expect(continuation).toBe("checks-next");
});

test("the dedicated App requires evidence of installation and enforceable branch protection", async () => {
  let onInstallation = false;
  let bypass = ["owner"];
  const request = async (url: string) => {
    if (url.includes("/installation/repositories"))
      return Response.json({
        total_count: 1,
        repositories: [{ id: onInstallation ? 1001 : 1002 }],
      });
    if (url.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (url.includes("/rules/branches/")) return Response.json([]);
    if (url.endsWith("/protection"))
      return Response.json({
        enforce_admins: { enabled: true },
        required_pull_request_reviews: {
          bypass_pull_request_allowances: {
            users: bypass,
            teams: [],
            apps: [],
          },
        },
      });
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: target.repo,
          mergeCommitAllowed: true,
          squashMergeAllowed: true,
          pullRequest: fixturePull(),
        },
      },
    });
  };
  const forge = mergeGithub({
    api: origin,
    token: () => "fake",
    identity: "app",
    fetch: request as typeof fetch,
  });
  expect(await forge.inspect(target)).toEqual({
    kind: "waiting",
    code: "rules-unread",
  });
  onInstallation = true;
  expect(await forge.inspect(target)).toEqual({
    kind: "waiting",
    code: "rules-unread",
  });
  bypass = [];
  expect(await forge.inspect(target)).toMatchObject({ kind: "ready" });
});

test("the dedicated App merges under rulesets it cannot bypass, and under nothing less", async () => {
  const pullRequest = { type: "pull_request", ruleset_id: 5 };
  const checks = { type: "required_status_checks", ruleset_id: 6 };
  const held = { enforcement: "active", current_user_can_bypass: "never" };
  let rules: object = [];
  let rulesets: Record<string, object> = {};
  const asked: string[] = [];
  let classic: object | undefined = { checks: [] };
  /** What each token asks GitHub for. */
  const queries: Record<string, string> = {};
  const request = async (url: string, init?: RequestInit) => {
    const path = url.slice(origin.length);
    asked.push(path);
    if (path.startsWith("/installation/repositories"))
      return Response.json({ total_count: 1, repositories: [{ id: 1001 }] });
    if (path.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (path.includes("/rules/branches/"))
      return Response.json(rules, { status: Array.isArray(rules) ? 200 : 403 });
    const id = /\/rulesets\/(\d+)$/.exec(path)?.[1];
    if (id !== undefined)
      return rulesets[id]
        ? Response.json({ id: Number(id), ...rulesets[id] })
        : Response.json({}, { status: 404 });
    if (path.endsWith("/branches/main"))
      return Response.json({ protection: { required_status_checks: classic } });
    // This App has no access to Administration.
    if (path.endsWith("/protection")) return Response.json({}, { status: 403 });
    const bearer = new Headers(init?.headers).get("authorization") ?? "";
    queries[bearer] = `${queries[bearer] ?? ""}${String(init?.body)}`;
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: target.repo,
          mergeCommitAllowed: true,
          squashMergeAllowed: true,
          pullRequest: fixturePull(),
        },
      },
    });
  };
  const forge = mergeGithub({
    api: origin,
    token: () => "fake",
    issueToken: () => "publisher",
    identity: "app",
    fetch: request as typeof fetch,
  });
  const kind = async (applied: object, known: Record<string, object>) => {
    rules = applied;
    rulesets = known;
    return (await forge.inspect(target)).kind;
  };
  const both = [pullRequest, checks];
  expect(await kind(both, { 5: held, 6: held })).toBe("ready");
  // The App is asked for neither Administration nor Issues.
  expect(asked.some((path) => path.endsWith("/protection"))).toBe(false);
  expect(queries["Bearer fake"]).toContain("reviewThreads");
  expect(queries["Bearer fake"]).not.toContain("closingIssuesReferences");
  expect(queries["Bearer publisher"]).toContain("closingIssuesReferences");
  for (const bypass of ["always", "pull_requests_only", "exempt", undefined])
    expect(
      await kind(both, {
        5: held,
        6: { ...held, current_user_can_bypass: bypass },
      }),
    ).toBe("waiting");
  expect(await kind(both, { 5: held })).toBe("waiting");
  expect(
    await kind(both, { 5: held, 6: { ...held, enforcement: "evaluate" } }),
  ).toBe("waiting");
  expect(await kind([checks], { 6: held })).toBe("waiting");
  expect(await kind([], {})).toBe("waiting");
  expect(await kind({ message: "Forbidden" }, {})).toBe("waiting");
  // A check that classic protection requires must be in a ruleset too, from the
  // same App, also when it has not reported yet.
  const named = (...required: object[]) => ({
    ...checks,
    parameters: { required_status_checks: required },
  });
  const gates = { context: "gates", integration_id: 1 };
  const known = { 5: held, 6: held };
  classic = {
    checks: [
      { context: "gates", app_id: 1 },
      { context: "review", app_id: null },
    ],
  };
  for (const [rule, kindOf] of [
    [checks, "waiting"],
    [named(gates), "waiting"],
    [named({ context: "gates" }, { context: "review" }), "waiting"],
    [named({ ...gates, integration_id: 2 }, { context: "review" }), "waiting"],
    [named(gates, { context: "review", integration_id: 3 }), "ready"],
  ] as const)
    expect(await kind([pullRequest, rule], known)).toBe(kindOf);
  classic = undefined;
  expect(await kind([pullRequest, named(gates)], known)).toBe("waiting");
  classic = { checks: [] };
  const page = Array.from({ length: 100 }, () => pullRequest);
  expect(await kind(page, { 5: held })).toBe("waiting");
});

test("the HTTP write pins the head and read-back proves the attributed merge commit", async () => {
  let sent: object | undefined;
  const writes: RequestInit[] = [];
  let message =
    "subject\n\nMerge-requested-by: alice-github\nMerge-request-id: wish-1";
  let parents = [{ sha: target.baseSha }, { sha: target.headSha }];
  let status = 200;
  const request = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/merge")) {
      writes.push(init ?? {});
      sent = JSON.parse(String(init?.body));
      return Response.json({ merged: true }, { status });
    }
    if (url.includes("/commits/"))
      return Response.json({
        commit: {
          message,
        },
        parents,
      });
    return Response.json({
      merged: true,
      merge_commit_sha: appCommit,
      head: { sha: target.headSha },
      base: { ref: target.baseRef, repo: { id: 1001 } },
    });
  };
  const forge = mergeGithub({
    api: origin,
    token: () => "fake",
    identity: "publisher",
    fetch: request as typeof fetch,
  });
  expect(await forge.send(target)).toBeUndefined();
  expect(writes).toMatchObject([{ method: "PUT", redirect: "error" }]);
  expect(sent).toMatchObject({
    sha: target.headSha,
    merge_method: "merge",
    commit_message:
      "Merge-requested-by: alice-github\nMerge-request-id: wish-1",
  });
  expect(await forge.observe(target)).toEqual({
    kind: "merged",
    mergeCommitSha: appCommit,
  });
  message = `prefix-${message.replace("subject\n\n", "")}`;
  expect(await forge.observe(target)).toEqual({ kind: "contradicted" });
  parents = [{ sha: appCommit }, { sha: target.headSha }];
  expect(await forge.observe(target)).toEqual({ kind: "contradicted" });
  status = 405;
  expect(await forge.send(target)).toEqual({ kind: "refused" });
});

test("linear history, malformed rules, unresolved policy objects, and in-process verify stay safe", async () => {
  let rules: unknown[] = [];
  let linearClassic = false;
  let fileField: unknown = null;
  let parents = [{ sha: target.baseSha }, { sha: target.headSha }];
  const request = async (url: string, init?: RequestInit) => {
    if (url.includes("/installation/repositories"))
      return Response.json({ total_count: 1, repositories: [{ id: 1001 }] });
    if (url.endsWith("/permission"))
      return Response.json({ permission: "write" });
    if (url.includes("/rules/branches/")) return Response.json(rules);
    if (/\/rulesets\/\d+$/.test(url))
      return Response.json({
        id: Number(url.split("/").at(-1)),
        enforcement: "active",
        current_user_can_bypass: "never",
      });
    if (url.endsWith("/branches/main"))
      return Response.json({
        protection: { required_status_checks: { checks: [] } },
      });
    if (url.endsWith("/protection"))
      return Response.json({
        enforce_admins: { enabled: true },
        required_linear_history: { enabled: linearClassic },
        required_pull_request_reviews: {
          bypass_pull_request_allowances: { users: [], teams: [], apps: [] },
        },
      });
    if (init?.method === "PUT") return Response.json({ merged: true });
    if (url.includes("/commits/"))
      return Response.json({
        commit: {
          message: `Ship (#7)\n\nMerge-requested-by: ${target.forgeLogin}\nMerge-request-id: ${target.requestId}`,
        },
        parents,
      });
    if (url.endsWith("/pulls/7"))
      return Response.json({
        merged: true,
        merge_commit_sha: appCommit,
        head: { sha: target.headSha },
        base: { ref: target.baseRef, repo: { id: 1001 } },
      });
    return Response.json({
      data: {
        repository: {
          databaseId: 1001,
          nameWithOwner: target.repo,
          mergeCommitAllowed: true,
          squashMergeAllowed: true,
          pullRequest: {
            ...fixturePull(),
            baseRef: { target: { oid: target.baseSha, file: fileField } },
          },
        },
      },
    });
  };
  const appForge = mergeGithub({
    api: origin,
    token: () => "fake",
    identity: "app",
    fetch: request as typeof fetch,
  });
  const pubForge = mergeGithub({
    api: origin,
    token: () => "fake",
    identity: "publisher",
    fetch: request as typeof fetch,
  });

  // Classic branch protection with required_linear_history selects squash.
  linearClassic = true;
  expect(await appForge.inspect(target)).toMatchObject({
    kind: "ready",
    method: "squash",
    allowed: { merge: false, squash: true },
  });
  linearClassic = false;

  // Ruleset with required_linear_history selects squash in both app and publisher modes.
  rules = [
    { type: "pull_request", ruleset_id: 5 },
    { type: "required_linear_history", ruleset_id: 5 },
  ];
  expect(await appForge.inspect(target)).toMatchObject({
    kind: "ready",
    method: "squash",
    allowed: { merge: false, squash: true },
  });
  expect(await pubForge.inspect(target)).toMatchObject({
    kind: "ready",
    method: "squash",
    allowed: { merge: false, squash: true },
  });

  // Malformed rule entry without a string type fails closed.
  rules = [{ ruleset_id: 5 }];
  expect(await pubForge.inspect(target)).toEqual({
    kind: "waiting",
    code: "rules-unread",
  });
  rules = [];

  // Present file entry with unresolved object: null fails closed.
  fileField = { object: null };
  expect(await pubForge.inspect(target)).toMatchObject({ kind: "waiting" });
  fileField = null;

  // Cross-tick verify (a fresh mergeGithub sharing sentMethods, as in
  // publisherMergeCycle) still rejects a two-parent commit after a squash send.
  const sentMethods = new Map<string, "merge" | "squash">();
  const tick1 = mergeGithub({
    api: origin,
    token: () => "fake",
    identity: "publisher",
    sentMethods,
    fetch: request as typeof fetch,
  });
  const tick2 = mergeGithub({
    api: origin,
    token: () => "fake",
    identity: "publisher",
    sentMethods,
    fetch: request as typeof fetch,
  });
  await tick1.send(target, { method: "squash", title: "Ship" });
  expect(await tick2.observe(target)).toEqual({ kind: "contradicted" });
  parents = [{ sha: target.baseSha }];
  expect(await tick2.observe(target)).toEqual({
    kind: "merged",
    mergeCommitSha: appCommit,
  });
});
