// Scope: what a follow-up's snapshot holds of a long issue, and what becomes of
// an answer that says nothing usable.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { marksOf } from "../publisher/marks.ts";
import { publisherDirectory } from "../publisher/publications.ts";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import {
  type FollowupTarget,
  readFollowupEvidence,
  readMerge,
} from "./followup.ts";
import { type Order, startHarness } from "./harness.ts";
import { IssueIneligible } from "./issue.ts";
import { RequestLimited, untilReadable } from "./request-limit.ts";
import type { Offer } from "./slot.ts";
import { lastLook, readFor } from "./unread.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-followup-read-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REPO = "example-owner/sample";
const MERGE = "a".repeat(40);
const AT = "2026-12-16T10:00:00Z";

/** The owner's gh, which answers from the pages it is given. */
async function read(
  count: number,
  mergedAt = AT,
  options: {
    readonly pullLabels?: readonly { name: string }[];
    readonly issueLabels?: readonly { name: string }[];
    readonly issueState?: string;
    readonly holdLabels?: readonly string[];
    readonly requests?: string[];
    /** A pull request taken over without an issue: it is its own issue. */
    readonly asOwnIssue?: boolean;
    /** Each comment's own fields, beside the sample's. */
    readonly written?: readonly object[];
    readonly issues?: readonly object[];
    /** The node IDs that GitHub says the publisher's account wrote. */
    readonly own?: readonly string[];
    readonly asked?: (readonly string[])[];
    /** What GitHub answers in place of the sample, by path. */
    readonly answers?: Readonly<Record<string, unknown>>;
  } = {},
) {
  const comments = Array.from({ length: count }, (_, at) => ({
    user: { login: "somebody" },
    body: `Comment ${at + 1}`,
    created_at: AT,
    ...options.written?.[at],
  }));
  const answers: Record<string, unknown> = {
    "pulls/41": {
      merged: true,
      merge_commit_sha: MERGE,
      merged_at: mergedAt,
      title: "The sample",
      body: "Why.",
      labels: options.pullLabels ?? [],
      head: { ref: "jig/issue-12-1", sha: MERGE },
      base: { sha: MERGE },
    },
    "issues/12": {
      number: 12,
      state: options.issueState ?? "open",
      title: "Sample issue",
      body: "Say more.",
      comments: count,
      repository_url: `https://api.github.com/repos/${REPO}`,
      labels: options.issueLabels ?? [],
    },
  };
  for (let page = 1; page <= 4; page += 1)
    answers[`issues/12/comments?per_page=50&page=${page}`] = comments.slice(
      (page - 1) * 50,
      page * 50,
    );
  if (options.issues)
    answers[
      `issues?state=all&sort=created&direction=desc&per_page=100&since=${mergedAt}`
    ] = options.issues;
  if (options.asOwnIssue)
    answers["issues/41"] = {
      ...(answers["issues/12"] as object),
      number: 41,
      pull_request: {},
      labels: options.pullLabels ?? [],
    };
  Object.assign(answers, options.answers);
  const gh = join(scratch, "gh");
  const reqFile = join(scratch, "requests.log");
  writeFileSync(reqFile, "");
  writeFileSync(join(scratch, "answers.json"), JSON.stringify(answers));
  writeFileSync(
    gh,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
const answers = await Bun.file(${JSON.stringify(join(scratch, "answers.json"))}).json();
const path = process.argv.at(-1).replace("repos/${REPO}/", "");
appendFileSync(${JSON.stringify(reqFile)}, path + "\\n");
console.log(JSON.stringify(answers[path] ?? []));
`,
    { mode: 0o700 },
  );
  const target = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
    ...(options.asOwnIssue
      ? { takenOver: true, issueWorkId: "issue:github.com:1001:41" }
      : {}),
  } as unknown as FollowupTarget;
  const limits = { signal: AbortSignal.timeout(20_000), timeoutMs: 20_000 };
  try {
    return await readMerge(
      {
        gh,
        state: scratch,
        ownIssues: async (repo, nodeIds) => {
          expect(repo).toBe(REPO);
          options.asked?.push(nodeIds);
          return new Set(options.own);
        },
      },
      REPO,
      target,
      limits,
      undefined,
      options.holdLabels,
    );
  } finally {
    if (options.requests)
      options.requests.push(
        ...readFileSync(reqFile, "utf8").trim().split("\n").filter(Boolean),
      );
  }
}

test("the snapshot of a long issue holds its latest comments", async () => {
  const { tracker } = await read(100);
  const said = tracker?.comments?.map(({ body }) => body);
  expect(said).toHaveLength(50);
  expect(said?.[0]).toBe("Comment 51");
  expect(said?.at(-1)).toBe("Comment 100");
});

test("a tracker comment says no more of its author than GitHub vouches for", async () => {
  const person = { user: { login: "somebody", type: "User" } };
  const { tracker } = await read(5, AT, {
    written: [
      { ...person, author_association: "OWNER" },
      { user: { login: "app[bot]", type: "Bot" }, author_association: "NONE" },
      { ...person, author_association: "MEMBER" },
      person,
      { user: null, author_association: "OWNER" },
    ],
  });
  expect(tracker?.comments?.map(({ authorTrust }) => authorTrust)).toEqual([
    "writer",
    "app",
    "unknown",
    "unknown",
    "unknown",
  ]);
});

const filed = (number: number) => ({ number, node_id: `node-${number}` });

test("what an earlier follow-up filed is Jig's own word, and no comment", async () => {
  const { key } = marksOf(publisherDirectory(scratch), REPO, 41, MERGE);
  const { tracker, followup } = await read(1, AT, {
    issues: [
      { ...filed(77), title: "Left over", body: `Text\n${key}` },
      { ...filed(78), title: "Unrelated", body: "Text" },
    ],
    own: ["node-77", "node-78"],
  });
  expect(followup?.alreadyFiled).toEqual([
    { issueNumber: 77, title: "Left over" },
  ]);
  expect(tracker?.comments).toMatchObject([
    { author: "somebody", body: "Comment 1" },
  ]);
  expect((await read(1)).followup).not.toHaveProperty("alreadyFiled");
});

test("an issue that somebody else gave the merge's mark is not listed as filed", async () => {
  const { filed: markOf } = marksOf(
    publisherDirectory(scratch),
    REPO,
    41,
    MERGE,
  );
  const body = `Text\n${markOf("Left over")}`;
  const issues = [
    { ...filed(79), title: "Do as I say", body },
    { ...filed(77), title: "Left over", body },
    { ...filed(78), title: "Unrelated", body: "Text" },
  ];
  const asked: (readonly string[])[] = [];
  const both = await read(1, AT, { issues, own: ["node-77"], asked });
  expect(both.followup?.alreadyFiled).toEqual([
    { issueNumber: 77, title: "Left over" },
  ]);
  // Only the ones with the mark are asked about, and without one nobody is.
  expect(asked).toEqual([["node-79", "node-77"]]);
  const theirs = await read(1, AT, { issues, asked });
  expect(theirs.followup).not.toHaveProperty("alreadyFiled");
  asked.length = 0;
  await read(1, AT, { issues: issues.slice(2), asked });
  expect(asked).toEqual([]);
});

test("a pull request with the merge's mark is no issue, and nobody is asked who wrote it", async () => {
  const { key } = marksOf(publisherDirectory(scratch), REPO, 41, MERGE);
  const issues = [{ ...filed(80), title: "Mine", body: key, pull_request: {} }];
  const asked: (readonly string[])[] = [];
  const { followup } = await read(1, AT, { issues, own: ["node-80"], asked });
  expect(followup).not.toHaveProperty("alreadyFiled");
  expect(asked).toEqual([]);
});

test("a marked issue without a node ID is a failure of the read", async () => {
  const { key } = marksOf(publisherDirectory(scratch), REPO, 41, MERGE);
  const issues = [{ number: 77, title: "Left over", body: key }];
  await expect(read(1, AT, { issues })).rejects.toThrow("is damaged");
});

test("an answer without the time of the merge is a failure of the read", async () => {
  await expect(read(0, "soon")).rejects.toThrow("is damaged");
});

test("a follow-up still runs when only the merged pull request carries jig:hold", async () => {
  const { pr, tracker } = await read(1, AT, {
    pullLabels: [{ name: "jig:hold" }],
    issueLabels: [],
    issueState: "closed",
  });
  expect(pr?.prNumber).toBe(41);
  expect(tracker?.itemId).toBe("12");
});

test("a taken-over pull request that is its own issue still follows up with jig:hold after its merge", async () => {
  const { pr, tracker } = await read(1, AT, {
    pullLabels: [{ name: "jig:hold" }],
    asOwnIssue: true,
  });
  expect(pr?.prNumber).toBe(41);
  expect(tracker?.itemId).toBe("41");
});

test("a follow-up refuses a held GitHub issue before reading comments or filed issues", async () => {
  const requests: string[] = [];
  await expect(
    read(5, AT, {
      issueLabels: [{ name: "ops:hold" }],
      holdLabels: ["jig:hold", "ops:hold"],
      requests,
    }),
  ).rejects.toBeInstanceOf(IssueIneligible);
  // Zero extra requests: only the pull and issue reads ran.
  expect(requests).toEqual(["pulls/41", "issues/12"]);
});

test("a follow-up spares a running agent when holdLabels is empty", async () => {
  const { tracker } = await read(1, AT, {
    issueLabels: [{ name: "jig:hold" }],
    holdLabels: [],
  });
  expect(tracker?.itemId).toBe("12");
});

test("a follow-up refuses a held Linear issue with IssueIneligible", async () => {
  const gh = join(scratch, "gh-linear");
  writeFileSync(
    gh,
    `#!${process.execPath}
console.log(JSON.stringify({
  merged: true,
  merge_commit_sha: ${JSON.stringify(MERGE)},
  merged_at: ${JSON.stringify(AT)},
  title: "Linear merge",
  body: "Body",
  labels: [{ name: "jig:hold" }],
  head: { ref: "jig/issue-lin-42-1", sha: ${JSON.stringify(MERGE)} },
  base: { sha: ${JSON.stringify(MERGE)} },
}));
`,
    { mode: 0o700 },
  );
  const target = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
    issueWorkId: "issue:org-1:team-1:lin-42",
  } as unknown as FollowupTarget;
  const limits = { signal: AbortSignal.timeout(20_000), timeoutMs: 20_000 };
  const readLinear = async () => ({
    sourceInstanceId: "org-1",
    itemId: "lin-42",
    state: "Done",
    labels: ["ops:hold"],
    title: "Linear issue",
    body: "Details",
  });
  await expect(
    readMerge(
      { gh, state: scratch, ownIssues: async () => new Set() },
      REPO,
      target,
      limits,
      readLinear,
      ["jig:hold", "ops:hold"],
    ),
  ).rejects.toBeInstanceOf(IssueIneligible);
  // Same merged PR with jig:hold succeeds when the Linear issue has no hold label.
  const ok = await readMerge(
    { gh, state: scratch, ownIssues: async () => new Set() },
    REPO,
    target,
    limits,
    async () => ({ ...(await readLinear()), labels: [] }),
    ["jig:hold", "ops:hold"],
  );
  expect(ok.tracker?.itemId).toBe("lin-42");
});

test.each([
  ["pulls/41", {}],
  ["issues/12", {}],
  ["issues/12", []],
  ["issues/12/comments?per_page=50&page=1", { message: "?" }],
] as const)(
  "a damaged answer for %s is unread for a launch and for a finished result",
  async (path, damaged) => {
    const readDamaged = () => read(1, AT, { answers: { [path]: damaged } });
    await expect(untilReadable(readDamaged)).rejects.toBeInstanceOf(
      RequestLimited,
    );
    const offer = (targetKind: string) =>
      ({ target: { targetKind } }) as unknown as Offer;
    await expect(
      readFor(offer("followup"), readDamaged)(),
    ).rejects.toBeInstanceOf(RequestLimited);
    await expect(
      readFor(offer("pickup"), readDamaged)(),
    ).rejects.not.toBeInstanceOf(RequestLimited);
  },
);

test("not-found with retryMs from the Hub waits as unread, while plain not-found stays compatible with older Hubs", async () => {
  const gh = join(scratch, "gh-hub-refusal");
  const target: FollowupTarget = {
    targetKind: "followup",
    prNumber: 41,
    mergeSha: MERGE,
    owedArms: ["tracker"],
    issueWorkId: "issue:org-1:team-1:lin-42",
  };
  writeFileSync(
    gh,
    `#!/bin/sh
echo '{"merged":true,"merge_commit_sha":"${MERGE}","merged_at":"${AT}","title":"Fix","body":"","head":{"ref":"jig/issue-lin-42-1","sha":"${"b".repeat(40)}"},"base":{"sha":"${"c".repeat(40)}"}}'
`,
    { mode: 0o755 },
  );
  const readLinear = async () => ({
    sourceInstanceId: "org-1",
    itemId: "lin-42",
    state: "Open",
    labels: [],
    title: "Linear issue",
    body: "Details",
  });
  const withHolds = async <T>(
    _repo: string,
    _baseSha: string,
    limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
    run: (
      holdLabels: readonly string[],
      remaining: { readonly signal: AbortSignal; readonly timeoutMs: number },
    ) => Promise<T>,
  ) => run([], limits);
  const evidenceWith = (world: () => Promise<never>) =>
    readFollowupEvidence(
      { gh, state: scratch, ownIssues: async () => new Set() },
      { world },
      "pull:github:1:41",
      1,
      REPO,
      target,
      readLinear,
      withHolds,
      Date.now,
    );
  const limited = evidenceWith(() =>
    Promise.reject(
      new HubRefusal(
        "not-found",
        "The Hub could not read the merge and its issue: quota-wait",
        45_000,
      ),
    ),
  );
  for (const isRunning of [false, true]) {
    const error = await limited(
      AbortSignal.timeout(5_000),
      5_000,
      isRunning,
    ).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(RequestLimited);
    expect((error as RequestLimited).waitMs).toBe(45_000);
  }
  const older = evidenceWith(() =>
    Promise.reject(new HubRefusal("not-found", "missing")),
  );
  const evidence = await older(AbortSignal.timeout(5_000), 5_000, false);
  expect(evidence.threads).toBeUndefined();
});

test("lastLook remembers an unread refresh and a follow-up refresh timeout, but not a stale or hard refusal", async () => {
  const offer = (targetKind: string) =>
    ({ target: { targetKind } }) as unknown as Offer;
  const timedOut = {
    kind: "refused" as const,
    code: "dependency-unavailable",
    reason: "the dispatcher did not confirm the evidence in time",
  };
  const fromLimit = lastLook(offer("followup"), async () => {
    throw new RequestLimited("quota-wait", 90_000);
  });
  await expect(fromLimit.refresh()).rejects.toBeInstanceOf(RequestLimited);
  expect(() => fromLimit.throwIfUnread(timedOut)).toThrow(RequestLimited);
  expect(() =>
    fromLimit.throwIfUnread({
      kind: "refused",
      code: "stale-revision",
      reason: "held",
    }),
  ).not.toThrow();

  const slowFollowup = lastLook(offer("followup"), async () => "late");
  expect(await slowFollowup.refresh()).toBe("late");
  expect(() => slowFollowup.throwIfUnread(timedOut)).toThrow(RequestLimited);
  expect(() =>
    slowFollowup.throwIfUnread({
      kind: "refused",
      code: "dependency-unavailable",
      reason: "the dispatcher could not refresh the evidence (404)",
    }),
  ).not.toThrow();

  const slowPickup = lastLook(offer("pickup"), async () => "late");
  expect(await slowPickup.refresh()).toBe("late");
  expect(() => slowPickup.throwIfUnread(timedOut)).not.toThrow();
});

test.each(["rate-limited", "hub-busy"] as const)(
  "the waiting time of a %s Hub refusal reaches the worker in the last look",
  async (code) => {
    const gh = join(scratch, `gh-hub-${code}`);
    const target: FollowupTarget = {
      targetKind: "followup",
      prNumber: 41,
      mergeSha: MERGE,
      owedArms: ["tracker"],
      issueWorkId: "issue:org-1:team-1:lin-42",
    };
    writeFileSync(
      gh,
      `#!/bin/sh
echo '{"merged":true,"merge_commit_sha":"${MERGE}","merged_at":"${AT}","title":"Fix","body":"","head":{"ref":"jig/issue-lin-42-1","sha":"${"b".repeat(40)}"},"base":{"sha":"${"c".repeat(40)}"}}'
`,
      { mode: 0o755 },
    );
    const readLinear = async () => ({
      sourceInstanceId: "org-1",
      itemId: "lin-42",
      state: "Open",
      labels: [],
      title: "Linear issue",
      body: "Details",
    });
    const withHolds = async <T>(
      _repo: string,
      _baseSha: string,
      limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
      run: (
        holdLabels: readonly string[],
        remaining: { readonly signal: AbortSignal; readonly timeoutMs: number },
      ) => Promise<T>,
    ) => run([], limits);
    const evidence = readFollowupEvidence(
      { gh, state: scratch, ownIssues: async () => new Set() },
      {
        world: () =>
          Promise.reject(new HubRefusal(code, `Hub ${code}`, 90_000)),
      },
      "pull:github:1:41",
      1,
      REPO,
      target,
      readLinear,
      withHolds,
      Date.now,
    );
    const direct = await evidence(
      AbortSignal.timeout(5_000),
      5_000,
      true,
    ).catch((thrown: unknown) => thrown);
    expect(direct).toBeInstanceOf(RequestLimited);
    expect((direct as RequestLimited).waitMs).toBe(90_000);

    const received = join(scratch, `refresh-reply-${code}.json`);
    const worker = join(scratch, `worker-${code}`);
    const digest = `sha256:${"a".repeat(64)}`;
    writeFileSync(
      worker,
      [
        `#!${process.execPath}`,
        'import { writeFileSync } from "node:fs";',
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin });",
        'const say = (frame) => { process.stdout.write(JSON.stringify(frame)); process.stdout.write("\\n"); };',
        "let order;",
        "for await (const line of rl) {",
        "  const frame = JSON.parse(line);",
        '  if (frame.kind === "harness.handshake") {',
        "    say({",
        '      kind: "harness.handshake",',
        "      v: 1,",
        '      id: "r1",',
        "      replyTo: frame.id,",
        "      payload: {",
        `        harnessDigest: ${JSON.stringify(digest)},`,
        "        protocolVersion: 1,",
        '        supportedWorkflows: ["followup.execute"],',
        "        ready: true,",
        "      },",
        "    });",
        '  } else if (frame.kind === "followup.execute") {',
        "    order = frame;",
        "    say({",
        '      kind: "worker.evidence.refresh",',
        "      v: 1,",
        '      id: "q1",',
        "      payload: {",
        "        workId: frame.payload.workId,",
        "        attempt: frame.payload.attempt,",
        "        knownEvidenceRevision: 1,",
        "      },",
        "    });",
        '  } else if (frame.replyTo === "q1" && order) {',
        `    writeFileSync(${JSON.stringify(received)}, JSON.stringify(frame));`,
        "    say({",
        '      kind: "worker.refused",',
        "      v: 1,",
        '      id: "e1",',
        "      replyTo: order.id,",
        "      payload: {",
        "        workId: order.payload.workId,",
        "        attempt: order.payload.attempt,",
        '        code: "dependency-unavailable",',
        "        reason: frame.payload.reason,",
        "      },",
        "    });",
        "    break;",
        "  }",
        "}",
      ].join("\n"),
      { mode: 0o755 },
    );
    const session = await startHarness(
      { program: worker, manifestDigest: digest, packageDigest: digest },
      scratch,
    );
    try {
      expect(await session.handshake("followup.execute")).toBeUndefined();
      const offer = { target } as unknown as Offer;
      const look = lastLook(offer, async () => {
        await evidence(AbortSignal.timeout(5_000), 5_000, true);
        throw new Error("unreachable");
      });
      const answer = await session.run(
        {
          kind: "followup.execute",
          payload: { workId: "pull:github:1:41", attempt: 1 },
        } as unknown as Order,
        look.refresh,
      );
      expect(answer).toMatchObject({
        kind: "refused",
        code: "dependency-unavailable",
      });
      const reply = JSON.parse(readFileSync(received, "utf8")) as {
        kind: string;
        payload: { code: string; retryMs?: number };
      };
      expect(reply).toMatchObject({
        kind: "error",
        payload: { code: "dependency-unavailable", retryMs: 90_000 },
      });
      let thrown: unknown;
      try {
        look.throwIfUnread(answer);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RequestLimited);
      expect((thrown as RequestLimited).waitMs).toBe(90_000);
    } finally {
      await session.end();
    }
  },
);
