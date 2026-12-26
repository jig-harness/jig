// Scope: which form of the evidence a harness gets, and that Jig's own words
// are in no comment of either.
import { expect, test } from "bun:test";
import { evidenceFor } from "./author-trust.ts";
import type { Evidence } from "./workspace.ts";

const comment = { author: "someone", body: "Change it.", createdAtMs: 1 };
const thread = { threadId: "thread-1", threadRevision: 1, resolved: false };
const followup = { mergeSha: "a".repeat(40), owedArms: ["tracker"] };
const tracker = {
  sourceInstanceId: "sample/widgets",
  itemId: "12",
  state: "open",
  labels: [],
};
const evidence: Evidence = {
  tracker: { ...tracker, comments: [{ ...comment, authorTrust: "app" }] },
  threads: [
    {
      ...thread,
      rawPath: "src/[name].ts",
      isSummary: true,
      comments: [{ ...comment, authorTrust: "outside", clipped: true }],
    },
  ],
  followup: { ...followup, alreadyFiled: [{ issueNumber: 7, title: "Rest" }] },
};
const older: Evidence = {
  tracker: { ...tracker, comments: [comment] },
  threads: [{ ...thread, comments: [comment] }],
  followup,
};
const never = new AbortController().signal;
const release = {
  program: "/harness",
  manifestDigest: "sha256:1",
  packageDigest: "sha256:2",
};

test("a harness of an older release gets the evidence without the new fields", async () => {
  const fitted = evidenceFor(release, async () => false)();
  expect(await fitted(evidence, never)).toEqual(older);
});

test("a harness that takes the levels is asked once", async () => {
  const asked: string[] = [];
  const fitting = evidenceFor(release, async (_, feature) => {
    asked.push(feature);
    return true;
  });
  expect(await fitting()(evidence, never)).toEqual(evidence);
  expect(await fitting()(evidence, never)).toEqual(evidence);
  expect(asked).toEqual(["authorTrust"]);
});

test("an attempt that ends stops the question to the harness", async () => {
  const { signal } = new AbortController();
  const endings: (AbortSignal | undefined)[] = [];
  const fitted = evidenceFor(release, async (_, __, ending) => {
    endings.push(ending);
    return undefined;
  })();
  await fitted(evidence, signal);
  expect(endings).toEqual([signal]);
});

test("a harness that could not say is asked again for the next attempt, and evidence without the fields asks nothing", async () => {
  const answers = [undefined, true];
  const fitting = evidenceFor(release, async () => answers.shift());
  expect(await fitting()(older, never)).toEqual(older);
  expect(answers).toHaveLength(2);
  expect(await fitting()(evidence, never)).toEqual(older);
  expect(await fitting()(evidence, never)).toEqual(evidence);
});

test("an attempt keeps the form of its first evidence when the harness answers late", async () => {
  const answers = [undefined, true];
  const fitting = evidenceFor(release, async () => answers.shift());
  const [first, second] = [fitting(), fitting()];
  expect(await first(evidence, never)).toEqual(older);
  // Another attempt learns the answer meanwhile.
  expect(await second(evidence, never)).toEqual(evidence);
  expect(await first(evidence, never)).toEqual(older);
  // The first read may have nothing to leave out. The answer still counts then.
  const third = fitting();
  expect(await third(older, never)).toEqual(older);
  expect(await third(evidence, never)).toEqual(evidence);
});
