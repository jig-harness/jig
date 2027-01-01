// Scope: what a later process of a host does with the kept result of a repair
// round or a follow-up. The installed programs are killed in
// repair-base-kills*.test.ts and after-merge-kills.test.ts.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { openEffectJournal } from "../../packages/dispatcher/src/effects/journal.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { finishExecution } from "../../packages/dispatcher/src/host/finished.ts";
import type { HostHub } from "../../packages/dispatcher/src/host/hub.ts";
import type { KeptLease } from "../../packages/dispatcher/src/host/lease.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import {
  openPublications,
  publisherDirectory,
} from "../../packages/dispatcher/src/publisher/publications.ts";
import type { PublishRequest } from "../../packages/dispatcher/src/publisher/publish.ts";
import {
  hubResults,
  proposalResult,
  terminalResult,
} from "../../packages/dispatcher/src/publisher/results.ts";
import {
  EnrollmentFailure,
  HubRefusal,
} from "../../packages/protocol/src/enrollment-failure.ts";
import { openDisk } from "./dispatcher-loop-fixture.ts";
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

/** The effects of a dispatcher whose Hub refuses every request with `code()`,
 * or never answers. */
function hostOf(
  host: PublisherScratch,
  code: () => string | undefined,
  sleep: (ms: number) => Promise<void> = async () => undefined,
  now = () => 1,
) {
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
  const { repositories, committer } = host.settings();
  mkdirSync(host.state, { recursive: true });
  writeFileSync(
    config.publisherFile,
    JSON.stringify({ repositories, tokenFile: host.tokenFile, committer }),
    { mode: 0o600 },
  );
  const logged: string[] = [];
  const effects = hostEffects(
    config,
    "h",
    {
      client: {
        signed() {
          const refusal = code();
          if (refusal === "hub-unreachable")
            return Promise.reject(new EnrollmentFailure(refusal, "Away"));
          return refusal
            ? Promise.reject(new HubRefusal(refusal, "No"))
            : new Promise(() => undefined);
        },
      },
      self: () => ({ incarnation: "i" }),
      grantRevision: () => 1,
      enablePublicationEvents: () => undefined,
    } as unknown as HostHub,
    { now, sleep: async () => undefined },
    (event) => logged.push(event),
    sleep,
  );
  return { config, effects, logged };
}

type Held = Parameters<ReturnType<typeof hostEffects>["resume"]>[0];

const heldFollowup = ({ claim }: PublishRequest) =>
  ({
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
  }) as unknown as Held;

const leaseOf = ({ signal, obstacle, recheck }: PublishRequest) => ({
  signal,
  obstacle,
  recheck,
  proposed: () => undefined,
});

test.each(["internal-defect", "stale-recovery-epoch", "signature-expired"])(
  "a result that the Hub answers with %s is told again",
  async (code) => {
    await using host = publisherScratch();
    const { request } = followupRequest(host, { policy: protecting("") });
    let refusals = 1;
    const started = host.start({
      report: async (result) => {
        if (refusals-- > 0) throw new HubRefusal(code, "Not now");
        host.reports.push(result);
      },
    });
    expect(await started.publish(request)).toMatchObject({
      state: "published",
    });
    expect(host.reports.map(({ resultKind }) => resultKind)).toEqual([
      "proposal",
      "terminal",
    ]);
  },
);

test("a result whose signature stays expired is told four times and no more", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, { policy: protecting("") });
  let told = 0;
  const started = host.start({
    report: async () => {
      told += 1;
      if (told > 9) throw new Killed();
      throw new HubRefusal("signature-expired", "The clock is wrong");
    },
  });
  await expect(started.publish(request)).rejects.toThrow("The clock is wrong");
  expect(told).toBe(4);
});

test("a kept result that the Hub refuses ends its lease and not its host", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, { policy: protecting("") });
  await expect(host.start({ report: kill }).publish(request)).rejects.toThrow(
    Killed,
  );
  let code = "stale-evidence";
  const { effects, logged } = hostOf(host, () => code);
  const resumed = () => {
    const carry = effects.resume(heldFollowup(request));
    assert(carry);
    return carry(leaseOf(request));
  };
  expect(await resumed()).toBe("host-shutdown");
  expect(logged).toEqual(["unpublished"]);
  // The Hub no longer takes this host for its own, so its process ends.
  code = "credential-revoked";
  await expect(resumed()).rejects.toThrow("No");
});

test.each([
  ["ends while the next process looks", true, true],
  ["ends and the Hub does not answer", true, false],
  ["may still run", false, true],
  ["may still run and the Hub does not answer", false, false],
])(
  "a result kept before its agent's session ended, when the agent %s",
  async (_name, ends, answers) => {
    await using host = publisherScratch();
    const { request } = followupRequest(host, { policy: protecting("") });
    const { claim, proposal, files } = request;
    const { workId, attempt, leaseId } = claim;
    const digest = `sha256:${"a".repeat(64)}`;
    const started = {
      kind: "launch-started",
      workerRunId: "run",
      startedAtMs: 1,
    } as const;
    {
      using journal = openEffectJournal(
        join(host.state, "hub.effects.sqlite"),
        join(host.state, "guard", "hub.handed-over"),
        { instanceId: "hub", hostId: "h" },
      );
      const asked = journal.begin("launch", "earlier", {
        idempotencyKey: "launch",
        workId,
        attempt,
        leaseId,
        grantRevision: 1,
        expectedEvidenceRevision: 1,
        effectKind: "launch",
        effectDigest: digest,
        target: {
          workflow: "followup.execute",
          model: "claude-opus-5-5",
          workspaceDigest: digest,
          bindingAuthorityGeneration: 1,
        },
      });
      journal.move(asked, "running", {
        reservation: "b".repeat(32),
        invocation: "c".repeat(32),
        proof: started,
        started,
      });
    }
    let code = answers ? "stale-evidence" : undefined;
    let looked = 0;
    let nowMs = 1;
    const { config, effects, logged } = hostOf(
      host,
      () => code,
      async (ms) => {
        nowMs += ms;
        looked += 1;
        if (!ends || looked !== 3) return;
        // The journal has it, although the Hub does not take the report.
        code = answers ? code : "hub-unreachable";
        await effects.ledger?.exited(workId, attempt, {
          kind: "launch-exited",
          workerRunId: "run",
          exitCode: 255,
          zeroLiveProcesses: true,
          exitedAtMs: 2,
        });
        code = answers ? code : undefined;
      },
      () => nowMs,
    );
    const output = join(config.attempts, leaseId, "output");
    const saved = join(config.unpublished, leaseId);

    const held = heldFollowup(request);
    expect(effects.resume(held)).toBeUndefined();
    effects.proposed?.(held, { kind: "proposed", proposal });
    expect(effects.resume(held)).toBeDefined();
    // Nobody can approve it yet, and nothing about it is damaged.
    const damaged: string[] = [];
    const publications = openPublications(publisherDirectory(host.state));
    expect(publications.waiting((said) => damaged.push(said))).toEqual([]);
    expect(damaged).toEqual([]);

    // The forge of this publisher is local, so it prepares what is resumed.
    await expect(host.start({ report: kill }).publish(request)).rejects.toThrow(
      Killed,
    );
    mkdirSync(dirname(output), { recursive: true });
    renameSync(files, output);
    effects.proposed?.(held, { kind: "proposed", proposal });
    const carry = effects.resume(held);
    assert(carry);
    const carried = carry(leaseOf(request));
    if (ends && !answers) {
      // It goes on to the publication, which waits for the Hub.
      const until = performance.now() + 4_000;
      while (!existsSync(saved) && performance.now() < until)
        await Bun.sleep(5);
      expect([existsSync(output), existsSync(saved)]).toEqual([false, true]);
      expect(looked).toBe(3);
      return;
    }
    expect(await carried).toBe("host-shutdown");
    expect(logged.filter((event) => event === "unpublished")).toHaveLength(1);
    expect(looked).toBe(ends ? 3 : 30);
    expect(nowMs).toBeLessThanOrEqual(30_001);
    expect([existsSync(output), existsSync(saved)]).toEqual([!ends, ends]);
    expect(host.effects.handOvers).toEqual([]);
  },
);

test("a result is kept with what is known of its run before the agent's exit is reported", async () => {
  await using host = publisherScratch();
  const { request } = followupRequest(host, { policy: protecting("") });
  const { claim, proposal, files, signal, obstacle, recheck } = request;
  const { config, effects } = hostOf(host, () => "stale-evidence");
  const output = join(config.attempts, claim.leaseId, "output");
  mkdirSync(dirname(output), { recursive: true });
  renameSync(files, output);
  const executionMeta = {
    procedure: "followup",
    model: "claude-opus-5-5",
    exitCode: 0,
    durationMs: 5,
  };
  const { offer, grant } = heldFollowup(request);
  await expect(
    finishExecution(
      {
        config,
        disk: openDisk(),
        ...effects,
      },
      {
        offer,
        grant,
        signal,
        answer: { kind: "proposed", proposal },
        executionMeta,
      },
      { obstacle, renewNow: recheck } as unknown as KeptLease,
      undefined,
      async () => kill(),
    ),
  ).rejects.toThrow(Killed);
  const publications = openPublications(publisherDirectory(host.state));
  expect(publications.of("hub", claim).kept()).toEqual({
    proposal,
    files: join(config.unpublished, claim.leaseId),
    executionMeta,
  });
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
