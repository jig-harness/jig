// Scope: closing links in a pickup draft on its way to GitHub, and the line
// that says the issue's description changed after the claim.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotBody } from "../../packages/dispatcher/src/host/issue.ts";
import { pickupText } from "../../packages/dispatcher/src/publisher/description-notice.ts";
import type { PublisherSettings } from "../../packages/dispatcher/src/publisher/settings.ts";
import {
  LINEAR_WRITE_KEY_A,
  makeLinearIssue,
  ORG_A,
  startStandInLinearServer,
  TEAM_A,
} from "./hub-linear-e2e-fixture.ts";
import { publisherScratch, REPO } from "./publisher-fixture.ts";

const trusting = { settings: { approval: false } };
const published = { state: "published", pullRequest: 41 } as const;

const issue = (labels: string[] = []) => ({
  number: 7,
  state: "open" as const,
  title: "Keep it open",
  body: "",
  created_at: "2026-12-20T00:00:00Z",
  updated_at: "2026-12-20T00:00:00Z",
  labels: labels.map((name) => ({ name })),
});

test("a draft can reference its GitHub issue without closing it at merge while a step is owed", async () => {
  await using host = publisherScratch();
  host.forge.issues.push(issue(["manual-ops"]));
  const body = `Fixes #7, resolves ${REPO}#7, and closes #70.`;
  const request = host.request(host.propose(host.patch(), { body }));
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.forge.pulls[0]?.body).toStartWith(
    `Refs #7, Refs ${REPO}#7, and closes #70.\n`,
  );
});

test("a clean issue keeps its closing link", async () => {
  await using host = publisherScratch();
  host.forge.issues.push(issue());
  const request = host.request(
    host.propose(host.patch(), { body: "Closes #7" }),
  );
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.forge.pulls[0]?.body).toStartWith("Closes #7\n");
});

test("a configured operator check runs after merge, so the draft uses a reference", async () => {
  await using host = publisherScratch();
  host.remote.commit(
    ".config/jig.yaml",
    "plan_epic: { ops_check_command: [bun, ops.ts] }\n",
  );
  host.remote.git("push", "--quiet", "origin", "main");
  host.forge.issues.push(issue());
  const request = host.request(
    host.propose(host.patch(), { body: "Closes #7" }),
  );
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.forge.pulls[0]?.body).toStartWith("Refs #7\n");
});

test("an operator step added after preparation prevents handing over the closing draft", async () => {
  await using host = publisherScratch();
  const shown = issue();
  host.forge.issues.push(shown);
  host.effects.beforeHandOver = () => {
    if (host.effects.handOvers.includes("git.push"))
      shown.labels.push({ name: "manual-ops" });
  };
  const request = host.request(
    host.propose(host.patch(), { body: "Closes #7" }),
  );
  expect(await host.start(trusting).publish(request)).toMatchObject({
    state: "person",
    reason: expect.stringContaining("may still owe operator steps"),
  });
  expect(host.forge.pulls).toEqual([]);
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

const CHANGED =
  "> The issue's description changed after this attempt claimed it.\n\n";

/** Publish a draft whose issue said `before` at the claim and says `now`. */
async function draftFor(
  host: ReturnType<typeof publisherScratch>,
  before: string | undefined,
  now: string | null,
) {
  host.forge.issues.push({ ...issue(), body: now as string });
  const request = {
    ...host.request(host.propose(host.patch(), { body: "Closes #7" })),
    ...(before === undefined ? {} : { description: before }),
  };
  const publisher = host.start(trusting);
  expect(await publisher.publish(request)).toEqual(published);
  // Asked again after a crash, it opens no second draft.
  expect(await publisher.publish(request)).toEqual(published);
  expect(host.forge.pulls).toHaveLength(1);
  return host.forge.pulls[0]?.body;
}

test.each([
  ["another text", "Do one thing.", "Do another thing: a secret plan."],
  ["a first text", "", "Do one thing."],
  ["no text any more", "Do one thing.", null],
] as const)(
  "a draft says once that its issue has %s since the claim, and nothing of it",
  async (_, before, now) => {
    await using host = publisherScratch();
    const body = await draftFor(host, before, now);
    expect(body).toStartWith(`${CHANGED}Closes #7\n`);
    expect(body?.split("description changed")).toHaveLength(2);
    expect(body).not.toContain("thing");
  },
);

test.each([
  ["the same text", "Do one thing.", "Do one thing."],
  ["no text, as before", "", null],
  ["a text that its host never read", undefined, "Do one thing."],
  [
    "the same text beyond what an agent is shown",
    snapshotBody("long ".repeat(10_000)),
    "long ".repeat(10_000),
  ],
] as const)("a draft whose issue has %s gets no notice", async (...said) => {
  await using host = publisherScratch();
  const [, before, now] = said;
  expect(await draftFor(host, before, now)).toStartWith("Closes #7\n");
});

test("an issue that GitHub does not show keeps no draft waiting", async () => {
  await using host = publisherScratch();
  const request = {
    ...host.request(host.propose(host.patch(), { body: "Done." })),
    description: "Do one thing.",
  };
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.forge.pulls[0]?.body).toStartWith("Done.\n");
});

test.each([
  ["a request limit", { status: 429, headers: { "retry-after": "1" } }],
  ["a fault of GitHub", { status: 503, message: "Unavailable" }],
  ["a token that expired", { status: 401, message: "Bad credentials" }],
] as const)(
  "%s on the issue's read delays the notice and does not lose it",
  async (_, refusal) => {
    await using host = publisherScratch();
    host.forge.throttled.push({
      method: "GET",
      path: /\/issues\/7$/,
      ...refusal,
    });
    expect(await draftFor(host, "Do one thing.", "Do another.")).toStartWith(
      CHANGED,
    );
    expect(host.forge.throttled).toEqual([]);
  },
);

test("a Linear issue's draft says that its description changed, beside its key", async () => {
  await using linear = startStandInLinearServer();
  const work = makeLinearIssue("lin-7", {
    identifier: "ENG-7",
    description: "Do one thing.",
  });
  linear.issues.set(work.id, work);
  const directory = mkdtempSync(join(tmpdir(), "jig-description-"));
  try {
    const tokenFile = join(directory, "linear.token");
    writeFileSync(tokenFile, LINEAR_WRITE_KEY_A, { mode: 0o600 });
    const settings = {
      linear: {
        [ORG_A]: {
          tokenFile,
          endpoint: linear.url,
          teams: { [TEAM_A]: { repositories: [REPO] } },
        },
      },
    } as unknown as PublisherSettings;
    const text = () =>
      pickupText(
        settings,
        {
          claim: {
            workId: `issue:${ORG_A}:${TEAM_A}:${work.id}`,
            attempt: 1,
            leaseId: "1".repeat(32),
            evidenceRevision: 1,
            authorityGeneration: 1,
            repo: REPO,
            baseSha: "a".repeat(40),
          },
          description: "Do one thing.",
          signal: AbortSignal.timeout(20_000),
        },
        { title: "Do it", body: "Done." },
      );
    const { title, body } = await text();
    expect(title).toContain("ENG-7");
    expect(body).toBe("Done.");
    work.description = "Do another.";
    expect(await text()).toEqual({ title, body: `${CHANGED}Done.` });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
