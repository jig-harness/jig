// Scope: what a later process of a host does with the kept result of a repair
// round or a follow-up. The installed programs are killed in
// repair-base.test.ts and after-merge.test.ts.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import type { HostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import type { PublishRequest } from "../../packages/dispatcher/src/publisher/publish.ts";
import {
  hubResults,
  proposalResult,
  terminalResult,
} from "../../packages/dispatcher/src/publisher/results.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
  REPO,
} from "./publisher-fixture.ts";
import {
  followupRequest,
  openPull,
  patchFor,
  protecting,
  published,
  roundRequest,
} from "./publisher-rounds-fixture.ts";

type Resumed = ReturnType<PublisherScratch["start"]>;

/** Only the claim and the lease outlive the process, not the agent's result. */
const resume = (
  publisher: Resumed,
  { proposal: _proposal, files: _files, ...request }: PublishRequest,
  proposed?: () => void,
) =>
  publisher.resume(
    { ...request, ...(proposed ? { proposed } : {}) },
    () => [],
    async () => undefined,
  );

const kill = () => {
  throw new Killed();
};

/** A round that pushes and replies, on a base that protects `path`. */
const roundOf = (host: PublisherScratch, path = "") =>
  roundRequest(host, {
    ...openPull(host, protecting(path)),
    patch: patchFor(host, "README.md", "restarted\n"),
    reply: true,
  });

const REQUESTS = [
  ["round", (host: PublisherScratch) => roundOf(host)],
  [
    "follow-up",
    (host: PublisherScratch) =>
      followupRequest(host, { policy: protecting("") }).request,
  ],
] as const;

test.each(REQUESTS)(
  "a %s that the Hub never heard of goes on once the Hub holds its result",
  async (_name, requestOf) => {
    await using host = publisherScratch();
    const request = requestOf(host);
    expect(host.start().canResume(request, [])).toBe(false);
    await expect(host.start({ report: kill }).publish(request)).rejects.toThrow(
      Killed,
    );
    expect(host.effects.handOvers).toEqual([]);

    const next = host.start();
    expect(next.canResume(request, [])).toBe(true);
    const held: unknown[] = [];
    expect(
      await resume(next, request, () => {
        held.push(host.reports.map(({ resultKind }) => resultKind));
        expect(host.effects.handOvers).toEqual([]);
      }),
    ).toMatchObject(published);
    expect(held).toEqual([["proposal"]]);
    expect(host.effects.handOvers.length).toBeGreaterThan(1);
    expect(new Set(host.effects.slots).size).toBe(host.effects.slots.length);
  },
);

test.each(REQUESTS)(
  "a %s that ended is only told to the Hub again",
  async (_name, requestOf) => {
    await using host = publisherScratch();
    const request = requestOf(host);
    await expect(
      host
        .start({
          report: async ({ resultKind }) => {
            if (resultKind === "terminal") kill();
          },
        })
        .publish(request),
    ).rejects.toThrow(Killed);
    const made = [...host.effects.handOvers];
    const next = host.start();
    expect(next.canResume(request, [])).toBe(true);
    expect(await resume(next, request)).toMatchObject(published);
    expect(host.effects.handOvers).toEqual(made);
    expect(host.reports).toMatchObject([
      { resultKind: "terminal", outcome: "completed" },
    ]);
  },
);

test("a round whose branch moved while its host was away writes nothing and says why", async () => {
  await using host = publisherScratch();
  const request = roundOf(host);
  await expect(host.start({ report: kill }).publish(request)).rejects.toThrow(
    Killed,
  );
  host.remote.commit("README.md", "By a person.\n");
  host.remote.git("push", "--quiet", "origin", BRANCH);
  let proposed = 0;
  expect(
    await resume(host.start(), request, () => {
      proposed += 1;
    }),
  ).toEqual({
    state: "failed",
    reason: "The pull request's branch moved while the round worked on it",
  });
  expect(proposed).toBe(0);
  expect(host.effects.handOvers).toEqual([]);
  expect(host.reports).toMatchObject([
    { resultKind: "terminal", outcome: "failed", roundComparisonMoved: true },
  ]);
});

test("a round goes on under the decision that the last process wrote with", async () => {
  await using host = publisherScratch();
  const request = roundOf(host, "README.md");
  const settings = { dashboardApproval: true };
  host.effects.killAfter = "git.push";
  await expect(
    host
      .start({
        settings,
        dashboardDecision: ({ id, workId, attempt, preview }) => ({
          kind: "work.publication.approved",
          v: 1,
          id: "approved",
          payload: {
            workId,
            attempt,
            approvalId: id,
            digest: preview?.digest ?? "",
            expiresAtMs: Number.MAX_SAFE_INTEGER,
          },
        }),
      })
      .publish(request),
  ).rejects.toThrow(Killed);
  host.effects.killAfter = undefined;
  // The Hub does not send a decision again that has run out since.
  expect(await resume(host.start({ settings }), request)).toEqual(published);
  expect(
    host.effects.handOvers.filter((one) => one === "git.push"),
  ).toHaveLength(1);
  expect(host.forge.threadReplies).toHaveLength(1);
});

test("a kept result that is damaged or of another attempt is not published", async () => {
  await using host = publisherScratch();
  const request = roundOf(host);
  await expect(host.start({ report: kill }).publish(request)).rejects.toThrow(
    Killed,
  );
  const [record] = new Bun.Glob("publisher/publications/*/kept.json").scanSync(
    host.state,
  );
  assert(record);
  const path = join(host.state, record);
  const text = readFileSync(path, "utf8");
  for (const damaged of [
    text.slice(0, 80),
    text.replace('"attempt":1', '"attempt":2'),
    text.replace(/"artifacts":\[[^\]]*\]/, '"artifacts":null'),
    text.replace(/"relativePath":"[^"]*"/, '"relativePath":7'),
    text.replace(/"threadOutcomes":\[[^\]]*\]/, '"threadOutcomes":null'),
  ]) {
    writeFileSync(path, damaged);
    expect(host.start().canResume(request, [])).toBe(false);
  }
});

test("a kept result that the Hub refuses ends its lease and not its host", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, { policy: protecting("") });
  await expect(host.start({ report: kill }).publish(request)).rejects.toThrow(
    Killed,
  );
  const config = parseHostConfig({
    instance: "hub",
    state: host.state,
    harness: {
      program: "/usr/bin/true",
      manifestDigest: `sha256:${"a".repeat(64)}`,
      packageDigest: `sha256:${"b".repeat(64)}`,
    },
    repositories: { [REPO]: host.root },
    execution: { model: "claude-opus-5-5", procedure: "do-item", minutes: 1 },
    git: "/usr/bin/git",
    gh: "/usr/bin/true",
  });
  const { forge, ...settings } = host.settings();
  writeFileSync(
    config.publisherFile,
    JSON.stringify({
      repositories: settings.repositories,
      tokenFile: host.tokenFile,
      committer: settings.committer,
    }),
    { mode: 0o600 },
  );
  const { claim } = request;
  const lease = {
    signal: request.signal,
    obstacle: request.obstacle,
    recheck: request.recheck,
    proposed: () => undefined,
  };
  const logged: string[] = [];
  let code = "stale-evidence";
  const effects = hostEffects(
    config,
    "h",
    {
      client: {
        signed: () => Promise.reject(new HubRefusal(code, "No")),
      },
      self: () => ({ incarnation: "i" }),
      grantRevision: () => 1,
      enablePublicationEvents: () => undefined,
    } as unknown as HostHub,
    { now: () => 1, sleep: async () => undefined },
    (event) => logged.push(event),
  );
  const resumed = () => {
    const carry = effects.resume({
      offer: {
        repo: claim.repo,
        target: {
          targetKind: "followup",
          prNumber: 41,
          mergeSha: claim.baseSha,
          baseBranch: "main",
        },
      },
      grant: claim,
    } as unknown as Parameters<typeof effects.resume>[0]);
    assert(carry);
    return carry(lease);
  };
  void forge;
  expect(await resumed()).toBe("host-shutdown");
  expect(logged).toEqual(["unpublished"]);
  // The Hub no longer takes this host for its own, so its process ends.
  code = "credential-revoked";
  await expect(resumed()).rejects.toThrow("No");
});

test("a proposal that the Hub holds in the words of an earlier release counts as told", async () => {
  await using host = publisherScratch();
  const request = roundOf(host);
  await expect(host.start({ report: kill }).publish(request)).rejects.toThrow(
    Killed,
  );
  const [record] = new Bun.Glob(
    "publisher/publications/*/prepared.json",
  ).scanSync(host.state);
  assert(record);
  const prepared = JSON.parse(readFileSync(join(host.state, record), "utf8"));
  const report = hubResults(
    {
      signed: () => Promise.reject(new HubRefusal("key-reused", "No")),
    } as unknown as Parameters<typeof hubResults>[0],
    () => ({}) as ReturnType<Parameters<typeof hubResults>[1]>,
  );
  await report(proposalResult(request, prepared, false, false));
  const end = { end: { state: "failed", reason: "No" }, endedAtMs: 1 } as const;
  await expect(report(terminalResult(request, end))).rejects.toThrow("No");
});
