// Scope: protected-files policy changes after dashboard approval. When only the
// protected-files list changes, a subset of what the person approved publishes
// at once; any newly protected file asks the person again and is never pushed
// under the old approval.
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorkPublicationApprovedEvent } from "../../packages/protocol/src/contract/entry.ts";
import { publicationRefusals } from "../../packages/protocol/src/publication-preview.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
} from "./publisher-fixture.ts";

const POLICY = ".config/jig.yaml";
const protecting = (paths: string) =>
  `pull_requests: { publish: { protected_paths: [${paths}] } }\n`;

function patchFiles(
  host: PublisherScratch,
  files: Record<string, string>,
  baseSha: string,
) {
  const top = host.remote.git("rev-parse", "--show-toplevel").trim();
  for (const [path, content] of Object.entries(files)) {
    const full = join(top, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    host.remote.git("add", path);
  }
  const patch = host.remote.git("diff", "--cached", "--binary");
  host.remote.git("reset", "--quiet", "--hard", baseSha);
  host.remote.git("clean", "-dfq");
  return patch;
}

function decisionFor(
  nowMs: number,
  id: string,
  approvalId: string,
  digest: string,
): WorkPublicationApprovedEvent {
  return {
    kind: "work.publication.approved",
    v: 1,
    id,
    payload: {
      workId: "issue:github.com:1:12",
      attempt: 1,
      approvalId,
      digest,
      expiresAtMs: nowMs + 60_000,
    },
  };
}

function latestProposal(host: PublisherScratch) {
  const proposal = host.reports.findLast(
    (entry) => entry.resultKind === "proposal",
  );
  assert(proposal?.resultKind === "proposal");
  assert(proposal.approvalId);
  assert(proposal.publicationPreview);
  return {
    approvalId: proposal.approvalId,
    preview: proposal.publicationPreview,
  };
}

test("publishes under existing approval when new protected-files list is a subset (including empty)", async () => {
  for (const afterPolicy of [protecting(""), protecting("a.md")]) {
    await using host = publisherScratch();
    const baseSha = host.remote.commit(POLICY, protecting("a.md, b.md"));
    host.remote.git("push", "--quiet", "origin", "main");
    const patch = patchFiles(
      host,
      { "a.md": "alpha\n", "b.md": "beta\n" },
      baseSha,
    );
    const request = host.request(host.propose(patch), { baseSha });
    let approved: WorkPublicationApprovedEvent | undefined;
    host.onWait((_count, nowMs) => {
      const { approvalId, preview } = latestProposal(host);
      expect(preview.protectedFiles).toEqual(["a.md", "b.md"]);
      // Policy relaxes on base branch before push: new list is a subset of what was approved.
      host.remote.commit(POLICY, afterPolicy);
      host.remote.git("push", "--quiet", "origin", "main");
      approved = decisionFor(nowMs, "dec-1", approvalId, preview.digest);
    });
    const ended = await host
      .start({
        settings: { dashboardApproval: true },
        dashboardDecision: () => approved,
      })
      .publish(request);
    expect(ended).toEqual({ state: "published", pullRequest: 41 });
    expect(host.remote.branches()).toContain(BRANCH);
    expect(host.forge.pulls).toHaveLength(1);
    expect(
      host.reports.filter((entry) => entry.resultKind === "proposal"),
    ).toHaveLength(1);
  }
});

test("publishes after a host restart when new protected-files list is a subset of approved preview", async () => {
  await using host = publisherScratch();
  const baseSha = host.remote.commit(POLICY, protecting("a.md"));
  host.remote.git("push", "--quiet", "origin", "main");
  const patch = patchFiles(host, { "a.md": "alpha\n" }, baseSha);
  const request = host.request(host.propose(patch), { baseSha });

  host.onWait(() => {
    throw new Killed();
  });
  await expect(
    host.start({ settings: { dashboardApproval: true } }).publish(request),
  ).rejects.toThrow(Killed);
  const { approvalId, preview } = latestProposal(host);
  expect(preview.protectedFiles).toEqual(["a.md"]);

  // Base policy removes protection before approval arrives on the resumed process.
  host.remote.commit(POLICY, protecting(""));
  host.remote.git("push", "--quiet", "origin", "main");

  let approved: WorkPublicationApprovedEvent | undefined;
  host.onWait((_count, nowMs) => {
    approved = decisionFor(nowMs, "dec-resumed", approvalId, preview.digest);
  });
  const ended = await host
    .start({
      settings: { dashboardApproval: true },
      dashboardDecision: () => approved,
    })
    .resume(
      request,
      () => [],
      async () => undefined,
    );
  expect(ended).toEqual({ state: "published", pullRequest: 41 });
  expect(host.remote.branches()).toContain(BRANCH);
});

test("re-asks the person with the new protected-files list when a newly protected file appears after approval", async () => {
  await using host = publisherScratch();
  const baseSha = host.remote.commit(POLICY, protecting("a.md"));
  host.remote.git("push", "--quiet", "origin", "main");
  const patch = patchFiles(
    host,
    { "a.md": "alpha\n", "b.md": "beta\n" },
    baseSha,
  );
  const request = host.request(host.propose(patch), { baseSha });

  let approved: WorkPublicationApprovedEvent | undefined;
  let firstApprovalId = "";
  let firstDigest = "";
  let reasked = false;
  host.onWait((_count, nowMs) => {
    const { approvalId, preview } = latestProposal(host);
    if (!firstApprovalId) {
      firstApprovalId = approvalId;
      firstDigest = preview.digest;
      expect(preview.protectedFiles).toEqual(["a.md"]);
      // Before push, b.md also becomes protected: person never saw b.md as protected.
      host.remote.commit(POLICY, protecting("a.md, b.md"));
      host.remote.git("push", "--quiet", "origin", "main");
      approved = decisionFor(nowMs, "dec-1", approvalId, preview.digest);
      return;
    }
    // Must not have pushed under the first approval.
    expect(host.remote.branches()).not.toContain(BRANCH);
    expect(host.forge.pulls).toEqual([]);
    expect(approvalId).not.toBe(firstApprovalId);
    expect(preview.digest).not.toBe(firstDigest);
    expect(preview.protectedFiles).toEqual(["a.md", "b.md"]);
    reasked = true;
    approved = decisionFor(nowMs, "dec-2", approvalId, preview.digest);
  });

  const ended = await host
    .start({
      settings: { dashboardApproval: true },
      dashboardDecision: () => approved,
    })
    .publish(request);
  expect(reasked).toBe(true);
  expect(ended).toEqual({ state: "published", pullRequest: 41 });
  expect(
    host.reports.filter((entry) => entry.resultKind === "proposal"),
  ).toHaveLength(2);
  expect(host.forge.pulls).toHaveLength(1);
});

test("never pushes an unseen protected file even if base policy changes right before hand-over", async () => {
  await using host = publisherScratch();
  const baseSha = host.remote.commit(POLICY, protecting("a.md"));
  host.remote.git("push", "--quiet", "origin", "main");
  const patch = patchFiles(
    host,
    { "a.md": "alpha\n", "b.md": "beta\n" },
    baseSha,
  );
  const request = host.request(host.propose(patch), { baseSha });

  let approved: WorkPublicationApprovedEvent | undefined;
  let injected = false;
  host.effects.beforeHandOver = () => {
    if (injected) return;
    injected = true;
    host.remote.commit(POLICY, protecting("a.md, b.md"));
    host.remote.git("push", "--quiet", "origin", "main");
  };

  let approvals = 0;
  host.onWait((_count, nowMs) => {
    const { approvalId, preview } = latestProposal(host);
    approvals += 1;
    if (approvals === 1) {
      expect(preview.protectedFiles).toEqual(["a.md"]);
      approved = decisionFor(nowMs, "dec-1", approvalId, preview.digest);
      return;
    }
    expect(host.remote.branches()).not.toContain(BRANCH);
    expect(preview.protectedFiles).toEqual(["a.md", "b.md"]);
    approved = decisionFor(nowMs, "dec-2", approvalId, preview.digest);
  });

  const ended = await host
    .start({
      settings: { dashboardApproval: true },
      dashboardDecision: () => approved,
    })
    .publish(request);
  expect(approvals).toBe(2);
  expect(ended).toEqual({ state: "published", pullRequest: 41 });
  expect(host.forge.pulls).toHaveLength(1);
});

test("a list that swaps to another file asks once more, and none is asked again when it swaps back", async () => {
  await using host = publisherScratch();
  const baseSha = host.remote.commit(POLICY, protecting("a.md"));
  host.remote.git("push", "--quiet", "origin", "main");
  const patch = patchFiles(
    host,
    { "a.md": "alpha\n", "b.md": "beta\n" },
    baseSha,
  );
  const request = host.request(host.propose(patch), { baseSha });

  let approved: WorkPublicationApprovedEvent | undefined;
  let count = 0;
  host.onWait((_wait, nowMs) => {
    const { approvalId, preview } = latestProposal(host);
    count += 1;
    if (count === 1) {
      expect(preview.protectedFiles).toEqual(["a.md"]);
      host.remote.commit(POLICY, protecting("b.md"));
      host.remote.git("push", "--quiet", "origin", "main");
      approved = decisionFor(nowMs, "dec-1", approvalId, preview.digest);
      return;
    }
    expect(host.remote.branches()).not.toContain(BRANCH);
    // The Hub knows the first question already, so it is never asked anew.
    expect(preview.protectedFiles).toEqual(["a.md", "b.md"]);
    host.remote.commit(POLICY, protecting("a.md"));
    host.remote.git("push", "--quiet", "origin", "main");
    approved = decisionFor(nowMs, "dec-2", approvalId, preview.digest);
  });

  const ended = await host
    .start({
      settings: { dashboardApproval: true },
      dashboardDecision: () => approved,
    })
    .publish(request);
  expect(count).toBe(2);
  expect(ended).toEqual({ state: "published", pullRequest: 41 });
});

test("after a host restart without kept proposal metadata, an expanded protected list refuses cleanly and never pushes", async () => {
  await using host = publisherScratch();
  const baseSha = host.remote.commit(POLICY, protecting("a.md"));
  host.remote.git("push", "--quiet", "origin", "main");
  const patch = patchFiles(
    host,
    { "a.md": "alpha\n", "b.md": "beta\n" },
    baseSha,
  );
  const request = host.request(host.propose(patch), { baseSha });

  host.onWait(() => {
    throw new Killed();
  });
  await expect(
    host.start({ settings: { dashboardApproval: true } }).publish(request),
  ).rejects.toThrow(Killed);
  const { approvalId, preview } = latestProposal(host);

  // Remove kept.json to simulate a prepared.json saved by an older host before restart.
  for (const kept of new Bun.Glob(
    "publisher/publications/*/kept.json",
  ).scanSync(host.state)) {
    rmSync(join(host.state, kept), { force: true });
  }
  host.remote.commit(POLICY, protecting("a.md, b.md"));
  host.remote.git("push", "--quiet", "origin", "main");

  let approved: WorkPublicationApprovedEvent | undefined;
  host.onWait((_count, nowMs) => {
    approved = decisionFor(nowMs, "dec-resumed", approvalId, preview.digest);
  });
  const ended = await host
    .start({
      settings: { dashboardApproval: true },
      dashboardDecision: () => approved,
    })
    .resume(
      request,
      () => [],
      async () => undefined,
    );
  expect(ended).toEqual({
    state: "person",
    reason: publicationRefusals["protected-files-changed"],
  });
  expect(host.remote.branches()).not.toContain(BRANCH);
  expect(host.forge.pulls).toEqual([]);
});

test.each(["before the Hub has the new question", "after the Hub has it"])(
  "a host that dies while it asks again goes on with the new question: %s",
  async (when) => {
    await using host = publisherScratch();
    const baseSha = host.remote.commit(POLICY, protecting("a.md"));
    host.remote.git("push", "--quiet", "origin", "main");
    const patch = patchFiles(
      host,
      { "a.md": "alpha\n", "b.md": "beta\n" },
      baseSha,
    );
    const request = host.request(host.propose(patch), { baseSha });
    let approved: WorkPublicationApprovedEvent | undefined;
    let firstId = "";
    host.onWait((_count, nowMs) => {
      const { approvalId, preview } = latestProposal(host);
      firstId = approvalId;
      host.remote.commit(POLICY, protecting("a.md, b.md"));
      host.remote.git("push", "--quiet", "origin", "main");
      approved = decisionFor(nowMs, "dec-1", approvalId, preview.digest);
    });
    const settings = { dashboardApproval: true };
    const dying = host.start({
      settings,
      dashboardDecision: () => approved,
      report: async (result) => {
        const again = firstId && result.resultKind === "proposal";
        if (!again || when.startsWith("after")) host.reports.push(result);
        if (again) throw new Killed();
      },
    });
    await expect(dying.publish(request)).rejects.toThrow(Killed);

    let asked = 0;
    host.onWait((_count, nowMs) => {
      const { approvalId, preview } = latestProposal(host);
      asked += 1;
      expect(host.remote.branches()).not.toContain(BRANCH);
      expect(approvalId).not.toBe(firstId);
      expect(preview.protectedFiles).toEqual(["a.md", "b.md"]);
      approved = decisionFor(nowMs, "dec-2", approvalId, preview.digest);
    });
    const next = host.start({ settings, dashboardDecision: () => approved });
    expect(next.canResume(request, [])).toBe(true);
    expect(
      await next.resume(
        request,
        () => [],
        async () => undefined,
      ),
    ).toEqual({ state: "published", pullRequest: 41 });
    expect(asked).toBe(1);
  },
);
