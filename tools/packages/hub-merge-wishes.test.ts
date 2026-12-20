import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { browser as binding } from "../../packages/protocol/src/bindings/browser.ts";
import { cli } from "../../packages/protocol/src/bindings/cli.ts";
import { mcp } from "../../packages/protocol/src/bindings/mcp.ts";
import type {
  MergeStatusReply,
  MergeWishRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import type { PullReadinessFacts } from "../../packages/hub/src/core/pull-readiness.ts";
import { matchesGlob } from "../../packages/hub/src/core/eligibility/glob.ts";
import { copyDatabase } from "../../packages/hub/src/storage/copy.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { protectedPathsDigest } from "../../packages/hub/src/work/merge-controls.ts";
import {
  enrollmentScratch,
  openHost,
  ORIGIN,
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
  openWork,
  PULL,
  storeWork,
} from "./hub-work-fixture.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const PROTECTED = ".github/workflows/build.yml";
const DESKTOP = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/140",
  "Sec-CH-UA-Mobile": "?0",
};
const PHONE = {
  "User-Agent": "Mozilla/5.0 (Linux; Android) Chrome/140 Mobile",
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
    prNumber?: number;
    head?: string;
    base?: string;
    ref?: string;
    hold?: boolean;
    draft?: boolean;
  } = {},
) {
  const {
    paths,
    prNumber = 7,
    head = HEAD,
    base = BASE,
    ref = "main",
    hold,
    draft,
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
        protectedGlobs: ["sensitive/**"],
      },
    },
    points: [],
    checks: [],
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    threadsComplete: true,
    reviewedHead: true,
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
        isDraft: draft ?? false,
        unresolvedThreadCount: 0,
        pullLabels: hold ? ["jig:hold"] : [],
        approvalEvidence: {
          baseRef: ref,
          coverage: "complete",
          events: [],
          forgeDecision: "none",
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
  for (const path of [
    "packages/hub/src/work/merge-controls.ts",
    "packages/front/src/front.ts",
    "packages/dispatcher/src/publisher/publish.ts",
    "packages/harness/src/shared/orca-workspace/hooks.ts",
    "packages/harness/src/shared/machine-file/config.ts",
    "packages/harness/src/shared/machine-file/provider-credential.ts",
  ]) {
    expect(await Bun.file(path).exists()).toBe(true);
    expect(
      pull_requests.merge.protected_paths.some((glob) =>
        matchesGlob(path, glob),
      ),
    ).toBe(true);
  }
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
