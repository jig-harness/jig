import { test, expect } from "bun:test";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { mergeGithub } from "../../packages/dispatcher/src/publisher/merge-github.ts";
import { sendMergeTick } from "../../packages/dispatcher/src/publisher/merge-send.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import type {
  PublisherMergeRequest,
  PublisherMergeReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { buildPackage } from "./build-package.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHost,
  ORIGIN,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { keepPull, openWork, PULL } from "./hub-work-fixture.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MERGED = "c".repeat(40);
const EMPTY = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
const RAW = {
  number: 7,
  state: "OPEN",
  headRefOid: HEAD,
  baseRefName: "main",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  labels: EMPTY,
  reviewThreads: { ...EMPTY, totalCount: 0 },
  baseRef: { target: { oid: BASE } },
  headRef: { target: { oid: HEAD, statusCheckRollup: null } },
};
const POLICY = {
  oid: BASE,
  __typename: "Blob",
  isTruncated: false,
  text: "pull_requests:\n  merge:\n    check: none\n",
};
const POLL = {
  step: "poll",
  identity: "publisher",
  dashboardOrigin: ORIGIN,
  repositories: ["sample/widgets"],
  isolated: true,
  frontSecretDigest: `sha256:${createHash("sha256").update(FRONT_SECRET).digest("hex")}`,
} satisfies PublisherMergeRequest["payload"];

async function front(path: string, upstream: string) {
  const server = createFront({
    hubUrl: upstream,
    dashboardOrigin: ORIGIN,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((ready) => server.listen(path, ready));
  return {
    path,
    [Symbol.dispose]() {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function visible(check: () => Promise<boolean>) {
  const deadline = performance.now() + 27_000;
  while (!(await check())) {
    if (performance.now() > deadline)
      throw new Error("The browser did not show the expected merge state");
    await Bun.sleep(50);
  }
}

test("Chromium confirms the shown comparison and waits for GitHub proof", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/app",
    dir,
  );
  await using hub = await openWork(scratch, { relay: loadRelay(dir, digest) });
  const now = scratch.clock.now();
  await keepPull(
    hub,
    now,
    { coverage: "complete", events: [] },
    {
      readiness: {
        ...readReadiness(RAW, POLICY),
        points: [],
        changedFiles: {
          headSha: HEAD,
          baseSha: BASE,
          paths: ["src/widget.ts"],
          files: [{ path: "src/widget.ts", additions: 2, deletions: 1 }],
        },
      },
      facts: {
        title: "Ship the widget",
        unresolvedThreadCount: 0,
        isDraft: false,
        pullLabels: [],
        approvalEvidence: {
          baseRef: "main",
          coverage: "complete",
          events: [],
          forgeDecision: "none",
        },
      },
    },
  );
  const enrollment = await openHost(scratch, hub).join();
  let next = 0;
  const ask = async (payload: PublisherMergeRequest["payload"]) => {
    const reply = await signedBy(
      enrollment,
      hub.pin,
      scratch.clock,
      "/v1/merge/send",
      { kind: "merge.send", v: 1, id: `merge-${++next}`, payload },
    )();
    expect(reply.status).toBe(200);
    return reply.payload as PublisherMergeReply["payload"];
  };
  const writes: unknown[] = [];
  let confirmed = false;
  using github = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/graphql")
        return Response.json({
          data: {
            repository: {
              nameWithOwner: "sample/widgets",
              databaseId: 1001,
              pullRequest: RAW,
              policy: POLICY,
            },
          },
        });
      if (path.endsWith("/permission"))
        return Response.json({ permission: "write" });
      if (request.method === "PUT") {
        writes.push(await request.json());
        return Response.json({ merged: true, sha: MERGED });
      }
      if (path.endsWith(`/commits/${MERGED}`)) {
        const first = writes[0] as { commit_message: string };
        return Response.json({
          commit: { message: first.commit_message },
          parents: [{ sha: BASE }, { sha: HEAD }],
        });
      }
      return Response.json({
        merged: confirmed,
        merge_commit_sha: MERGED,
        head: { sha: HEAD },
        base: { ref: "main", repo: { id: 1001 } },
      });
    },
  });
  const forge = mergeGithub({
    api: github.url.origin,
    token: () => "fixture-token",
    identity: "publisher",
  });
  const tick = () =>
    sendMergeTick(forge, ask, POLL, new AbortController().signal);

  assert(hub.listeners.auth);
  using assets = await front(
    join(scratch.directory, "assets.sock"),
    hub.listeners.auth.origin,
  );
  using feed = await front(
    join(scratch.directory, "feed.sock"),
    hub.listeners.feed.origin,
  );
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    const wishKeys: string[] = [];
    let showHeld: Promise<void> | undefined;
    await page.route(`${ORIGIN}/**`, async (route) => {
      const request = route.request();
      const path =
        new URL(request.url()).pathname + new URL(request.url()).search;
      const headers = new Headers(await request.allHeaders());
      headers.set("X-Forwarded-Host", new URL(ORIGIN).host);
      headers.set("Tailscale-User-Login", "alice@example.com");
      try {
        if (path === "/feed/merge/show") await showHeld;
        const response = await fetch(`http://localhost${path}`, {
          unix: path.startsWith("/feed/") ? feed.path : assets.path,
          headers,
          method: request.method(),
          body: request.postData() ?? undefined,
        });
        if (path === "/feed/merge/wish") {
          const { payload } = request.postDataJSON();
          wishKeys.push(payload.idempotencyKey);
          if (wishKeys.length < 3) {
            await route.abort();
            return;
          }
        }
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: Buffer.from(await response.arrayBuffer()),
        });
      } catch {
        await route.abort().catch(() => undefined);
      }
    });
    const open = () =>
      page.goto(`${ORIGIN}/#merge/${encodeURIComponent(PULL)}`);
    const merge = page.getByRole("button", { name: "Merge", exact: true });
    const heading = page.getByRole("heading", {
      name: "Ship the widget",
      exact: true,
    });
    await open();
    await heading.waitFor({ timeout: 8_000 });
    expect(await merge.count()).toBe(0);
    await hub.admin.allowViewer({
      ...terms,
      forgeLogin: "alice-github",
      capabilities: ["work.read", "work.merge"],
    });
    await page.reload();
    await heading.waitFor({ timeout: 8_000 });
    expect(await merge.count()).toBe(0);
    await tick();
    await page.reload();
    await merge.waitFor({ timeout: 8_000 });
    // The first pick opens beside the list. Asking to merge it chooses it, so
    // the pane keeps following it once the merge takes it off the list.
    await page.goto(`${ORIGIN}/#merge`);
    await merge.waitFor({ timeout: 8_000 });
    expect(new URL(page.url()).hash).toBe("#merge");
    await merge.click();
    expect(new URL(page.url()).hash).toBe(`#merge/${encodeURIComponent(PULL)}`);
    let dialog = page.getByRole("dialog");
    expect(await dialog.getByText(HEAD, { exact: true }).count()).toBe(1);
    expect(await dialog.getByText(BASE, { exact: true }).count()).toBe(1);
    await dialog.getByText("Changed files", { exact: true }).click();
    expect(
      await dialog.getByText("src/widget.ts", { exact: true }).isVisible(),
    ).toBe(true);
    expect(writes).toHaveLength(0);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 844 });
    // Closing the confirmation while its last read is out sends nothing.
    await merge.click();
    let answer = () => {};
    showHeld = new Promise((resolve) => {
      answer = resolve;
    });
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Merge", exact: true })
      .click();
    await page.keyboard.press("Escape");
    showHeld = undefined;
    answer();
    await Bun.sleep(500);
    expect(wishKeys).toHaveLength(0);
    await merge.click();
    dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Merge", exact: true }).click();
    const recover = page.getByRole("button", {
      name: "Check request",
      exact: true,
    });
    await recover.waitFor({ timeout: 8_000 });
    await page.goto(`${ORIGIN}/#work`);
    await open();
    await recover.waitFor({ timeout: 8_000 });
    await page.reload();
    await recover.click({ timeout: 8_000 });
    await page
      .getByText("In line", { exact: true })
      .waitFor({ timeout: 8_000 });
    // A silent host turns new merges off. The waiting one can still be cancelled.
    await ask({ ...POLL, isolated: false });
    await page.reload();
    await page
      .getByRole("button", { name: "Cancel merge", exact: true })
      .waitFor({ timeout: 8_000 });
    expect(wishKeys).toHaveLength(3);
    expect(new Set(wishKeys).size).toBe(1);
    await tick();
    expect(writes).toMatchObject([{ sha: HEAD }]);
    await page.reload();
    await page
      .getByText("Checking GitHub", { exact: true })
      .waitFor({ timeout: 8_000 });
    expect(await page.getByText("Merged", { exact: true }).count()).toBe(0);
    confirmed = true;
    await tick();
    await visible(() =>
      page
        .getByText(`GitHub confirmed ${MERGED.slice(0, 7)}.`, { exact: false })
        .isVisible(),
    );
    expect(writes).toHaveLength(1);
    // GitHub's own read of the merged pull request takes it out of the feed.
    // The page keeps showing the confirmed merge.
    await keepPull(
      hub,
      scratch.clock.now(),
      { coverage: "complete", events: [] },
      {
        facts: {
          title: "Ship the widget",
          state: "merged",
          approvalEvidence: {
            baseRef: "main",
            coverage: "complete",
            events: [],
            forgeDecision: "none",
          },
        },
      },
    );
    await Bun.sleep(3_000);
    expect(
      await page
        .getByText(`GitHub confirmed ${MERGED.slice(0, 7)}.`, { exact: false })
        .isVisible(),
    ).toBe(true);
  } finally {
    await browser.close();
  }
}, 55_000);
