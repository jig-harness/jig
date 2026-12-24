// Scope: authoritative Linear data that the post-merge closing guard reads.
import { expect, test } from "bun:test";
import { linearClient } from "../../packages/dispatcher/src/publisher/linear.ts";
import { owedStep } from "../../plugin/shared/operator-steps.ts";
import {
  LINEAR_WRITE_KEY_A,
  makeLinearIssue,
  ORG_A,
  startStandInLinearServer,
  TEAM_A,
} from "./hub-linear-e2e-fixture.ts";

test("Linear settlement reads the full description and treats a partial label list as owing", async () => {
  await using linear = startStandInLinearServer();
  const body =
    "x".repeat(33_000) + "\n\n## Manual steps\n\n- [ ] Rotate the key";
  const issue = makeLinearIssue("lin-123", { description: body });
  linear.issues.set(issue.id, issue);
  const client = linearClient(ORG_A, linear.url, () => LINEAR_WRITE_KEY_A);
  const described = await client.isClosed(TEAM_A, issue.id);
  expect(described.body).toBe(body);
  expect(owedStep(described, "manual-ops")?.steps).toEqual(["Rotate the key"]);

  issue.description = "";
  issue.labels = [
    ...Array.from({ length: 64 }, (_, at) => `another-${at}`),
    "manual-ops",
  ];
  const partial = await client.isClosed(TEAM_A, issue.id);
  expect(partial.labels).toHaveLength(64);
  expect(owedStep(partial, "manual-ops")?.why).toContain("all its labels");
});

test("Linear settlement treats a description it did not get as owing, and null as empty", async () => {
  await using linear = startStandInLinearServer();
  const issue = makeLinearIssue("lin-124", { labels: [] });
  linear.issues.set(issue.id, issue);
  const client = linearClient(ORG_A, linear.url, () => LINEAR_WRITE_KEY_A);
  const shown = issue as { description: unknown };

  shown.description = undefined;
  const unread = await client.isClosed(TEAM_A, issue.id);
  expect(unread.bodyIncomplete).toBe(true);
  expect(owedStep(unread, "manual-ops")?.why).toContain("its description");

  shown.description = null;
  const empty = await client.isClosed(TEAM_A, issue.id);
  expect(empty.bodyIncomplete).toBe(false);
  expect(owedStep(empty, "manual-ops")).toBeUndefined();
});

test("observing an applied parking move shows its target and that the issue is open", async () => {
  await using linear = startStandInLinearServer();
  const issue = makeLinearIssue("lin-123");
  linear.issues.set(issue.id, issue);
  const target = "In Progress";
  const client = linearClient(ORG_A, linear.url, () => LINEAR_WRITE_KEY_A);
  await client.applyState(TEAM_A, issue.id, target);
  expect(await client.isClosed(TEAM_A, issue.id, target)).toMatchObject({
    inTargetState: true,
    isClosed: false,
  });
});
