// Scope: the words for a Jira project that evidence stopped: each names the
// project, why, the issue and the command, and Health's fits what it may hold.
import { expect, test } from "bun:test";
import { stoppedProjectCards, stoppedProjects } from "../stopped-projects.ts";

const CLOUD = "0a1b2c3d-1111-4222-8333-444455556666";
const COMMAND = `main.js bind-source <configuration> confirm jira.${CLOUD}`;
const AT = 1_798_000_000_000;
const NOT_LISTED =
  "More evidence than these 50 pieces came. The rest is not listed. The confirmation covers it too, up to five minutes before the confirmation.";

interface World {
  readonly keys?: readonly string[];
  readonly reason?: "foreign-marker" | "unexplained-change";
  readonly id?: string;
  readonly atMs?: number;
  readonly issueKey?: string | null;
  /** The projects with evidence, by key. */
  readonly stopped?: readonly string[];
  readonly cloudId?: string;
  /** How many pieces of evidence each has, every other one of the other
   * reason, each about an issue of its own. */
  readonly pieces?: number;
  /** More came than these pieces. */
  readonly hasUnlisted?: boolean;
  /** The ID of the first issue. */
  readonly itemId?: number;
}

function projects({
  keys = ["PROJ", "ELSE"],
  reason = "foreign-marker",
  id = "77001",
  atMs = AT,
  issueKey = "PROJ-1",
  stopped = ["PROJ"],
  cloudId = CLOUD,
  pieces = 1,
  hasUnlisted = false,
  itemId = 501,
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
        ? {
            evidence: Array.from({ length: pieces }, (_, n) => ({
              reason: n % 2 ? "unexplained-change" : reason,
              id: String(BigInt(id) - BigInt(n)),
              atMs,
              itemId: String(itemId + n),
            })),
            ...(hasUnlisted ? { hasUnlisted } : {}),
          }
        : { confirmed: true },
    sourceItem: (_: string, item: string) => {
      const n = Number(JSON.parse(item)[1]) - itemId;
      if (issueKey === null) return undefined;
      return { issueKey: n ? `PROJ-${1 + n}` : issueKey };
    },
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
    `The Jira project PROJ is stopped: a claim marker of another server in PROJ-1 (comment 77001, 2026-12-23T04:26:40Z). Nothing new starts there, and work under way goes on. Once nothing else serves the project, run: ${COMMAND}`,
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

test("the hint names every piece that one word settles, and says when more came than is listed", () => {
  const [three] = projects({ pieces: 3 });
  expect(three?.hint).toStartWith(
    "The Jira project PROJ is stopped: a claim marker of another server in PROJ-1 (comment 77001, 2026-12-23T04:26:40Z), PROJ-3 (comment 76999, 2026-12-23T04:26:40Z); a change by the Hub's own Jira account that no write of this Hub explains in PROJ-2 (history entry 77000, 2026-12-23T04:26:40Z). Another server, a person or an automation rule uses that account. Nothing new starts there",
  );
  expect(three?.evidence.map(({ issue, id }) => [issue, id])).toEqual([
    ["PROJ-1", "77001"],
    ["PROJ-2", "77000"],
    ["PROJ-3", "76999"],
  ]);
  expect(three?.card).toContain("(comment 77001) and 2 more (see doctor).");
  // A full list alone says nothing of more, because nobody knows of any.
  const [full] = projects({ pieces: 50 });
  expect(full?.evidence).toHaveLength(50);
  expect(full).not.toHaveProperty("notListed");
  expect(full?.hint).not.toMatch(/not listed|may be more/);
  expect(full?.card).toContain(" and 49 more (see doctor). Nothing new");
  const [marked] = projects({ pieces: 50, hasUnlisted: true });
  expect(marked?.notListed).toBe(NOT_LISTED);
  expect(marked?.hint).toContain(` ${NOT_LISTED} Nothing new starts there`);
  expect(marked?.card).toContain(
    " and 49 more (see doctor). More came, not listed. The confirmation covers it up to five minutes before. ",
  );
});

test("the hint names what else one word would start again", () => {
  const both = projects({ stopped: ["PROJ", "ELSE"] });
  expect(
    both.map(({ hint }) => /stopped there: (.*?)\. /.exec(hint)?.[1]),
  ).toEqual(["ELSE", "PROJ"]);
  for (const { hint } of both)
    expect(hint).toContain(
      "This confirms every configured project of the site. Look first at",
    );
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
    { ...long, issueKey: "K".repeat(256), pieces: 50 },
    { ...long, pieces: 50, reason: "unexplained-change", issueKey: null },
    { ...long, pieces: 50, hasUnlisted: true, issueKey: "K".repeat(256) },
    {
      ...{ ...long, pieces: 50, hasUnlisted: true, issueKey: null },
      ...{ reason: "unexplained-change", itemId: 10 ** 15 },
    },
  ] satisfies World[]) {
    const [card] = stoppedProjectCards(
      projects(world),
      new Set(["repository-0"]),
    );
    expect(card?.reason?.length).toBeLessThanOrEqual(256);
    expect(card?.name.length).toBeLessThanOrEqual(256);
    const {
      cloudId = CLOUD,
      id = "77001",
      reason,
      pieces,
      hasUnlisted,
    } = world as World;
    // Also the shortest form says why, and that there is more.
    expect(card?.reason).toMatch(
      reason === "unexplained-change"
        ? /unexplained history entry|by the Hub's own account/
        : /another server/,
    );
    if (pieces) expect(card?.reason).toContain(" 49 more (see doctor)");
    if (hasUnlisted)
      expect(card?.reason).toMatch(
        /plus unlisted\. Confirms all to 5 min ago:/,
      );
    else expect(card?.reason).not.toMatch(/listed/);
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
