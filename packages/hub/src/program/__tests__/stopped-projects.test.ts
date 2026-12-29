// Scope: the words for a Jira project that evidence stopped: each names the
// project, why, the issue and the command, and Health's fits what it may hold.
import { expect, test } from "bun:test";
import { stoppedProjectCards, stoppedProjects } from "../stopped-projects.ts";

const CLOUD = "0a1b2c3d-1111-4222-8333-444455556666";
const COMMAND = `main.js bind-source <configuration> confirm jira.${CLOUD}`;
const AT = 1_798_000_000_000;

interface World {
  readonly keys?: readonly string[];
  readonly reason?: "foreign-marker" | "unexplained-change";
  readonly id?: string;
  readonly atMs?: number;
  readonly issueKey?: string | null;
  /** The projects with evidence, by key. */
  readonly stopped?: readonly string[];
  readonly cloudId?: string;
}

function projects({
  keys = ["PROJ", "ELSE"],
  reason = "foreign-marker",
  id = "77001",
  atMs = AT,
  issueKey = "PROJ-1",
  stopped = ["PROJ"],
  cloudId = CLOUD,
}: World = {}) {
  const jira = {
    cloudId,
    projects: keys.map((key, at) => ({
      projectId: String(10_001 + at),
      key,
      repositoryId: `repository-${at}`,
    })),
  };
  const storage = {
    fence: { recoveryEpoch: 1 },
    storedSource: ({ trackerNamespace }: { trackerNamespace: string }) =>
      stopped.includes(keys[Number(trackerNamespace) - 10_001] ?? "")
        ? { evidence: [{ reason, id, atMs, itemId: "501" }] }
        : { confirmed: true },
    sourceItem: () => (issueKey === null ? undefined : { issueKey }),
  };
  return stoppedProjects(
    { jira } as unknown as Parameters<typeof stoppedProjects>[0],
    storage as unknown as Parameters<typeof stoppedProjects>[1],
  );
}

test("the hint names the project, the evidence and the command", () => {
  const [marker, ...none] = projects();
  expect(none).toEqual([]);
  expect(marker?.hint).toBe(
    `The Jira project PROJ is stopped: PROJ-1 shows a claim marker of another server (comment 77001, 2026-12-23T04:26:40Z). Nothing new starts there, and work under way goes on. Once nothing else serves the project, run: ${COMMAND}`,
  );
  const [change] = projects({ reason: "unexplained-change", issueKey: null });
  for (const said of [
    "the issue with the ID 501",
    "the Hub's own Jira account",
    "history entry 77001",
    COMMAND,
  ])
    expect(change?.hint).toContain(said);
  // A time that no calendar has is still said.
  expect(projects({ atMs: Number.MAX_SAFE_INTEGER })[0]?.hint).toContain(
    String(Number.MAX_SAFE_INTEGER),
  );
});

test("the hint names what else one word would start again", () => {
  const both = projects({ stopped: ["PROJ", "ELSE"] });
  expect(
    both.map(({ hint }) => /stopped there: (.*?)\. /.exec(hint)?.[1]),
  ).toEqual(["ELSE", "PROJ"]);
  const keys = Array.from({ length: 9 }, (_, n) => `KEY${n}`);
  expect(projects({ keys, stopped: keys })[0]?.hint).toContain(
    `${keys.slice(1).join(", ")}.`,
  );
});

test("Health shows a card to those who see the repository, and it always fits", () => {
  const long = {
    keys: ["K".repeat(64)],
    stopped: ["K".repeat(64)],
    issueKey: `${"K".repeat(64)}-${"9".repeat(18)}`,
    id: "9".repeat(19),
    cloudId: "c".repeat(64),
  };
  for (const world of [
    {},
    { reason: "unexplained-change" },
    { reason: "unexplained-change", issueKey: null },
    long,
    { ...long, reason: "unexplained-change" },
    { ...long, issueKey: "K".repeat(256) },
  ] satisfies World[]) {
    const [card] = stoppedProjectCards(
      projects(world),
      new Set(["repository-0"]),
    );
    expect(card?.reason?.length).toBeLessThanOrEqual(256);
    expect(card?.name.length).toBeLessThanOrEqual(256);
    const { cloudId = CLOUD, id = "77001" } = world as World;
    expect(card?.reason).toContain(` ${id}`);
    expect(card?.reason).toEndWith(`confirm jira.${cloudId}`);
  }
  expect(
    stoppedProjectCards(projects(), new Set(["repository-0"]))[0]?.reason,
  ).toContain(COMMAND);
  expect(stoppedProjectCards(projects(), new Set(["repository-1"]))).toEqual(
    [],
  );
});

test("a Hub without Jira has no stopped project", () => {
  expect(stoppedProjects({}, {} as never)).toEqual([]);
});
