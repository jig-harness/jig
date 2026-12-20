import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { browser as binding } from "../../packages/protocol/src/bindings/browser.ts";
import { cli } from "../../packages/protocol/src/bindings/cli.ts";
import { mcp } from "../../packages/protocol/src/bindings/mcp.ts";
import { mergeGithub } from "../../packages/dispatcher/src/publisher/merge-github.ts";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
import { sendMergeTick } from "../../packages/dispatcher/src/publisher/merge-send.ts";
import type {
  PublisherMergeRequest,
  PublisherMergeReply,
  MergeStatusReply,
  MergeWishRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import { copyDatabase } from "../../packages/hub/src/storage/copy.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { protectedPathsDigest } from "../../packages/hub/src/work/merge-controls.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHost,
  ORIGIN,
  signedBy,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  asAlice,
  ask,
  bearer,
  browser,
  frame,
  refused,
  signIn,
  terms,
} from "./hub-viewer-requests.ts";
import {
  cliToken,
  ISSUE,
  keepPull,
  keepIssue,
  openWork,
  PULL,
  storeWork,
} from "./hub-work-fixture.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const EVIDENCE = `sha256:${"f".repeat(64)}`;
const PROTECTED = ".github/workflows/build.yml";
const DESKTOP = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)",
  "Sec-CH-UA-Mobile": "?0",
};
const PHONE = {
  "User-Agent": "Mozilla/5.0 (Linux; Android) Mobile",
  "Sec-CH-UA-Mobile": "?1",
};
const mergeTerms = {
  ...terms,
  forgeLogin: "alice-github",
  capabilities: ["work.read", "work.merge"],
} as const;

async function keep(
  hub: TestHub,
  at: number,
  options: {
    paths?: readonly string[];
    whenReady?: boolean;
    failed?: boolean;
    conflict?: boolean;
    headBranch?: string;
    reviewer?: "human" | "bot";
    prNumber?: number;
    head?: string;
    base?: string;
    ref?: string;
    hold?: boolean;
    draft?: boolean;
    closed?: boolean;
    behind?: boolean;
    wire?: Parameters<typeof readReadiness>;
  } = {},
) {
  const {
    paths,
    whenReady = true,
    failed,
    conflict,
    headBranch,
    reviewer,
    prNumber = 7,
    head = HEAD,
    base = BASE,
    ref = "main",
    hold,
    draft,
    closed,
    behind,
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
        checkRequired: false,
        whenReady,
        protectedGlobs: ["sensitive/**"],
      },
    },
    fingerprint: EVIDENCE,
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
      : [],
    mergeable: conflict ? "CONFLICTING" : "MERGEABLE",
    mergeState: behind ? "BEHIND" : "CLEAN",
    threadsComplete: true,
    reviewedHead: true,
    ...(wire ? readReadiness(...wire) : {}),
    ...(paths ? { changedFiles: { headSha: head, baseSha: base, paths } } : {}),
  };
  await keepPull(
    hub,
    at,
    { coverage: "complete", events: [] },
    {
      closes: [ISSUE],
      readiness,
      facts: {
        prNumber,
        headSha: head,
        baseSha: base,
        state: closed ? "closed" : "open",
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

function browserPost(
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

async function show(
  hub: TestHub,
  headers: Record<string, string>,
  workIds = [PULL],
) {
  const reply = await browserPost(hub, headers, "show", { workIds });
  expect(reply.status).toBe(200);
  return reply.payload as unknown as MergeStatusReply["payload"];
}

async function firstControl(hub: TestHub, headers: Record<string, string>) {
  const [control] = (await show(hub, headers)).items;
  assert(control, "The requested pull has no merge control");
  return control;
}

function wish(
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

test("only the browser binding carries merge wishes", () => {
  for (const kind of ["merge.wish", "merge.withdraw", "merge.show"]) {
    expect(binding.routes[kind]).toBeDefined();
    expect(cli.routes[kind]).toBeUndefined();
    expect(mcp.routes[kind]).toBeUndefined();
  }
});

test("wish admission uses the same protected controls as the person's browser", async () => {
  using scratch = enrollmentScratch();
  let proved = false;
  await using hub = await openWork(scratch, {
    merge: {
      readiness: () => ({ identityReady: true }),
      isolatedHost: () => proved,
    },
  });
  await openHost(scratch, hub).join();
  await keep(hub, scratch.clock.now(), { paths: [PROTECTED, "src/widget.ts"] });
  await hub.admin.allowViewer(mergeTerms);
  const headers = await browser(hub);
  const desktop = { ...headers, ...DESKTOP };
  const full = await firstControl(hub, desktop);
  const request = wish(full.evidenceRevision, {
    protectedPathsDigest: protectedPathsDigest([PROTECTED]),
  });
  expect(await browserPost(hub, desktop, "wish", request)).toEqual(
    refused(403, "effect-forbidden"),
  );
  proved = true;
  expect((await show(hub, desktop)).items[0]).toMatchObject({
    button: "merge",
    whenReady: "unavailable",
    unavailable: "protected-paths",
    protectedPaths: {
      paths: [PROTECTED],
      digest: request.protectedPathsDigest,
    },
  });
  for (const mobile of [{ ...headers, ...PHONE }, headers]) {
    expect((await show(hub, mobile)).items[0]).toMatchObject({
      button: "none",
      unavailable: "needs-computer",
    });
    expect(await browserPost(hub, mobile, "wish", request)).toEqual(
      refused(403, "effect-forbidden"),
    );
  }
  expect(
    await browserPost(hub, desktop, "wish", wish(full.evidenceRevision)),
  ).toEqual(refused(403, "effect-forbidden"));
  expect(
    await browserPost(hub, desktop, "wish", { ...request, mode: "when-ready" }),
  ).toEqual(refused(403, "effect-forbidden"));
  for (const changed of [
    { expectedHeadSha: "c".repeat(40) },
    { expectedBaseRef: "release" },
    { expectedEvidenceRevision: full.evidenceRevision - 1 },
  ])
    expect(
      await browserPost(hub, desktop, "wish", { ...request, ...changed }),
    ).toEqual(refused(409, "stale-revision"));
  expect(
    await browserPost(
      hub,
      { ...desktop, Origin: "https://wrong.example" },
      "wish",
      request,
    ),
  ).toEqual(refused(403, "csrf-failed"));
  expect(
    await browserPost(hub, { ...asAlice, Origin: ORIGIN }, "wish", request),
  ).toEqual(refused(403, "csrf-failed"));
  const token = await cliToken(hub);
  expect(await browserPost(hub, bearer(token), "wish", request)).toEqual(
    refused(403, "outside-scope"),
  );
  expect((await show(hub, desktop)).items[0]?.wish).toBeUndefined();

  const recorded = await browserPost(hub, desktop, "wish", request);
  expect(recorded.status).toBe(200);
  expect(await browserPost(hub, desktop, "wish", request)).toMatchObject({
    status: 200,
    payload: recorded.payload,
  });
  expect(
    await browserPost(hub, desktop, "wish", { ...request, mode: "when-ready" }),
  ).toEqual(refused(409, "key-reused"));
  expect(
    await browserPost(hub, desktop, "wish", {
      ...request,
      idempotencyKey: "wish-2",
    }),
  ).toEqual(refused(409, "exclusivity-held"));
  expect((await show(hub, desktop)).items[0]?.wish).toMatchObject({
    stage: "waiting",
    mode: "merge",
    askedBy: "alice-github",
  });
});

test("durable wish survives restart and can be withdrawn after the comparison moves", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: { readiness: () => ({ identityReady: true }) },
  });
  await hub.admin.allowViewer(mergeTerms);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    draft: true,
  });
  const headers = await browser(hub);
  const row = await firstControl(hub, headers);
  expect(row).toMatchObject({
    button: "none",
    whenReady: "off",
    waitsFor: ["draft"],
  });
  const recorded = await browserPost(
    hub,
    headers,
    "wish",
    wish(row.evidenceRevision, { mode: "when-ready" }),
  );
  expect(recorded.status).toBe(200);
  const active = (await show(hub, headers)).items[0]?.wish;
  expect(active).toMatchObject({ stage: "waiting" });

  await hub.restart();
  expect((await show(hub, await browser(hub))).items[0]?.wish).toEqual(active);
  const backup = join(scratch.directory, "before-withdraw.sqlite");
  copyDatabase(hub.config.databasePath, backup);
  scratch.advance(1_000);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    base: "d".repeat(40),
  });
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob",
    capabilities: ["work.operate"],
  });
  const operator = await browser(hub, { ...asAlice, "x-jig-viewer": "bob" });
  expect(
    await browserPost(hub, operator, "wish", wish(row.evidenceRevision)),
  ).toEqual(refused(403, "outside-scope"));
  const withdrawn = await browserPost(hub, operator, "withdraw", {
    workId: PULL,
    requestId: active?.requestId,
    idempotencyKey: "withdraw-1",
  });
  expect(withdrawn.status).toBe(200);
  expect((await show(hub, await browser(hub))).items[0]?.wish).toMatchObject({
    stage: "ended",
    endReason: "withdrawn",
  });
  await hub.restart(0, "restore", () => {
    for (const suffix of ["-wal", "-shm"])
      rmSync(hub.config.databasePath + suffix, { force: true });
    renameSync(backup, hub.config.databasePath);
  });
  expect((await show(hub, await browser(hub))).items[0]?.wish).toMatchObject({
    stage: "ended",
    endReason: "hub-restored",
  });
  expect((await firstControl(hub, await browser(hub))).waitsFor).toContain(
    "evidence",
  );
  scratch.advance(1_000);
  await keep(hub, scratch.clock.now(), { paths: [PROTECTED] });
  const refreshed = await firstControl(hub, {
    ...(await browser(hub)),
    ...DESKTOP,
  });
  expect(refreshed).toMatchObject({
    button: "merge",
    protectedPaths: { paths: [PROTECTED] },
  });
});

test("bounded controls show missing evidence and count protected paths", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: { readiness: () => ({ identityReady: true }) },
  });
  await hub.admin.allowViewer(mergeTerms);
  const headers = { ...(await browser(hub)), ...DESKTOP };
  await keep(hub, scratch.clock.now());
  const missing = await firstControl(hub, headers);
  expect(missing).toMatchObject({ button: "none", waitsFor: ["evidence"] });
  expect(
    await browserPost(
      hub,
      headers,
      "wish",
      wish(missing.evidenceRevision, { mode: "when-ready" }),
    ),
  ).toEqual(refused(403, "effect-forbidden"));
  scratch.advance(1_000);
  await keep(hub, scratch.clock.now(), {
    paths: Array.from({ length: 51 }, (_, n) => `sensitive/${n}`),
  });
  expect((await show(hub, headers)).items[0]).toMatchObject({
    button: "none",
    unavailable: "too-many-protected-paths",
    protectedPaths: { total: 51 },
  });
  for (let prNumber = 8; prNumber <= 57; prNumber++)
    await keep(hub, scratch.clock.now(), { paths: [PROTECTED], prNumber });
  const many = await show(hub, headers, [ISSUE]);
  expect(many.items).toHaveLength(50);
  expect(many.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(many))).toBeLessThan(1024 * 1024);
  expect(
    (await show(hub, headers, [ISSUE, PULL])).items[1]?.protectedPaths,
  ).toMatchObject({ total: 1 });
});

test("a delivery withholds the file evidence until the same comparison is read again", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: { readiness: () => ({ identityReady: true }) },
  });
  await hub.admin.allowViewer(mergeTerms);
  const headers = { ...(await browser(hub)), ...DESKTOP };
  await keep(hub, scratch.clock.now(), { paths: [PROTECTED] });
  const ready = await firstControl(hub, headers);
  expect(ready.button).toBe("merge");
  scratch.advance(1_000);
  expect(
    await hub.hub.recordWebhookDelivery({
      partition: repoPartition("github.com", "1001"),
      target: JSON.stringify(["commit", HEAD]),
      authenticatedIdentity: "merge-check-update",
      bodyDigest: `sha256:${"f".repeat(64)}`,
      receivedAtMs: scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
  const invalidated = await firstControl(hub, headers);
  expect(invalidated).toMatchObject({ button: "none", waitsFor: ["evidence"] });
  expect(invalidated.protectedPaths).toBeUndefined();
});

test("the single-item fixture carries the digest of the paths it displays", async () => {
  const fixture = await Bun.file(
    "design/hub-protocol/fixtures/accepted/merge-status-single.json",
  ).json();
  const { digest, paths } = fixture.payload.items[0].protectedPaths;
  expect(protectedPathsDigest(paths)).toEqual(digest);
});

test("Jig's default branch list covers each exclusion named in the merge ADR", async () => {
  const config = await Bun.file(".config/jig.yaml").text();
  const { pull_requests } = Bun.YAML.parse(config) as {
    pull_requests: { merge: { protected_paths: string[] } };
  };
  const adr = await Bun.file(
    "docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md",
  ).text();
  const exclusions =
    adr
      .split("Exclude these paths when enabling delegation for Jig.")[1]
      ?.split("\n\n")[1] ?? "";
  const documented = [...exclusions.matchAll(/`([^`]+)`/g)].map(
    ([, path]) => path,
  );
  expect(documented.length).toBeGreaterThan(0);
  expect(pull_requests.merge.protected_paths).toEqual(
    expect.arrayContaining(documented),
  );
});

test("auth requires a browser session and a failed check or hold removes the button", async () => {
  using scratch = enrollmentScratch();
  let failed = false;
  await using hub = await openWork(scratch, {
    merge: {
      readiness: () => ({
        identityReady: true,
        ...(failed
          ? {
              check: {
                headSha: HEAD,
                baseSha: BASE,
                verdict: "block",
                summary: "Check found a problem.",
                findingCount: 1,
                findings: [
                  {
                    severity: "must-fix",
                    title: "Fix the problem",
                    detail: "Check found a problem to fix.",
                  },
                ],
                checkedAtMs: scratch.clock.now(),
                current: true,
              },
            }
          : {}),
      }),
    },
  });
  await hub.admin.allowViewer(mergeTerms);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    hold: true,
  });
  const headers = await browser(hub);
  const held = await firstControl(hub, headers);
  expect(held).toMatchObject({ button: "none", unavailable: "held" });
  expect(
    await browserPost(hub, headers, "wish", wish(held.evidenceRevision)),
  ).toEqual(refused(409, "work-stopped"));
  scratch.advance(1_000);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  failed = true;
  const blocked = await firstControl(hub, headers);
  expect(blocked).toMatchObject({
    button: "none",
    unavailable: "failed-check",
    check: { findingCount: 1, findings: [{ title: "Fix the problem" }] },
  });
  expect(
    (await show(hub, headers, [PULL, ISSUE])).items[0]?.check?.findings,
  ).toBeUndefined();
  expect(
    await browserPost(hub, headers, "wish", wish(blocked.evidenceRevision)),
  ).toEqual(refused(403, "effect-forbidden"));
  const body = frame("merge.wish", wish(blocked.evidenceRevision));
  expect(
    await ask(
      hub,
      "auth",
      "/feed/merge/wish",
      bearer(await cliToken(hub)),
      body,
    ),
  ).toEqual(refused(403, "outside-scope"));
  expect(await ask(hub, "auth", "/feed/merge/wish", headers, body)).toEqual(
    refused(401, "unauthorized"),
  );
  failed = false;
  const session = await signIn(hub);
  expect(
    await ask(hub, "auth", "/feed/merge/wish", session.write, body),
  ).toMatchObject({ status: 200 });
});

const publisherPoll: Extract<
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

async function configuredPublisher(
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
  const headers = { ...(await browser(hub)), ...DESKTOP };
  expect(await firstControl(hub, headers)).toMatchObject({ button: "none" });
  expect(await signed(publisherPoll)).toMatchObject({
    status: 200,
    payload: { step: "idle" },
  });
  expect(await firstControl(hub, headers)).toMatchObject({ button: "merge" });
  return { headers, signed };
}

async function newWish(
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

test("withdrawal and signed consumption serialize, and admission cannot replay", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  for (let turn = 0; turn < 12; turn++) {
    const requestId = await newWish(hub, headers, `race-${turn}`);
    const value = await signed({
      step: "reserve",
      requestId,
      evidence: EVIDENCE,
    });
    expect(value).toMatchObject({ status: 200, payload: { step: "reserved" } });
    const { reservation } = value.payload as { reservation: string };
    const consume = () =>
      signed({ step: "consume", requestId, evidence: EVIDENCE, reservation });
    const withdraw = () =>
      browserPost(hub, headers, "withdraw", {
        workId: PULL,
        requestId,
        idempotencyKey: `withdraw-${turn}`,
      });
    const order = turn % 2 === 0;
    const [first, second] = await Promise.all(
      order ? [consume(), withdraw()] : [withdraw(), consume()],
    );
    const [sent, pulled] = order ? [first, second] : [second, first];
    expect(
      [sent.status, pulled.status].filter((status) => status === 200),
    ).toHaveLength(1);
    expect((await consume()).status).not.toBe(200);
    if (sent.status === 200) {
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "verify", reservation },
      });
      expect(
        await signed({
          step: "settle",
          requestId,
          reservation,
          outcome: { kind: "refused" },
        }),
      ).toMatchObject({ status: 200 });
    }
  }
});

for (const lose of ["consume", "send"] as const) {
  test(`an unanswered ${lose} only enters read-back`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const { headers, signed } = await configuredPublisher(scratch, hub);
    const signal = new AbortController().signal;
    const requestId = await newWish(hub, headers, `lost-${lose}`);
    let loseAnswer = true;
    const ask = async (payload: PublisherMergeRequest["payload"]) => {
      const result = await signed(payload);
      if (lose === "consume" && loseAnswer && payload.step === "consume")
        throw new Error("signed reply lost");
      expect(result.status).toBe(200);
      return result.payload as PublisherMergeReply["payload"];
    };
    let sends = 0;
    const forge = {
      inspect: async () => ({ kind: "ready", evidence: EVIDENCE }) as const,
      send: async (target: {
        headSha: string;
        requestId: string;
        forgeLogin: string;
      }) => {
        expect(target).toMatchObject({
          headSha: HEAD,
          requestId,
          forgeLogin: "alice-github",
        });
        sends++;
        return undefined;
      },
      observe: async () =>
        loseAnswer
          ? undefined
          : lose === "consume"
            ? ({ kind: "contradicted" } as const)
            : ({ kind: "merged", mergeCommitSha: "c".repeat(40) } as const),
    };
    const tick = () => sendMergeTick(forge, ask, publisherPoll, signal);
    if (lose === "consume")
      await expect(tick()).rejects.toThrow("signed reply lost");
    else await tick();
    expect((await firstControl(hub, headers)).wish?.stage).toBe("verifying");
    await hub.restart();
    await tick();
    expect(sends).toBe(lose === "send" ? 1 : 0);
    loseAnswer = false;
    await tick();
    expect((await firstControl(hub, headers)).wish?.stage).toBe(
      lose === "send" ? "merged" : "needs-person",
    );
    if (lose === "consume") {
      expect(
        await hub.admin.acknowledgeMergeContradiction(
          requestId,
          "operator",
          "checked the GitHub merge",
        ),
      ).toEqual({ requestId, acknowledged: true });
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "idle" },
      });
    }
  });
}

test("consumption rechecks authority and fresh comparison evidence", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const requestId = await newWish(hub, headers, "changed");
  const ready = await signed({
    step: "reserve",
    requestId,
    evidence: EVIDENCE,
  });
  expect(ready.status).toBe(200);
  const { reservation } = ready.payload as { reservation: string };
  expect(
    await signed({
      step: "consume",
      requestId,
      reservation,
      evidence: `sha256:${"c".repeat(64)}`,
    }),
  ).toMatchObject({ status: 409, payload: { code: "stale-revision" } });
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    hold: true,
  });
  const consume = () =>
    signed({ step: "consume", requestId, reservation, evidence: EVIDENCE });
  expect(await consume()).toMatchObject({
    status: 409,
    payload: { code: "stale-revision" },
  });
  await openHost(scratch, hub, "second-host").join();
  expect(await consume()).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
});

test("a definitive forge refusal ends a standing wish after one send", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
  });
  const requestId = await newWish(hub, headers, "run-refused", "when-ready");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  {
    const ready = await signed({
      step: "reserve",
      requestId,
      evidence: EVIDENCE,
    });
    expect(ready.status).toBe(200);
    const { reservation } = ready.payload as { reservation: string };
    expect(
      await signed({
        step: "consume",
        requestId,
        reservation,
        evidence: EVIDENCE,
      }),
    ).toMatchObject({ status: 200, payload: { step: "admitted" } });
    expect(
      await signed({
        step: "settle",
        requestId,
        reservation,
        outcome: { kind: "refused" },
      }),
    ).toMatchObject({ status: 200 });
    expect((await firstControl(hub, headers)).wish?.stage).toBe("ended");
  }
  expect((await firstControl(hub, headers)).wish?.endReason).toBe(
    "forge-refused",
  );
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
});

test("the publisher does not consume after the requester loses their grant", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const requestId = await newWish(hub, headers, "revoked-grant");
  const ready = await signed({
    step: "reserve",
    requestId,
    evidence: EVIDENCE,
  });
  expect(ready.status).toBe(200);
  const { reservation } = ready.payload as { reservation: string };
  const consume = () =>
    signed({ step: "consume", requestId, reservation, evidence: EVIDENCE });
  const bob = "front:bob@example.com";
  await hub.admin.allowViewer({
    ...mergeTerms,
    viewer: bob,
    forgeLogin: "bob-github",
  });
  expect(await consume()).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
  await hub.admin.revokeViewer({ actor: "operator", viewer: bob });
  await hub.admin.revokeViewer({ actor: "operator", viewer: terms.viewer });
  expect(await consume()).toMatchObject({
    status: 200,
    payload: { step: "settled" },
  });
  expect(await consume()).toMatchObject({
    payload: { code: "effect-forbidden" },
  });
});

const MOVES = [
  ["another head", { head: "c".repeat(40) }, "head-moved"],
  ["another base branch", { ref: "release" }, "base-changed"],
  ["a hold label", { hold: true }, "hold"],
] as const;

for (const [name, move, endReason] of MOVES)
  test(`${name} ends a wish for good, also once it is undone`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch, {
      merge: { readiness: () => ({ identityReady: true }) },
    });
    await hub.admin.allowViewer(mergeTerms);
    const paths = ["src/widget.ts"];
    await keep(hub, scratch.clock.now(), { paths });
    const row = await firstControl(hub, await browser(hub));
    expect(
      await browserPost(
        hub,
        await browser(hub),
        "wish",
        wish(row.evidenceRevision),
      ),
    ).toMatchObject({ status: 200 });
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), { paths });
    expect((await firstControl(hub, await browser(hub))).wish?.stage).toBe(
      "waiting",
    );
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), { paths, ...move });
    const ended = { stage: "ended", endReason };
    expect((await firstControl(hub, await browser(hub))).wish).toMatchObject(
      ended,
    );
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), { paths });
    await hub.restart();
    const undone = await firstControl(hub, await browser(hub));
    expect(undone.wish).toMatchObject(ended);
    expect(
      await browserPost(
        hub,
        await browser(hub),
        "wish",
        wish(undone.evidenceRevision, { idempotencyKey: "wish-2" }),
      ),
    ).toMatchObject({ status: 200 });
  });

test("a hold the Hub records ends the wish, and lifting it does not revive it", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: { readiness: () => ({ identityReady: true }) },
  });
  storeWork(hub, (db) =>
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
      [ISSUE],
    ),
  );
  await hub.admin.allowViewer({
    ...mergeTerms,
    capabilities: ["work.read", "work.merge", "work.operate"],
  });
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  const headers = await browser(hub);
  const row = await firstControl(hub, headers);
  expect(
    await browserPost(
      hub,
      headers,
      "wish",
      wish(row.evidenceRevision, { workId: ISSUE }),
    ),
  ).toMatchObject({ status: 200 });
  expect(
    await hub.hub.recordWorkControl({
      requestId: "hold-1",
      revision: 1,
      target: ISSUE,
      action: "hold",
      actor: "administrator",
    }),
  ).toMatchObject({ ok: true });
  const ended = { stage: "ended", endReason: "hold" };
  expect((await show(hub, headers, [ISSUE])).items[0]?.wish).toMatchObject(
    ended,
  );
  expect(
    await ask(
      hub,
      "feed",
      "/feed/requests/release",
      headers,
      frame("work.release", {
        workId: ISSUE,
        idempotencyKey: "release-1",
        expectedEvidenceRevision: 41,
      }),
    ),
  ).toMatchObject({ status: 200 });
  const [lifted] = (await show(hub, headers, [ISSUE])).items;
  expect(lifted).toMatchObject({ button: "merge", wish: ended });
});

test("of two wishes at once one is recorded, and a withdrawal ends it once", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch, {
    merge: { readiness: () => ({ identityReady: true }) },
  });
  await hub.admin.allowViewer(mergeTerms);
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  const headers = await browser(hub);
  const row = await firstControl(hub, headers);
  const press = (idempotencyKey: string) =>
    browserPost(
      hub,
      headers,
      "wish",
      wish(row.evidenceRevision, { idempotencyKey }),
    );
  const both = await Promise.all([press("one"), press("two")]);
  expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
  const requestId = (await firstControl(hub, headers)).wish?.requestId;
  const [, next] = await Promise.all([
    browserPost(hub, headers, "withdraw", {
      workId: PULL,
      requestId,
      idempotencyKey: "withdraw",
    }),
    press("three"),
  ]);
  const last = (await firstControl(hub, headers)).wish;
  expect(last).toMatchObject(
    next.status === 200
      ? { stage: "waiting" }
      : { requestId, stage: "ended", endReason: "withdrawn" },
  );
  scratch.advance(3_600_000);
  expect((await show(hub, await browser(hub))).items[0]?.wish).toMatchObject({
    stage: "ended",
    endReason: next.status === 200 ? "time-limit" : "withdrawn",
  });
});

test("the governed parser and real publisher bind the same forge snapshot", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const connection = {
    nodes: [],
    pageInfo: { hasNextPage: false, endCursor: null },
  };
  const clean = {
    number: 7,
    state: "OPEN",
    headRefOid: HEAD,
    baseRefName: "main",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    labels: connection,
    reviewThreads: { ...connection, totalCount: 0 },
    baseRef: { target: { oid: BASE } },
    headRef: { target: { oid: HEAD, statusCheckRollup: null } },
  };
  const policy = {
    oid: BASE,
    __typename: "Blob",
    isTruncated: false,
    text: "pull_requests:\n  merge:\n    check: none\n",
  };
  const { headers, signed } = await configuredPublisher(scratch, hub, [
    clean,
    policy,
  ]);
  const requestId = await newWish(hub, headers, "forge-comparison");
  let labels = clean.labels as {
    readonly pageInfo: object;
    readonly nodes: readonly object[];
  };
  let put = 0;
  const forge = mergeGithub({
    api: "https://forge.example.test",
    token: () => "fake",
    identity: "publisher",
    fetch: (async (url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        put++;
        return Response.json({}, { status: 405 });
      }
      if (url.endsWith("/permission"))
        return Response.json({ permission: "write" });
      return Response.json({
        data: {
          repository: {
            databaseId: 1001,
            nameWithOwner: "sample/widgets",
            policy,
            pullRequest: { ...clean, labels },
          },
        },
      });
    }) as typeof fetch,
  });
  const ask = async (payload: PublisherMergeRequest["payload"]) =>
    (await signed(payload)).payload as PublisherMergeReply["payload"];
  const tick = () =>
    sendMergeTick(forge, ask, publisherPoll, new AbortController().signal);
  labels = { ...connection, nodes: [{ name: "requires-attention" }] };
  await tick();
  expect(put).toBe(0);
  expect((await firstControl(hub, headers)).wish?.stage).toBe("waiting");
  labels = clean.labels;
  await tick();
  expect(put).toBe(1);
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    requestId,
    endReason: "forge-refused",
  });
});

test("a later ready switch gets the next bounded publisher page", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  for (let number = 7; number <= 58; number++) {
    scratch.advance(1_000);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      prNumber: number,
      behind: true,
    });
    const workId = `pull:github.com:1001:${number}`;
    const [control] = (await show(hub, headers, [workId])).items;
    assert(control);
    const added = await browserPost(
      hub,
      headers,
      "wish",
      wish(control.evidenceRevision, {
        workId,
        prNumber: number,
        idempotencyKey: `page-wish-${number}`,
        mode: "when-ready",
      }),
    );
    expect(added.status).toBe(200);
  }
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    prNumber: 57,
  });
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    prNumber: 58,
  });
  const first = await signed(publisherPoll);
  expect(first).toMatchObject({
    payload: { step: "idle", nextRequestId: expect.any(String) },
  });
  const { nextRequestId } = first.payload as { nextRequestId: string };
  const offered = await signed({
    ...publisherPoll,
    afterRequestId: nextRequestId,
  });
  expect(offered).toMatchObject({
    payload: { step: "prepare", target: { prNumber: 57 } },
  });
  const { target } = offered.payload as { target: { requestId: string } };
  expect(
    await signed({ ...publisherPoll, afterRequestId: target.requestId }),
  ).toMatchObject({
    payload: { step: "prepare", target: { prNumber: 58 } },
  });

  // End enough of the earlier comparisons to cross a queue page.
  for (let number = 7; number <= 40; number++) {
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      prNumber: number,
      head: "d".repeat(40),
    });
  }
  const [detail] = (await show(hub, headers, ["pull:github.com:1001:57"]))
    .items;
  expect(detail?.baseQueue).toMatchObject({ more: false });
  expect(detail?.baseQueue?.entries.map(({ prNumber }) => prNumber)).toEqual(
    Array.from({ length: 18 }, (_, index) => 41 + index),
  );
});

test("an uncertain merge blocks only its base and the next press needs the new comparison", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"], behind: true });
  const standing = await newWish(hub, headers, "oldest-switch", "when-ready");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { paths: ["widget.ts"] });
  const add = async (prNumber: number, ref: string, base = BASE) => {
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      prNumber,
      ref,
      base,
      paths: ["widget.ts"],
    });
    const workId = `pull:github.com:1001:${prNumber}`;
    const [control] = (await show(hub, headers, [workId])).items;
    assert(control);
    const added = await browserPost(
      hub,
      headers,
      "wish",
      wish(control.evidenceRevision, {
        workId,
        prNumber,
        expectedBaseRef: ref,
        idempotencyKey: `press-${prNumber}-${base[0]}`,
      }),
    );
    expect(added.status).toBe(200);
    const [current] = (await show(hub, headers, [workId])).items;
    assert(current?.wish);
    return current.wish.requestId;
  };
  const main = await add(8, "main");
  const next = await add(9, "main");
  const release = await add(10, "release");
  const reserve = (requestId: string) =>
    signed({ step: "reserve", requestId, evidence: EVIDENCE });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "prepare", target: { requestId: main } },
  });
  const held = await reserve(main);
  expect(held).toMatchObject({ status: 200, payload: { step: "reserved" } });
  const { reservation } = held.payload as { reservation: string };
  expect((await reserve(next)).status).not.toBe(200);

  expect(
    await signed({
      step: "consume",
      requestId: main,
      evidence: EVIDENCE,
      reservation,
    }),
  ).toMatchObject({ status: 200, payload: { step: "admitted" } });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "verify", target: { requestId: main } },
  });
  expect(
    await signed({ ...publisherPoll, afterRequestId: main }),
  ).toMatchObject({
    payload: { step: "prepare", target: { requestId: release } },
  });
  const differentBase = await reserve(release);
  expect(differentBase).toMatchObject({
    status: 200,
    payload: { step: "reserved" },
  });
  const releaseReservation = (differentBase.payload as { reservation: string })
    .reservation;
  expect(
    await signed({
      step: "consume",
      requestId: release,
      evidence: EVIDENCE,
      reservation: releaseReservation,
    }),
  ).toMatchObject({ status: 200, payload: { step: "admitted" } });
  expect((await reserve(next)).status).not.toBe(200);

  expect(
    (await firstControl(hub, headers)).baseQueue?.entries.map(
      ({ prNumber }) => prNumber,
    ),
  ).toEqual([8, 9, 7]);

  const newBase = "d".repeat(40);
  expect(
    await signed({
      step: "settle",
      requestId: main,
      reservation,
      outcome: { kind: "merged", mergeCommitSha: newBase },
    }),
  ).toMatchObject({ status: 200 });
  // The PR snapshot can still look ready immediately after GitHub settles.
  expect((await reserve(next)).status).not.toBe(200);
  // Even a new press after settlement cannot use the old cached comparison.
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { prNumber: 11, paths: ["widget.ts"] });
  const oldWorkId = "pull:github.com:1001:11";
  const [old] = (await show(hub, headers, [oldWorkId])).items;
  assert(old);
  const stalePress = await browserPost(
    hub,
    headers,
    "wish",
    wish(old.evidenceRevision, {
      workId: oldWorkId,
      prNumber: 11,
      idempotencyKey: "after-settlement-old-base",
    }),
  );
  expect(stalePress.status).toBe(409);
  expect(old.button).toBe("none");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    prNumber: 9,
    base: newBase,
    paths: ["widget.ts"],
  });
  expect((await reserve(next)).status).not.toBe(200);
  const [changed] = (await show(hub, headers, ["pull:github.com:1001:9"]))
    .items;
  expect(changed?.wish).toMatchObject({
    stage: "ended",
    endReason: "base-changed",
  });
  expect(changed?.button).toBe("merge");
  expect((await reserve(standing)).status).not.toBe(200);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), { base: newBase, paths: ["widget.ts"] });
  expect(
    await signed({ ...publisherPoll, afterRequestId: release }),
  ).toMatchObject({
    payload: {
      step: "prepare",
      target: { requestId: standing, baseSha: newBase },
    },
  });
  const reconfirmed = await add(9, "main", newBase);
  expect(await reserve(reconfirmed)).toMatchObject({ status: 200 });
});

test("a repository has to opt in to standing merge wishes", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
    whenReady: false,
  });
  expect(await firstControl(hub, headers)).toMatchObject({
    whenReady: "unavailable",
  });
});

for (const [options, reason] of [
  [{ failed: true }, "check-failed"],
  [{ conflict: true }, "conflict"],
  [{ paths: [PROTECTED] }, "protected-paths"],
  [{ head: "d".repeat(40) }, "pushed-by-other"],
  [{ whenReady: false }, "policy-changed"],
  [{ hold: true }, "hold"],
  [{ reviewer: "human" }, "changes-requested"],
  [{ draft: true }, "made-draft"],
  [{ closed: true }, "pull-closed"],
  [{ ref: "release" }, "base-changed"],
] as const) {
  test(`a standing wish ends at ${reason}, even if the next read is ready`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const { headers, signed } = await configuredPublisher(scratch, hub);
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      behind: true,
    });
    const requestId = await newWish(hub, headers, "standing-end", "when-ready");
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      ...options,
    });
    expect((await firstControl(hub, headers)).wish).toMatchObject({
      stage: "ended",
      endReason: reason,
    });
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
    expect((await firstControl(hub, headers)).wish?.endReason).toBe(reason);
    expect(await signed(publisherPoll)).toMatchObject({
      payload: { step: "settled" },
    });
    expect(
      (await signed({ step: "reserve", requestId, evidence: EVIDENCE })).status,
    ).toBeGreaterThanOrEqual(400);
  });
}

test("a bot review waits, but a linked issue closure ends the wish even after reopening", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
  });
  await newWish(hub, headers, "bot-then-close", "when-ready");
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    reviewer: "bot",
  });
  expect(await firstControl(hub, headers)).toMatchObject({
    whenReady: "on",
    waitsFor: ["changes-requested"],
  });
  await keepIssue(hub, ISSUE, scratch.clock.now(), { state: "closed" });
  expect((await firstControl(hub, headers)).wish?.endReason).toBe(
    "issue-closed",
  );
  scratch.advance(10);
  await keepIssue(hub, ISSUE, scratch.clock.now());
  await keep(hub, scratch.clock.now(), { paths: ["src/widget.ts"] });
  expect((await firstControl(hub, headers)).wish?.endReason).toBe(
    "issue-closed",
  );
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "settled" },
  });
});

test("a standing wish expires exactly seven days after the request", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
  });
  await newWish(hub, headers, "seven-days", "when-ready");
  scratch.advance(7 * 24 * 60 * 60 * 1000 - 1);
  expect((await firstControl(hub, await browser(hub))).wish?.stage).toBe(
    "waiting",
  );
  scratch.advance(1);
  expect((await firstControl(hub, await browser(hub))).wish?.endReason).toBe(
    "time-limit",
  );
});

for (const state of [
  "confirmed-applied",
  "possibly-sent",
  "reserved",
  "abandoned",
  "confirmed-absent",
] as const) {
  test(`a repair with push state ${state} can only merge after proof of application`, async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    const { headers, signed } = await configuredPublisher(scratch, hub);
    const headBranch = "jig/widget";
    const paths = ["src/widget.ts"];
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), { paths, behind: true, headBranch });
    await newWish(hub, headers, "repair", "when-ready");
    scratch.advance(1);
    const head = "d".repeat(40);
    const consumed = state !== "reserved" && state !== "abandoned";
    const now = scratch.clock.now();
    // Seat the Hub's persisted repair outcome using the same schema the publisher settles.
    storeWork(hub, (db) => {
      db.run(
        "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
        [PULL],
      );
      db.run(
        `INSERT INTO attempt VALUES ('work',?,1,'host','boot',1,'lease',?,NULL,NULL,'completed',?)`,
        [PULL, now, now],
      );
      db.run(
        `INSERT INTO effect VALUES ('work','push',?,1,?,'git.push',?,'digest',?,?,'{}',?)`,
        [
          PULL,
          consumed ? "f".repeat(32) : null,
          JSON.stringify({
            repo: "sample/widgets",
            branch: headBranch,
            expectedHeadSha: HEAD,
            expectedNewHeadSha: head,
          }),
          now,
          state,
          consumed ? now : null,
        ],
      );
    });
    scratch.advance(1);
    await keep(hub, scratch.clock.now(), { paths, head, headBranch });
    if (state === "confirmed-applied") {
      expect((await firstControl(hub, headers)).wish?.headSha).toBe(head);
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "prepare", target: { headSha: head } },
      });
    } else if (state === "possibly-sent") {
      expect(await firstControl(hub, headers)).toMatchObject({
        whenReady: "on",
        waitsFor: ["jig-working"],
      });
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "idle" },
      });
      storeWork(hub, (db) =>
        db.run(
          "UPDATE effect SET status='confirmed-applied' WHERE reservation='push'",
        ),
      );
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "prepare", target: { headSha: head } },
      });
    } else {
      expect((await firstControl(hub, headers)).wish?.endReason).toBe(
        "pushed-by-other",
      );
      expect(await signed(publisherPoll)).toMatchObject({
        payload: { step: "settled" },
      });
    }
  });
}

test("a switch waits for an existing human gate and ends at a new one", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  const nowMs = scratch.clock.now();
  const leaseId = "b".repeat(32);
  const approvalId = "a".repeat(24);
  storeWork(hub, (db) => {
    db.run(
      "INSERT INTO work_order VALUES ('work',?,'refs/heads/main',41,1,NULL,2,'{}')",
      [PULL],
    );
    db.run(
      `INSERT INTO attempt VALUES ('work',?,1,'host','boot',1,?,?,NULL,?,NULL,?)`,
      [PULL, leaseId, nowMs + 60_000, JSON.stringify({ approvalId }), nowMs],
    );
  });
  const requestId = await newWish(
    hub,
    headers,
    "existing-human-gate",
    "when-ready",
  );
  expect(await firstControl(hub, headers)).toMatchObject({
    whenReady: "on",
    waitsFor: ["human-gate", "jig-working"],
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });

  scratch.advance(1);
  expect(
    await hub.hub.recordWorkResult({
      hostId: "host",
      id: "proposal-2",
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      result: {
        workId: PULL,
        attempt: 1,
        leaseId,
        idempotencyKey: "proposal-2",
        resultKind: "proposal",
        outcome: "proposed",
        approvalId: "c".repeat(24),
        evidenceRevision: 41,
        completedAtMs: scratch.clock.now(),
      },
    }),
  ).toMatchObject({ ok: true });
  expect((await firstControl(hub, headers)).wish).toMatchObject({
    requestId,
    stage: "ended",
    endReason: "human-gate",
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
});

test("a Hub stop ends a standing wish as part of the stop decision", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const { headers, signed } = await configuredPublisher(scratch, hub);
  scratch.advance(1);
  await keep(hub, scratch.clock.now(), {
    paths: ["src/widget.ts"],
    behind: true,
  });
  await newWish(hub, headers, "stop-switch", "when-ready");
  expect(
    await hub.hub.recordWorkControl({
      requestId: "stop-1",
      revision: 1,
      target: PULL,
      action: "stop",
      actor: "administrator",
    }),
  ).toMatchObject({ ok: true });
  expect((await firstControl(hub, headers)).wish?.endReason).toBe("stop");
  expect(await firstControl(hub, headers)).toMatchObject({
    whenReady: "unavailable",
  });
  expect(await signed(publisherPoll)).toMatchObject({
    payload: { step: "idle" },
  });
});
