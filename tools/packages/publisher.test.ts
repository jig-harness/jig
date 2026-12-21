// Scope: the host's publisher: one branch and one draft pull request for an
// attempt, in the claimed repository only, after the owner approved it, and
// never a second one, whenever the program ends.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { DECIDED } from "../../packages/dispatcher/src/effects/journal.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";
import {
  digestOf,
  type Proposal,
  type PublicationClaim,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import {
  hubResults,
  measuredResult,
} from "../../packages/dispatcher/src/publisher/results.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import type {
  HostSigner,
  HubClient,
} from "../../packages/protocol/src/hub-client.ts";
import {
  isLeaseReleaseReply,
  type LeaseReleaseRequest,
  type WorkResultRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import type { Measured } from "../../packages/dispatcher/src/host/usage.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  claimedWork,
  LEASE,
  repositories,
  WORK,
} from "./hub-work-result-fixture.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
  replyingRound,
  REPO,
  TOKEN,
} from "./publisher-fixture.ts";

/** These hosts do not wait for their owner. */
const trusting = { settings: { approval: false } };
const published = { state: "published", pullRequest: 41 } as const;

/** The pull request as GitHub shows it, which is what the hub compares. */
const shownPull = ({ remote }: PublisherScratch) => ({
  kind: "forge-write-applied",
  forgeRecordId: "41",
  pullRequest: {
    repo: REPO,
    baseBranch: "main",
    headBranch: BRANCH,
    headCommitSha: remote.show("rev-parse", BRANCH),
  },
});

/** Nothing left this host. */
function nothingPublished({ remote, forge, effects }: PublisherScratch) {
  expect(remote.branches()).toEqual(["main"]);
  expect(forge.pulls).toEqual([]);
  expect(effects.handOvers).toEqual([]);
}

test("an attempt becomes one branch and one draft pull request", async () => {
  await using host = publisherScratch();
  const proposal = host.propose(host.patch());
  const request = host.request(proposal);
  expect(await host.start(trusting).publish(request)).toEqual(published);

  expect(host.remote.branches()).toEqual([BRANCH, "main"]);
  expect(host.remote.show("show", `${BRANCH}:README.md`)).toBe("two");
  expect(host.remote.show("log", "--format=%P|%an|%ae|%s", "-1", BRANCH)).toBe(
    `${host.remote.baseSha}|Jig|jig@example.test|Say two`,
  );
  expect(host.remote.show("rev-parse", "main")).toBe(host.remote.baseSha);
  expect(host.forge.pulls).toEqual([
    {
      number: 41,
      title: "Say two",
      body: expect.stringMatching(
        /^It says two now\.\n\n<!-- jig:publication [a-f0-9]{32} -->\n<!-- jig:hub [\w.-]+ -->$/,
      ),
      draft: true,
      head: BRANCH,
      base: "main",
      maintainer_can_modify: false,
    } as object,
  ] as typeof host.forge.pulls);
  expect(host.effects.proofOf("forge.write")).toMatchObject(shownPull(host));
  expect(
    host.forge.requests.every(
      ({ authorization }) => authorization === `Bearer ${TOKEN}`,
    ),
  ).toBe(true);

  expect(host.effects.effects).toEqual([
    {
      effectKind: "git.push",
      target: {
        repo: REPO,
        branch: BRANCH,
        expectedHeadSha: null,
        expectedNewHeadSha: host.remote.show("rev-parse", BRANCH),
        patchDigest: digestOf(host.patch()),
        bindingAuthorityGeneration: 1,
      },
    },
    {
      effectKind: "forge.write",
      target: {
        action: "pr-open",
        repo: REPO,
        baseBranch: "main",
        headBranch: BRANCH,
        titleDigest: digestOf("Say two"),
        bodyDigest: digestOf("It says two now."),
        bindingAuthorityGeneration: 1,
      },
    },
  ]);
  expect(host.reports).toMatchObject([
    {
      resultKind: "proposal",
      outcome: "proposed",
      patchDigest: digestOf(host.patch()),
      usage: proposal.usage,
    },
    { resultKind: "terminal", outcome: "completed" },
  ]);
  expect(host.reports[0]).not.toHaveProperty("approvalId");

  // Asked again, after this program or the next one ended.
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
});

test("by default nothing is pushed until the owner approves exactly this", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  let shown: { id: string; inspect: string } | undefined;
  host.onWait((count) => {
    nothingPublished(host);
    if (count === 2) {
      const listed = host.cli("proposals");
      expectSpawnExit(listed, 0);
      shown = JSON.parse(listed.stdout);
      expect(shown).toMatchObject({
        repo: REPO,
        branch: BRANCH,
        baseBranch: "main",
        title: "Say two",
        files: [{ change: "M", path: "README.md" }],
        approved: false,
      });
      const other = host.cli("approve", "0".repeat(24));
      expectSpawnExit(other, 1);
      expect(other.stderr).toStartWith("not-found:");
    }
    if (count === 4) {
      assert(shown);
      const { exitCode, stdout } = Bun.spawnSync(["sh", "-c", shown.inspect]);
      expect(exitCode).toBe(0);
      expect(stdout.toString()).toContain("+two");
      expectSpawnExit(host.cli("approve", shown.id), 0);
    }
  });
  expect(await host.start().publish(request)).toEqual(published);
  expect(host.forge.pulls).toHaveLength(1);
  expect(host.cli("proposals").stdout).toBe("");
  // The hub can name what `approve` takes.
  expect(host.reports[0]).toMatchObject({ approvalId: shown?.id });
});

test("an owner who turns the approval off frees a proposal that waits for it", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  host.onWait(() => host.stop.abort());
  expect(await host.start().publish(request)).toBeUndefined();
  const { signal } = new AbortController();
  expect(await host.start(trusting).publish({ ...request, signal })).toEqual(
    published,
  );
  // The hub takes one key for one report only.
  const [asked, unasked] = host.reports;
  expect(asked?.idempotencyKey).not.toBe(unasked?.idempotencyKey);
  expect(unasked).not.toHaveProperty("approvalId");
});

test("an approval of other content approves nothing", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  const publications = openPublications(join(host.state, "publisher"));
  host.onWait((count) => {
    if (count === 1) {
      const [waiting] = publications.waiting();
      waiting?.publication.approve("0".repeat(24), 1);
    }
    if (count === 5) host.stop.abort();
  });
  expect(await host.start().publish(request)).toBeUndefined();
  nothingPublished(host);
});

test("an approved publication cannot resume on a different forge", async () => {
  await using original = publisherScratch();
  await using replacement = publisherScratch();
  const request = original.request(original.propose(original.patch()));
  original.onWait(() => {
    const { id } = JSON.parse(original.cli("proposals").stdout);
    expectSpawnExit(original.cli("approve", id), 0);
    original.stop.abort();
  });
  expect(await original.start().publish(request)).toBeUndefined();
  expect(
    await original.start({ forge: replacement.settings().forge }).publish({
      ...request,
      signal: new AbortController().signal,
    }),
  ).toMatchObject({ state: "person" });
  nothingPublished(original);
  nothingPublished(replacement);
});

test("a record that was changed after it was shown is not published", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  host.onWait(() => host.stop.abort());
  expect(await host.start().publish(request)).toBeUndefined();
  const { folder } =
    openPublications(join(host.state, "publisher")).waiting()[0]?.publication ??
    {};
  assert(folder);
  const file = join(folder, "prepared.json");
  const changed = readFileSync(file, "utf8").replace("Say two", "Say six");
  writeFileSync(file, changed);
  expect(
    await host
      .start(trusting)
      .publish({ ...request, signal: new AbortController().signal }),
  ).toMatchObject({ state: "person" });
  nothingPublished(host);
});

test("a stopped attempt publishes nothing more", async () => {
  await using waiting = publisherScratch();
  const request = waiting.request(waiting.propose(waiting.patch()));
  waiting.onWait(() => waiting.stop.abort());
  expect(await waiting.start().publish(request)).toBeUndefined();
  nothingPublished(waiting);

  // The hub no longer admits the push, before the host heard of the stop.
  await using refused = publisherScratch();
  refused.effects.refusals.push("work-stopped");
  expect(
    await refused
      .start(trusting)
      .publish(refused.request(refused.propose(refused.patch()))),
  ).toMatchObject({ state: "stopped" });
  nothingPublished(refused);
  expect(refused.reports.at(-1)).toMatchObject({ outcome: "aborted" });
});

test("a stop received while the push is being admitted prevents the send", async () => {
  await using host = publisherScratch();
  host.effects.beforeHandOver = () => host.stop.abort();
  const request = host.request(host.propose(host.patch()));
  expect(await host.start(trusting).publish(request)).toBeUndefined();
  nothingPublished(host);
});

test.each([
  ["before the push", "git.push", "killBefore"],
  ["after the push", "git.push", "killAfter"],
  ["before the pull request", "forge.write", "killBefore"],
  ["after the pull request", "forge.write", "killAfter"],
] as const)(
  "a program killed %s leaves no second one",
  async (...[, kind, when]) => {
    await using host = publisherScratch();
    const request = host.request(host.propose(host.patch()));
    host.effects[when] = kind;
    await expect(host.start(trusting).publish(request)).rejects.toThrow(Killed);
    host.effects[when] = undefined;
    // Handed over and never seen: only a person can know that it is not coming.
    let asked = 0;
    host.onWait(() => {
      const { waiting } = JSON.parse(host.cli("proposals").stdout);
      if (waiting?.for !== "decision") return;
      asked += 1;
      if (asked === 9) host.effects.decideAbsent(kind);
    });
    expect(await host.start(trusting).publish(request)).toEqual(published);
    expect(asked > 0).toBe(when === "killBefore");
    expect(host.forge.pulls).toHaveLength(1);
    expect(new Set(host.effects.handOvers).size).toBe(
      host.effects.handOvers.length,
    );
  },
);

test("a program killed between push and pull request opens the one that is missing", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  host.effects.killAfter = "git.push";
  await expect(host.start(trusting).publish(request)).rejects.toThrow(Killed);
  const head = host.remote.show("rev-parse", BRANCH);
  expect(host.forge.pulls).toEqual([]);
  host.cleanUp();
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.remote.show("rev-parse", BRANCH)).toBe(head);
  expect(host.forge.pulls).toHaveLength(1);
});

test("an end the hub did not hear of is told again in the same words", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose("not a patch"));
  const told: object[] = [];
  const report = (result: object) => {
    told.push(result);
    return told.length === 1 ? Promise.reject(new Killed()) : Promise.resolve();
  };
  await expect(
    host.start({ ...trusting, report }).publish(request),
  ).rejects.toThrow(Killed);
  host.cleanUp();
  expect(
    await host.start({ ...trusting, report }).publish(request),
  ).toMatchObject({ state: "failed" });
  expect(told).toHaveLength(2);
  expect(told[1]).toEqual(told[0] ?? {});
});

test("a branch that already has a pull request gets no second one", async () => {
  await using host = publisherScratch();
  host.forge.pulls.push({
    number: 12,
    title: "By hand",
    body: "",
    draft: false,
    head: BRANCH,
    base: "main",
  });
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual({ state: "published", pullRequest: 12 });
  expect(host.forge.pulls).toHaveLength(1);
});

test.each([
  ["as it was written", (body: string) => body],
  // The line that names the Hub is no proof, so its loss proves nothing.
  ["without the Hub's name", (body: string) => body.replace(/\n.*$/, "")],
])(
  "a pull request whose answer was lost is found %s, not opened again",
  async (_, edited) => {
    await using host = publisherScratch();
    Object.assign(host.forge, { loseAnswer: true, edited });
    expect(
      await host
        .start(trusting)
        .publish(host.request(host.propose(host.patch()))),
    ).toEqual(published);
    expect(host.effects.proofOf("forge.write")).toMatchObject(shownPull(host));
    expect(host.forge.pulls).toHaveLength(1);
  },
);

test("a branch that exists is never moved", async () => {
  await using host = publisherScratch();
  host.remote.git("push", "--quiet", "origin", `main:refs/heads/${BRANCH}`);
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(host.patch()))),
  ).toMatchObject({ state: "person" });
  expect(host.remote.show("rev-parse", BRANCH)).toBe(host.remote.baseSha);
  expect(host.forge.pulls).toEqual([]);
});

/** A round that only answers a review thread. */
test("a round whose reply is refused has not done its work", async () => {
  await using host = publisherScratch();
  const round = replyingRound(host);
  expect(await host.start(trusting).publish(round)).toEqual({
    state: "failed",
    reason: "1 of 1 replies were refused",
  });
  expect(host.effects.handOvers).toEqual(["forge.write"]);
});

test("a round without its recorded comparison keeps host approval", async () => {
  await using host = publisherScratch();
  const round = replyingRound(host);
  host.onWait(() => host.stop.abort());
  await host.start({ settings: { dashboardApproval: true } }).publish(round);
  expect(host.reports).toMatchObject([{ approvalId: expect.any(String) }]);
  expect(host.reports[0]).not.toHaveProperty("publicationPreview");
  expect(host.effects.handOvers).toEqual([]);
});

function dashboardRound(
  host: PublisherScratch,
  { replyOnly = false, base = "main" } = {},
) {
  const proposal = replyOnly
    ? replyingRound(host).proposal
    : host.propose(host.patch());
  if (!replyOnly)
    host.remote.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  host.forge.pulls.push({
    number: 41,
    title: "Work",
    body: "",
    draft: true,
    head: BRANCH,
    base,
  });
  const workId = "pull:github.com:12345:41";
  return host.request(
    { ...proposal, workId },
    {
      workId,
      baseBranch: base,
      round: {
        prNumber: 41,
        branch: BRANCH,
        comparisonBaseSha: host.remote.show("rev-parse", base),
      },
    },
  );
}

const dashboard: NonNullable<Parameters<PublisherScratch["start"]>[0]> = {
  settings: { dashboardApproval: true },
  dashboardDecision(prepared) {
    if (!prepared.preview) return undefined;
    return {
      kind: "work.publication.approved",
      v: 1,
      id: "approved",
      payload: {
        workId: prepared.workId,
        attempt: prepared.attempt,
        approvalId: prepared.id,
        digest: prepared.preview.digest,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
      },
    };
  },
};

test("a dashboard round recognizes its own push after a lost reply", async () => {
  await using host = publisherScratch();
  const request = dashboardRound(host);
  host.effects.killAfter = "git.push";
  await expect(host.start(dashboard).publish(request)).rejects.toThrow(Killed);
  host.effects.killAfter = undefined;
  expect(await host.start(dashboard).publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

test("a dashboard round publishes when the base advances during effect admission", async () => {
  await using host = publisherScratch();
  const request = dashboardRound(host);
  host.effects.beforeHandOver = () => {
    host.remote.commit("MORE.md", "The base moved.\n");
    host.remote.git("push", "--quiet", "origin", "main");
  };
  expect(await host.start(dashboard).publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

test("a reply-only approval refuses a head that moves after consumption", async () => {
  await using host = publisherScratch();
  const request = dashboardRound(host, { replyOnly: true });
  host.forge.reviewThread = "thread-1";
  host.effects.beforeHandOver = () => {
    host.remote.commit("MORE.md", "The head moved.\n");
    host.remote.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  };
  expect(await host.start(dashboard).publish(request)).toMatchObject({
    state: "failed",
  });
  expect(host.forge.threadReplies).toEqual([]);
  expect(host.reports.at(-1)).toMatchObject({ roundComparisonMoved: true });
});

test("a dashboard round reads protection from its own comparison base", async () => {
  await using host = publisherScratch();
  const config = ".config/jig.yaml";
  mkdirSync(join(host.root, "clone", ".config"));
  host.remote.commit(
    config,
    "pull_requests: { publish: { protected_paths: [] } }\n",
  );
  host.remote.git("push", "--quiet", "origin", "main");
  host.remote.git("switch", "--quiet", "-c", "managed");
  const comparison = host.remote.commit(
    config,
    "pull_requests: { publish: { protected_paths: [README.md] } }\n",
  );
  host.remote.git("push", "--quiet", "origin", "managed");
  host.remote.git("checkout", "--quiet", "--detach", host.remote.baseSha);
  const request = dashboardRound(host, { base: "managed" });
  expect(await host.start(dashboard).publish(request)).toEqual(published);
  expect(host.reports[0]).toMatchObject({
    publicationPreview: {
      protectedFiles: ["README.md"],
      round: { baseBranch: "managed", baseSha: comparison },
    },
  });
  const sharedCopy = gitRepository(
    join(host.root, "policy.git"),
    REPO,
    host.settings(),
    () => TOKEN,
  );
  await sharedCopy.prepare("managed", comparison, "Managed base moved");
  await sharedCopy.prepare(
    "main",
    host.remote.show("rev-parse", "main"),
    "Default base moved",
  );
  expect(await sharedCopy.publicationPolicy(comparison)).toContain(
    "[README.md]",
  );
});

test("a dashboard round refuses a base rewrite before preparing its preview", async () => {
  await using host = publisherScratch();
  host.remote.commit("MORE.md", "The base before the rewrite.\n");
  host.remote.git("push", "--quiet", "origin", "main");
  host.remote.git("checkout", "--quiet", "--detach", host.remote.baseSha);
  const request = dashboardRound(host);
  host.remote.git("push", "--quiet", "--force", "origin", "HEAD:main");
  expect(await host.start(dashboard).publish(request)).toMatchObject({
    state: "failed",
  });
  expect(host.reports).toEqual([
    expect.objectContaining({
      resultKind: "terminal",
      roundComparisonMoved: true,
    }),
  ]);
  expect(host.effects.handOvers).toEqual([]);
});

test("a push that git sent twice, because its answer was lost, counts once", async () => {
  await using host = publisherScratch();
  host.receivesTwice();
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
});

test("GitHub's refusal of the pull request goes to a person", async () => {
  await using host = publisherScratch();
  host.forge.failing.push(422);
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual({
    state: "person",
    reason: `Opening the pull request of ${BRANCH} was refused: GitHub answered 422`,
  });
  expect(host.reports.at(-1)).toMatchObject({ outcome: "refused" });
});

type Case = [
  string,
  "failed" | "person",
  (host: PublisherScratch) => {
    proposal?: Proposal;
    claim?: Partial<PublicationClaim>;
    settings?: object;
  },
];

const cases: Case[] = [
  [
    "a repository the owner did not name",
    "person",
    () => ({ settings: { repositories: ["sample/other"] } }),
  ],
  [
    "a repository that now has another name",
    "person",
    ({ forge }) => {
      forge.name = "Sample/Renamed";
      return {};
    },
  ],
  [
    "a branch that is the default branch",
    "person",
    ({ forge }) => {
      forge.defaultBranch = BRANCH;
      return {};
    },
  ],
  [
    "a base commit the default branch does not contain",
    "person",
    ({ remote }) => {
      const baseSha = remote.commit("other.md", "elsewhere\n");
      remote.git("push", "--quiet", "origin", "HEAD:refs/heads/side");
      remote.git("fetch", "--quiet", "origin");
      return { claim: { baseSha } };
    },
  ],
  [
    "a proposal of another attempt",
    "failed",
    (host) => ({
      proposal: { ...host.propose(host.patch()), attempt: 2 },
    }),
  ],
  [
    "a patch that changed after it was measured",
    "failed",
    (host) => {
      const proposal = host.propose(host.patch());
      const other = host.patch().replace("+two", "+six");
      writeFileSync(join(host.files, "change.patch"), other);
      return { proposal };
    },
  ],
  [
    "a patch the proposal does not name",
    "failed",
    (host) => ({
      proposal: {
        ...host.propose(host.patch()),
        patchDigest: digestOf("another"),
      },
    }),
  ],
  [
    "a patch that does not apply",
    "failed",
    (host) => ({
      proposal: host.propose(host.patch().replace("-one", "-nine")),
    }),
  ],
  [
    "a title of two lines",
    "failed",
    (host) => ({
      proposal: host.propose(host.patch(), { title: "One\nTwo" }),
    }),
  ],
];

test.each(cases)("%s is refused before any push", async (_name, state, set) => {
  await using host = publisherScratch();
  const { proposal, claim, settings } = set(host);
  const side = host.remote.branches();
  const ended = await host
    .start({ settings: { approval: false, ...settings } })
    .publish(host.request(proposal ?? host.propose(host.patch()), claim ?? {}));
  expect(ended).toMatchObject({ state });
  expect(host.remote.branches()).toEqual(side);
  expect(host.forge.pulls).toEqual([]);
  expect(host.effects.effects).toEqual([]);
  expect(host.reports).toMatchObject([
    {
      resultKind: "terminal",
      outcome: state === "failed" ? "failed" : "refused",
    },
  ]);
});

test("a passing refusal is asked again, and changed evidence ends with a person", async () => {
  await using host = publisherScratch();
  host.effects.refusals.push("hub-unreachable", "stale-revision");
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual(published);

  await using changed = publisherScratch();
  changed.effects.refusals.push(...Array(30).fill("stale-revision"));
  expect(
    await changed
      .start(trusting)
      .publish(changed.request(changed.propose(changed.patch()))),
  ).toEqual({
    state: "person",
    reason: "The issue changed while the attempt worked on it",
  });
  nothingPublished(changed);
});

test("an effect that the hub never heard of is asked for again", async () => {
  await using host = publisherScratch();
  host.effects.unheard.push("reserving", "never-consumed");
  host.effects.refusals.push("never-reserved", "never-handed-over");
  host.onWait(() => expect(waitsFor(host)).toMatchObject({ for: "hub" }));
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
});

/** What the owner's command says a proposal waits for. */
const waitsFor = (host: PublisherScratch) =>
  JSON.parse(host.cli("proposals").stdout || "{}").waiting;

test("a held attempt waits as long as it takes, also between push and pull request", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  const pushes = () => host.effects.handOvers.length;
  let holds = 0;
  host.blockedBy(() => {
    // Held before the push, and again once the branch is there.
    const isHeld = holds < (pushes() === 0 ? 60 : 120);
    if (isHeld) holds += 1;
    return isHeld ? "hold" : undefined;
  });
  host.onWait((count) => {
    if (count === 30 || count === 90)
      expect(waitsFor(host)).toMatchObject({ for: "release" });
    expect(pushes()).toBe(holds <= 60 ? 0 : 1);
  });
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(holds).toBe(120);
  expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
});

test.each([401, 403, 404, 503])(
  "a forge that answers %d is asked again, and nothing was handed over meanwhile",
  async (status) => {
    await using host = publisherScratch();
    const request = host.request(host.propose(host.patch()));
    host.forge.unread.push(...Array(12).fill(status));
    const times: number[] = [];
    host.onWait((_count, nowMs) => {
      expect(host.effects.handOvers).toEqual(["git.push"]);
      expect(waitsFor(host)).toMatchObject({
        for: "forge",
        reason: expect.stringContaining(String(status)),
      });
      times.push(nowMs);
    });
    expect(await host.start(trusting).publish(request)).toEqual(published);
    const pauses = times.slice(1).map((ms, at) => ms - (times[at] ?? 0));
    expect(pauses.slice(0, 3)).toEqual([10_000, 20_000, 40_000]);
    expect(pauses.at(-1)).toBe(300_000);
  },
);

test("a token that cannot be used is waited for until its owner mends it", async () => {
  await using host = publisherScratch();
  host.openToken();
  host.onWait((count) => {
    nothingPublished(host);
    if (count === 3) host.closeToken();
  });
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual(published);
});

test("a token about to end starts no effect, and the renewed one goes on by itself", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  const endsIn = (seconds: number) =>
    writeFileSync(
      host.tokenFile,
      `${TOKEN}\n${Temporal.Now.instant().add({ seconds })}\n`,
    );
  // One that has ended asks GitHub nothing. One that could end on the way to
  // the remote may still read, and hands nothing over.
  endsIn(-1);
  let waits = 0;
  host.onWait((count) => {
    waits = count;
    nothingPublished(host);
    if (count <= 20) expect(host.forge.requests).toEqual([]);
    else
      expect(waitsFor(host)).toMatchObject({
        for: "forge",
        reason: expect.stringMatching(
          /^The forge token ends at 20.*renewed it$/,
        ),
      });
    if (count === 20) endsIn(50);
    if (count === 40) endsIn(3_600);
  });
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(waits).toBe(40);
  expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
});

test("a wait for a renewed token looks at the destination again", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  const reads = () =>
    host.forge.requests.filter(
      ({ method, path }) => method === "GET" && path.endsWith("/pulls"),
    ).length;
  // The pull request's first look meets an outage, and then the token is short.
  host.forge.unread.push(502);
  const seen: number[] = [];
  host.onWait((count) => {
    seen.push(reads());
    if (count === 1)
      writeFileSync(
        host.tokenFile,
        `${TOKEN}\n${Temporal.Now.instant().add({ seconds: 50 })}\n`,
      );
    if (count === 4) writeFileSync(host.tokenFile, `${TOKEN}\n`);
  });
  expect(await host.start(trusting).publish(request)).toEqual(published);
  const [first = 0] = seen;
  expect(seen.slice(1, 4)).toEqual([first + 1, first + 2, first + 3]);
});

test("a token that runs short while the ledger admits a write is waited for, and the destination read again", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  let readsWhenShort: number | undefined;
  host.effects.beforeHandOver = () => {
    if (host.effects.handOvers.length !== 1 || readsWhenShort !== undefined)
      return;
    readsWhenShort = host.forge.requests.length;
    const end = Temporal.Now.instant().add({ seconds: 50 });
    writeFileSync(host.tokenFile, `${TOKEN}\n${end}\n`);
  };
  host.onWait((count) => {
    expect(host.effects.handOvers).toEqual(["git.push"]);
    if (count === 2) writeFileSync(host.tokenFile, `${TOKEN}\n`);
  });
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
  const after = host.forge.requests
    .slice(readsWhenShort)
    .map(({ method, path }) => `${method} ${path.split("/").at(-1)}`);
  const looks = after.slice(0, after.indexOf("POST pulls"));
  // The hand-over reads once itself; each wait for the token read before it.
  expect(looks.filter((one) => one === "GET pulls").length).toBeGreaterThan(1);
});

test("an attempt that ended for its host leaves no proposal to approve", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  host.onWait(() => host.stop.abort());
  const publisher = host.start();
  expect(await publisher.publish(request)).toBeUndefined();
  const { id } = JSON.parse(host.cli("proposals").stdout);
  publisher.over(request.claim);
  expect(host.cli("proposals").stdout).toBe("");
  expect(host.cli("approve", id).stderr).toStartWith("not-found:");
});

test("the token goes to the remote alone, and to no address it redirects to", async () => {
  await using host = publisherScratch();
  const seen: string[] = [];
  await using other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push(`other ${request.headers.get("authorization")}`);
      return new Response(null, { status: 404 });
    },
  });
  await using remote = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push(`remote ${request.headers.get("authorization")}`);
      const { pathname, search } = new URL(request.url);
      return Response.redirect(
        `http://127.0.0.1:${other.port}${pathname}${search}`,
        302,
      );
    },
  });
  const { committer, forge } = host.settings();
  const repository = gitRepository(
    join(host.root, "copy"),
    REPO,
    {
      committer,
      forge: { ...forge, git: `http://127.0.0.1:${remote.port}` },
    },
    () => TOKEN,
  );
  await expect(repository.prepare("main", host.remote.baseSha)).rejects.toThrow(
    "could not be fetched",
  );
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  expect(seen).toEqual([`remote Basic ${basic}`]);
});

test("the hub records the proposal and the end that the publisher reports", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { client, signer } = await claimedWork(hub, scratch);
  const toHub = hubResults(client, signer);
  await using host = publisherScratch();
  const started = host.start({
    ...trusting,
    report: async (result) => {
      await toHub(result);
      host.reports.push(result);
    },
  });
  const executionMeta = {
    place: "process",
    procedure: "do-item",
    model: "example-model",
    exitCode: 0,
    durationMs: 42,
  };
  const request = {
    ...host.request(host.propose(host.patch())),
    executionMeta,
  };
  expect(await started.publish(request)).toEqual(published);
  using db = new Database(hub.config.databasePath, { readonly: true });
  expect(db.query("SELECT terminal, patch_digest FROM attempt").all()).toEqual([
    { terminal: "completed", patch_digest: digestOf(host.patch()) },
  ]);
  expect(host.reports[0]).toMatchObject({
    resultKind: "proposal",
    executionMeta,
  });
  expect(host.reports[1]).toMatchObject({
    resultKind: "terminal",
    executionMeta,
  });
  expect(
    db
      .query(
        "SELECT json_extract(details, '$.execution.place') AS place FROM observation WHERE json_extract(details, '$.resultKind')='proposal'",
      )
      .get(),
  ).toEqual({ place: "process" });
  expect(
    db
      .query(
        "SELECT json_extract(details, '$.execution.durationMs') AS durationMs FROM observation WHERE json_extract(details, '$.resultKind')='terminal'",
      )
      .get(),
  ).toEqual({ durationMs: 42 });
});

type Payload = WorkResultRequest["payload"];

const MEASURED: Measured = {
  usage: {
    inputTokens: 40,
    outputTokens: 9,
    cachedInputTokens: 60,
    modelCalls: 3,
    turns: 2,
    tokenBreakdown: [
      {
        provider: "openai",
        model: "real-model",
        stage: "pickup.execute",
        inputTokens: 40,
        outputTokens: 9,
        cacheReadTokens: 60,
        startedAtMs: 1_000,
        endedAtMs: 2_000,
      },
    ],
  },
  runEvidence: {
    runId: "run:lease",
    stage: "pickup.execute",
    coverage: "complete",
    billingClass: "unknown",
    includesChildren: true,
  },
};

/** What the Hub keeps of an attempt's tokens, and what it counts of them. */
const tokensAt = (databasePath: string) => {
  using db = new Database(databasePath, { readonly: true });
  return {
    lines: db.query("SELECT input_tokens AS input FROM token_line").all(),
    runs: db
      .query("SELECT run_id FROM observation WHERE run_id IS NOT NULL")
      .values()
      .flat(),
    details: db
      .query(
        "SELECT json_extract(details,'$.usage.modelCalls') AS calls, json_extract(details,'$.usage.turns') AS turns FROM observation WHERE json_extract(details,'$.usage') IS NOT NULL",
      )
      .all(),
  };
};

test("an attempt that reports its usage with its proposal and its end names one run", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { client, signer } = await claimedWork(hub, scratch);
  const toHub = hubResults(client, signer);
  await using host = publisherScratch();
  const started = host.start({
    ...trusting,
    report: async (result) => {
      await toHub(result);
      // The same report again, as after a lost answer.
      await toHub(result);
      host.reports.push(result);
    },
  });
  const request = {
    ...host.request(host.propose(host.patch())),
    measured: MEASURED,
  };
  expect(await started.publish(request)).toEqual(published);
  expect(host.reports).toMatchObject([
    { resultKind: "proposal", ...MEASURED },
    { resultKind: "terminal", ...MEASURED },
  ]);
  const { lines, runs, details } = tokensAt(hub.config.databasePath);
  // One row for each report, of one run: the Hub's totals count a run once.
  expect(lines).toEqual([{ input: 40 }, { input: 40 }]);
  expect(runs).toEqual(["run:lease", "run:lease"]);
  expect(details).toContainEqual({ calls: 3, turns: 2 });
});

test("an attempt that ended without a report is measured, and its end stays", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { client, signer } = await claimedWork(hub, scratch);
  const grant = {
    workId: WORK,
    attempt: 1,
    leaseId: LEASE,
    evidenceRevision: 1,
  } as Grant;
  const release: LeaseReleaseRequest = {
    kind: "lease.release",
    v: 1,
    id: "release",
    payload: {
      workId: WORK,
      attempt: 1,
      leaseId: LEASE,
      idempotencyKey: "release",
      reason: "stopped",
    },
  };
  await client.signed(
    "/v1/lease/release",
    release,
    signer(),
    isLeaseReleaseReply,
  );
  const terminal = () => {
    using db = new Database(hub.config.databasePath, { readonly: true });
    return db.query("SELECT terminal FROM attempt").values();
  };
  const before = terminal();
  expect(before).toEqual([["released:stopped"]]);
  const toHub = hubResults(client, signer);
  await toHub(measuredResult(grant, MEASURED));
  await toHub(measuredResult(grant, MEASURED));
  expect(terminal()).toEqual(before);
  expect(tokensAt(hub.config.databasePath)).toEqual({
    lines: [{ input: 40 }],
    runs: ["run:lease"],
    details: [{ calls: 3, turns: 2 }],
  });
});

test("a Hub that does not know the newer parts of a report gets it without them", async () => {
  const known: string[][] = [];
  const refusing = (accepts: (payload: Payload) => boolean) =>
    hubResults(
      {
        signed: async (_path: string, { payload }: { payload: Payload }) => {
          const { usage = {} } = payload;
          known.push([...Object.keys(payload), ...Object.keys(usage)]);
          if (!accepts(payload))
            throw new HubRefusal("invalid-request", "Unknown property");
          return {};
        },
      } as unknown as HubClient,
      () => ({}) as HostSigner,
    );
  const report = {
    ...measuredResult(
      {
        workId: WORK,
        attempt: 1,
        leaseId: LEASE,
        evidenceRevision: 1,
      } as Grant,
      MEASURED,
    ),
    executionMeta: { place: "process", procedure: "do-item", model: "m" },
  } as Payload;
  const hasCounts = ({ usage }: Payload) => usage?.modelCalls !== undefined;
  // One release back, only the counts are new; two back, also the place.
  await refusing((payload) => !hasCounts(payload))(report);
  expect(known).toHaveLength(2);
  expect(known[1]).toContain("executionMeta");
  expect(known[1]).toContain("tokenBreakdown");
  known.length = 0;
  await refusing((each) => !hasCounts(each) && !each.executionMeta)(report);
  expect(known).toHaveLength(3);
  expect(known[2]).toContain("tokenBreakdown");
  expect(known[2]).not.toContain("turns");
});

test("an operator-resolved push gives publication recovery no authority", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  host.onWait(() => {
    const { id } = JSON.parse(host.cli("proposals").stdout);
    expectSpawnExit(host.cli("approve", id), 0);
  });
  host.effects.killAfter = "git.push";
  await expect(host.start().publish(request)).rejects.toThrow(Killed);
  const target = host.effects.effects[0];
  assert(target?.effectKind === "git.push");
  const { workId, attempt, leaseId, evidenceRevision } = request.claim;
  const effect = { ...target, workId, attempt };
  host.onWait(() => {
    throw new Error("Recovery waited for a decided push");
  });
  expect(
    await host.start().resume(
      request,
      () => [
        {
          tryId: 1,
          slot: "git.push",
          incarnation: "previous",
          request: {
            ...effect,
            leaseId,
            expectedEvidenceRevision: evidenceRevision,
            grantRevision: 1,
            effectDigest: effectDigest(effect),
            idempotencyKey: "push",
          },
          reservationId: "reservation",
          invocationId: "invocation",
          step: "uncertain",
          proof: null,
          started: null,
          code: DECIDED,
          place: null,
          reported: true,
        },
      ],
      async () => undefined,
    ),
  ).toMatchObject({ state: "person" });
  expect(host.forge.pulls).toEqual([]);
});
