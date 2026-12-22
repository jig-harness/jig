// Scope: closing links in a pickup draft on its way to GitHub.
import { expect, test } from "bun:test";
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
