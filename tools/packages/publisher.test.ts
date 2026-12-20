// Scope: the host's publisher: one branch and one draft pull request for an
// attempt, in the claimed repository only, after the owner approved it, and
// never a second one, whenever the program ends.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";
import {
  digestOf,
  type Proposal,
  type PublicationClaim,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import {
  parseSettings,
  readSettings,
} from "../../packages/dispatcher/src/publisher/settings.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import { claimedWork, repositories } from "./hub-work-result-fixture.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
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
      body: "It says two now.",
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
      patchDigest: proposal.patchDigest,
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
  expect(host.remote.branches()).toEqual(["main"]);
  expect(host.forge.pulls).toEqual([]);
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

test("a pull request whose answer was lost is found, not opened again", async () => {
  await using host = publisherScratch();
  host.forge.loseAnswer = true;
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(host.patch()))),
  ).toEqual(published);
  expect(host.effects.proofOf("forge.write")).toMatchObject(shownPull(host));
  expect(host.forge.pulls).toHaveLength(1);
});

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
function replyingRound(host: ReturnType<typeof publisherScratch>) {
  host.remote.git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  const replies = [{ threadId: "thread-1", threadRevision: 1, body: "Done." }];
  const text = JSON.stringify({ replies });
  writeFileSync(join(host.files, "replies.json"), text);
  const {
    patchDigest: _patch,
    artifacts: _files,
    ...proposal
  } = host.propose("");
  const answer = {
    ...proposal,
    artifacts: [
      {
        artifactId: "replies",
        kind: "review-reply",
        relativePath: "replies.json",
        digest: digestOf(text),
        sizeBytes: Buffer.byteLength(text),
      },
    ],
    threadOutcomes: [
      { threadId: "thread-1", threadRevision: 1, disposition: "replied" },
    ],
  } as Proposal;
  return host.request(answer, { round: { prNumber: 41, branch: BRANCH } });
}

test("a round whose reply is refused has not done its work", async () => {
  await using host = publisherScratch();
  const round = replyingRound(host);
  expect(await host.start(trusting).publish(round)).toEqual({
    state: "failed",
    reason: "1 of 1 replies were refused",
  });
  expect(host.effects.handOvers).toEqual(["forge.write"]);
});

const BOTH = { "README.md": "two and three\n", "NOTES.md": "new\n" };

test("a conflict round pushes one merge of both commits, and shows what it changed", async () => {
  await using host = publisherScratch();
  const { head, base, resolved, claim } = host.conflict();
  const patch = resolved({ ...BOTH, "NOTES.md": "newer\n" });
  let shown: { id: string; inspect: string } | undefined;
  host.onWait(() => {
    expect(host.remote.show("rev-parse", BRANCH)).toBe(head);
    const listed = host.cli("proposals");
    shown = JSON.parse(listed.stdout);
    expect(shown).toMatchObject({
      title: "Merge main into #41 (round 1)",
      body: "Changed one line",
      files: [
        { change: "M", path: "NOTES.md", merge: "outside" },
        { change: "M", path: "README.md", merge: "conflict" },
      ],
    });
    assert(shown);
    // What Git would have done by itself is not what a person has to look at.
    const { stdout } = Bun.spawnSync(["sh", "-c", shown.inspect]);
    expect(stdout.toString()).toContain("\n-new\n+newer\n");
    expect(stdout.toString()).toContain("+two and three");
    expectSpawnExit(host.cli("approve", shown.id), 0);
  });
  expect(
    await host.start().publish(host.request(host.propose(patch), claim)),
  ).toEqual(published);
  expect(host.remote.show("show", "-s", "--format=%P", BRANCH)).toBe(
    `${head} ${base}`,
  );
  expect(host.remote.show("show", `${BRANCH}:README.md`)).toBe("two and three");
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

test.each([
  ["changes beside it", { ...BOTH, "NOTES.md": "newer\n" }, 1, 0, undefined],
  ["keeps of one side", { ...BOTH, "README.md": "three\n" }, 0, 1, "base"],
  ["resolves as asked", BOTH, 0, 0, undefined],
])(
  "a merge tells what the agent %s",
  async (_name, files, outside, whole, side) => {
    await using host = publisherScratch();
    const { resolved, claim } = host.conflict();
    const request = host.request(host.propose(resolved(files)), claim);
    let shown: { path: string; side?: string }[] = [];
    host.onWait(() => {
      const listed = JSON.parse(host.cli("proposals").stdout);
      shown = listed.files;
      expectSpawnExit(host.cli("approve", listed.id), 0);
    });
    expect(await host.start().publish(request)).toEqual(published);
    expect(shown.find(({ path }) => path === "README.md")?.side).toBe(side);
    expect(host.remote.show("show", "-s", "--format=%b", BRANCH)).toBe(
      `Files changed that had no conflict: ${outside}\nFiles in conflict that are one side's version whole: ${whole}`,
    );
  },
);

const marked = (width: number) =>
  `${"<".repeat(width)} HEAD\ntwo\n${"=".repeat(width)}\nthree\n${">".repeat(width)} main\n`;
const MARKED = marked(7);
test.each([
  [{ ...BOTH, "README.md": MARKED }, "A conflict marker is left in README.md"],
  [
    { "README.md": "two and three\n" },
    "The resolution undoes what the base branch changed in NOTES.md",
  ],
])("a resolution %j is not published", async (files, reason) => {
  await using host = publisherScratch();
  const { head, resolved, claim } = host.conflict();
  const proposal = host.propose(resolved(files));
  expect(
    await host.start(trusting).publish(host.request(proposal, claim)),
  ).toEqual({ state: "failed", reason });
  expect(host.remote.show("rev-parse", BRANCH)).toBe(head);
  expect(host.effects.handOvers).toEqual([]);
});

test.each([
  ["that a side has on purpose is none left", MARKED, published],
  [
    "that is there once more than before is left",
    `${MARKED}${MARKED}`,
    {
      state: "failed",
      reason: "A conflict marker is left in SAMPLE.md",
    } as const,
  ],
])("a conflict marker %s", async (_name, sample, ended) => {
  await using host = publisherScratch();
  host.remote.commit("SAMPLE.md", MARKED);
  const { resolved, claim } = host.conflict();
  const patch = resolved({ ...BOTH, "SAMPLE.md": sample });
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(patch), claim)),
  ).toEqual(ended);
});

test("a conflict marker has the width that the repository gives it", async () => {
  await using host = publisherScratch();
  host.remote.commit(".gitattributes", "README.md conflict-marker-size=9\n");
  const { resolved, claim } = host.conflict();
  const patch = resolved({ ...BOTH, "README.md": marked(9) });
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(patch), claim)),
  ).toEqual({
    state: "failed",
    reason: "A conflict marker is left in README.md",
  });
});

test("every path of a conflict counts as in conflict", async () => {
  await using host = publisherScratch();
  const { git, commit } = host.remote;
  commit("old/a.md", "a\n");
  const { resolved, claim } = host.conflict({
    ours: () => {
      git("mv", "old", "new");
      git("commit", "--quiet", "-m", "Rename the directory");
    },
    theirs: () => void commit("old/b.md", "b\n"),
  });
  const patch = resolved({ "README.md": "two and three\n", "old/b.md": "b\n" });
  let files: unknown;
  host.onWait(() => {
    const shown = JSON.parse(host.cli("proposals").stdout);
    files = shown.files;
    expectSpawnExit(host.cli("approve", shown.id), 0);
  });
  expect(
    await host.start().publish(host.request(host.propose(patch), claim)),
  ).toEqual(published);
  // Git itself would move the new file along to the new directory.
  expect(files).toEqual([
    { change: "M", path: "README.md", merge: "conflict" },
    { change: "D", path: "new/b.md", merge: "conflict" },
    { change: "A", path: "old/b.md", merge: "conflict", side: "base" },
  ]);
});

test("a resolution may keep the branch exactly as it is", async () => {
  await using host = publisherScratch();
  const { head, base, resolved, claim } = host.conflict({
    theirs: () => undefined,
  });
  const patch = resolved({});
  expect(patch).toBe("");
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(patch), claim)),
  ).toEqual(published);
  expect(host.remote.show("show", "-s", "--format=%P", BRANCH)).toBe(
    `${head} ${base}`,
  );
});

test.each([
  [
    "the base moves",
    (host: PublisherScratch) => {
      host.remote.commit("LATER.md", "later\n");
      host.remote.git("push", "--quiet", "origin", "main");
    },
    "The base branch moved while the round resolved its conflict",
  ],
  [
    "the branch moves",
    ({ remote }: PublisherScratch) => {
      remote.git("checkout", "--quiet", BRANCH);
      remote.commit("THEIRS.md", "theirs\n");
      remote.git("push", "--quiet", "origin", BRANCH);
    },
    "The pull request's branch moved while the round worked on it",
  ],
  [
    "the pull request goes to another branch",
    ({ forge, remote }: PublisherScratch) => {
      remote.git("push", "--quiet", "origin", "main:refs/heads/release");
      forge.pulls = forge.pulls.map((pull) => ({ ...pull, base: "release" }));
    },
    "The pull request does not go to main",
  ],
  [
    "its commit has another second parent",
    ({ state, remote }: PublisherScratch) => {
      const [found] = openPublications(join(state, "publisher")).waiting();
      const copy = new Bun.Glob("publisher/repositories/*").scanSync({
        cwd: state,
        onlyFiles: false,
      });
      for (const directory of copy)
        expectSpawnExit(
          Bun.spawnSync([
            ...["git", `--git-dir=${join(state, directory)}`, "replace"],
            ...["--graft", found?.prepared.commit ?? ""],
            ...[found?.prepared.baseSha ?? "", remote.baseSha],
          ]),
          0,
        );
    },
    "The commit does not merge the base branch into the pull request",
  ],
])("an approved merge is not pushed once %s", async (_name, change, reason) => {
  await using host = publisherScratch();
  const { resolved, claim } = host.conflict();
  const proposal = host.propose(resolved(BOTH));
  let before = "";
  host.onWait((count) => {
    if (count > 1) return;
    change(host);
    before = host.remote.show("rev-parse", BRANCH);
    const { id } = JSON.parse(host.cli("proposals").stdout);
    expectSpawnExit(host.cli("approve", id), 0);
  });
  expect(await host.start().publish(host.request(proposal, claim))).toEqual({
    state: "failed",
    reason,
  });
  expect(host.remote.show("rev-parse", BRANCH)).toBe(before);
});

test("a merge that arrived is not sent again, also when the base moved since", async () => {
  await using host = publisherScratch();
  const { resolved, claim } = host.conflict();
  const request = host.request(host.propose(resolved(BOTH)), claim);
  host.effects.killAfter = "git.push";
  await expect(host.start(trusting).publish(request)).rejects.toThrow(Killed);
  host.remote.commit("LATER.md", "later\n");
  host.remote.git("push", "--quiet", "origin", "main");
  host.effects.killAfter = undefined;
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

test("a merge that somebody pushed on top of has arrived", async () => {
  await using host = publisherScratch();
  const { resolved, claim } = host.conflict();
  const request = host.request(host.propose(resolved(BOTH)), claim);
  host.effects.killAfter = "git.push";
  await expect(host.start(trusting).publish(request)).rejects.toThrow(Killed);
  const { git, commit } = host.remote;
  git("fetch", "--quiet", "origin", BRANCH);
  git("checkout", "--quiet", "--detach", "FETCH_HEAD");
  const theirs = commit("THEIRS.md", "theirs\n");
  git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  host.effects.killAfter = undefined;
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push"]);
  expect(host.remote.show("rev-parse", BRANCH)).toBe(theirs);
});

test("Work cannot approve a round, whose replies it does not show", async () => {
  await using host = publisherScratch();
  const round = replyingRound(host);
  host.onWait(() => host.stop.abort());
  await host.start({ settings: { dashboardApproval: true } }).publish(round);
  expect(host.reports).toMatchObject([{ approvalId: expect.any(String) }]);
  expect(host.reports[0]).not.toHaveProperty("publicationPreview");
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

test("the owner's settings are read whole or not at all", async () => {
  await using host = publisherScratch();
  const good = {
    repositories: [REPO],
    tokenFile: "/private/token",
    committer: { name: "Jig", email: "jig@example.test" },
  };
  expect(parseSettings(JSON.stringify(good))).toEqual({
    resolveThreads: [],
    ...good,
    approval: true,
    forge: { api: "https://api.github.com", git: "https://github.com" },
  });
  for (const [field, changed] of Object.entries({
    field: { aproval: false },
    repositories: { repositories: ["../widgets"] },
    tokenFile: { tokenFile: "token" },
    approval: { approval: "no" },
    committer: { committer: { name: "Jig\n", email: "jig@example.test" } },
  }))
    expect(() =>
      parseSettings(JSON.stringify({ ...good, ...changed })),
    ).toThrow(`invalid ${field}`);
  const forge = (server: string | null) =>
    parseSettings(JSON.stringify({ ...good, server })).forge;
  expect(forge("https://github.example")).toEqual({
    api: "https://github.example/api/v3",
    git: "https://github.example",
  });
  for (const server of [
    null,
    "http://github.example",
    "https://name@github.example",
    "https://github.example/other",
    "file:///srv",
  ])
    expect(() => forge(server)).toThrow("invalid server");
  const file = join(host.root, "publisher.json");
  writeFileSync(file, JSON.stringify(good), { mode: 0o600 });
  expect(readSettings(file)).toMatchObject({ approval: true });
  chmodSync(file, 0o640);
  expect(() => readSettings(file)).toThrow("Only its owner");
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
  const request = host.request(host.propose(host.patch()));
  expect(await started.publish(request)).toEqual(published);
  using db = new Database(hub.config.databasePath, { readonly: true });
  expect(db.query("SELECT terminal, patch_digest FROM attempt").all()).toEqual([
    { terminal: "completed", patch_digest: request.proposal.patchDigest },
  ]);
});
