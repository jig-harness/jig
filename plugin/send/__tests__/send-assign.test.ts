/**
 * `jig send pickup@… assign`: the item is read and written through the
 * tracker interface the checkout's configuration names (the GitHub adapter,
 * over a fake GraphQL endpoint). `--dry-run` names the tracker's user it
 * writes as and the assignment, and writes nothing; a real send assigns the
 * item to the factory identity; an item someone holds, or a repository that
 * names no factory identity, is refused before any write.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { pullDoc } from "../../ask/__tests__/ask-fixtures.ts";
import {
  issueNode,
  oneIssue,
} from "../../skills/do-item/__tests__/github-fixtures.ts";
import { REPO, type SendWorld, sendWorld } from "./send-fixtures.ts";

let current: SendWorld | null = null;
let server: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => {
  server?.stop(true);
  server = null;
  current?.close();
  current = null;
});

const NO_PAGE = { pageInfo: { hasNextPage: false, endCursor: null } };
const SUB = { subIssues: { pageInfo: { hasNextPage: false }, nodes: [] } };

/** A world whose tracker holds #14 (nobody's) and #15 (dana's); `ops` logs each GraphQL operation; `viewer`, when given, answers the tracker's viewer read. */
function world(
  identity: string | null = "factory-bot",
  viewer?: () => Response,
) {
  const w = sendWorld();
  current = w;
  const ops: Array<{ op: string; variables: Record<string, unknown> }> = [];
  let assigned = false;
  // The tick reads the identity from the default branch, so the checkout's own file does not set it.
  // The facets' stores are named, so no detection read comes before the item's.
  const facets =
    "  facets:\n    type: { store: label }\n    priority: { store: label }\n";
  if (identity !== null)
    w.config(`dispatch:\n  identity: ${identity}\nissue_tracker:\n${facets}`);
  mkdirSync(join(w.repo, ".config"), { recursive: true });
  writeFileSync(
    join(w.repo, ".config", "jig.yaml"),
    `issue_tracker:\n  adapter: github\n  github:\n    repository: ${REPO}\n${facets}`,
  );
  const issue = (n: number) =>
    issueNode({
      number: n,
      repo: REPO,
      assignee: n === 15 ? "dana" : null,
      extra: SUB,
    });
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?";
      ops.push({ op, variables });
      if (op === "TrackerAddAssignee") assigned = true;
      if (op === "TrackerViewer" && viewer !== undefined) return viewer();
      const answers: Record<string, unknown> = {
        TrackerViewer: { viewer: { id: "U_maintainer", login: "maintainer" } },
        TrackerIssue: oneIssue(
          variables.number === 14 || variables.number === 15
            ? issue(Number(variables.number))
            : null,
        ),
        TrackerIssues: { repository: { issues: { ...NO_PAGE, nodes: [] } } },
        TrackerUser: { user: { id: "U_factory-bot", login: "factory-bot" } },
        TrackerAssignees: {
          repository: {
            issue: {
              id: "I_14",
              assignees: assigned
                ? {
                    totalCount: 1,
                    nodes: [{ id: "U_factory-bot", login: "factory-bot" }],
                  }
                : { totalCount: 0, nodes: [] },
            },
          },
        },
        TrackerAddAssignee: {
          addAssigneesToAssignable: { assignable: { __typename: "Issue" } },
        },
        TrackerAssignedBy: {
          repository: {
            issue: {
              assignees: { nodes: assigned ? [{ login: "factory-bot" }] : [] },
              timelineItems: {
                pageInfo: { hasPreviousPage: false },
                nodes: assigned
                  ? [
                      {
                        createdAt: "2026-01-01T00:00:00.000Z",
                        actor: { login: "maintainer" },
                        assignee: { login: "factory-bot" },
                      },
                    ]
                  : [],
              },
            },
          },
        },
        TrackerCollaborator: {
          repository: {
            collaborators: {
              edges: [{ permission: "WRITE", node: { login: "maintainer" } }],
            },
          },
        },
      };
      return Response.json(
        op in answers
          ? { data: answers[op] }
          : { errors: [{ message: `unhandled ${op}` }] },
      );
    },
  });
  w.env.JIG_GITHUB_GRAPHQL_URL = `http://127.0.0.1:${server.port}/graphql`;
  return { w, ops };
}

const writes = (ops: Array<{ op: string }>) =>
  ops.filter((o) => o.op === "TrackerAddAssignee").map((o) => o.op);

const at = (path: string) => JSON.stringify(join(import.meta.dir, path));

/** The tick's dependency observation, run with the send fixture's home. */
const OBSERVE_PICKUP_CONDITIONS = `
import { report } from ${at("../../dispatch/__tests__/line-fixtures.ts")};
import { personPickupHolds } from ${at("../../dispatch/lib/person-pickup-holds.ts")};
import { readPickupConditions } from ${at("../../dispatch/lib/tick-pickup-conditions.ts")};
import { openTracker } from ${at("../../skills/do-item/scripts/lib/tracker/index.ts")};
import { trackerConfigFrom } from ${at("../../skills/do-item/scripts/lib/tracker/config.ts")};
const [slug, root, checkout] = process.argv.slice(1);
const holds = personPickupHolds(slug, root);
if (!holds.ok) throw new Error(holds.failure.reason);
const tracker = openTracker(
  trackerConfigFrom({ issue_tracker: { github: { repository: slug } } }),
  checkout,
);
const observed = report();
await readPickupConditions(
  holds.value,
  { slug, root, checkout, apply: true, records: [], tracker },
  observed,
);
const failed = observed.records.find((record) => !record.ok);
if (failed !== undefined) throw new Error(failed.detail);
`;

function observePickupConditions(w: SendWorld) {
  return Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      OBSERVE_PICKUP_CONDITIONS,
      REPO,
      w.state,
      w.repo,
    ],
    {
      cwd: w.repo,
      env: w.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    },
  );
}

describe("jig send assign", () => {
  it("prints the tracker's user and the assignment on --dry-run, and writes nothing", async () => {
    const { w, ops } = world();
    const r = await w.send([`pickup@${REPO}#14`, "assign", "--dry-run"]);
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain(`repository ${REPO}`);
    expect(r.stdout).toContain(
      "writes as  maintainer, the user the tracker's credential acts as here",
    );
    expect(r.stdout).toContain(
      "#14 assigned to factory-bot, in Todo, a dispatch state",
    );
    expect(r.stdout).toContain("starts the pick-up");
    expect(writes(ops)).toEqual([]);
    // The forge is read for the quota owner the budget keeps its record
    // under and for the default branch's configuration, and written nowhere.
    expect(w.calls()).toEqual([
      "api user --include",
      `api -i repos/${REPO}/contents/.config/jig.yaml`,
    ]);
  });

  it("assigns the item to the factory identity", async () => {
    const { w, ops } = world();
    const r = await w.send([`pickup@${REPO}#14`, "assign"]);
    expectSpawnExit(r, 0);
    expect(r.stdout).toContain(
      `sent       https://github.com/${REPO}/issues/14`,
    );
    expect(ops.map(({ op }) => op)).toContain("TrackerAssignedBy");
    expect(ops.find((o) => o.op === "TrackerAddAssignee")?.variables).toEqual({
      input: { assignableId: "I_14", assigneeIds: ["U_factory-bot"] },
    });
  });

  it("refuses an item someone holds, and a repository with no factory identity", async () => {
    const held = world();
    const r = await held.w.send([`pickup@${REPO}#15`, "assign"]);
    expectSpawnExit(r, 1);
    expect(r.stderr).toContain("#15 is assigned to dana");
    expect(writes(held.ops)).toEqual([]);
    server?.stop(true);
    current?.close();
    const none = world(null);
    const r2 = await none.w.send([`pickup@${REPO}#14`, "assign"]);
    expectSpawnExit(r2, 1);
    expect(r2.stderr).toContain("set dispatch.identity");
    expect(writes(none.ops)).toEqual([]);
  });

  it("refuses, naming the spent allowance and its reset time, when the tracker's user is not read", async () => {
    const { w, ops } = world("factory-bot", () =>
      Response.json(
        { message: "API rate limit exceeded" },
        {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "4102444800",
          },
        },
      ),
    );
    const r = await w.send([`pickup@${REPO}#14`, "assign"]);
    expectSpawnExit(r, 1);
    expect(r.stderr).toContain(
      "the login this machine is signed in as on the tracker was not read, so nothing was sent: the credential's allowance on the tracker is spent until 2100-01-01T00:00:00.000Z",
    );
    expect(writes(ops)).toEqual([]);
  });

  it("takes the tracker from the default branch, not the checkout", async () => {
    const { w, ops } = world();
    w.config(
      "dispatch:\n  identity: factory-bot\nissue_tracker:\n  adapter: linear\n  linear:\n    team: ENG\n",
    );
    const r = await w.send([`pickup@${REPO}#14`, "assign"]);
    expectSpawnExit(r, 1);
    expect(r.stderr).toContain("not an item key of the tracker");
    expect(writes(ops)).toEqual([]);
  });

  it("checks the item key against the default branch's tracker, not the checkout's", async () => {
    const { w, ops } = world();
    writeFileSync(
      join(w.repo, ".config", "jig.yaml"),
      "issue_tracker:\n  adapter: linear\n  team: ENG\n",
    );
    const r = await w.send([`pickup@${REPO}#14`, "assign"]);
    expectSpawnExit(r, 0);
    expect(writes(ops)).toEqual(["TrackerAddAssignee"]);
  });

  it("assigns although the checkout's tracker configuration does not read", async () => {
    const { w, ops } = world();
    writeFileSync(join(w.repo, ".config", "jig.yaml"), "issue_tracker: 123\n");
    const r = await w.send([`pickup@${REPO}#14`, "assign"]);
    expectSpawnExit(r, 0);
    expect(writes(ops)).toEqual(["TrackerAddAssignee"]);
  });
});

describe("jig send pickup hold", () => {
  it("stores a person's pull request condition until the tick sees its merge", async () => {
    const { w, ops } = world();
    mkdirSync(join(w.home, ".jig"), { recursive: true });
    writeFileSync(
      join(w.home, ".jig", "dispatch.yaml"),
      `repositories:\n  - path: ${w.repo}\n    stages: [pickup]\n`,
    );
    const address = `pickup@${REPO}#15`;
    const held = await w.send([address, "hold", "--until-merged", "#23"]);
    expectSpawnExit(held, 0);
    const queried = await w.ask([address, "--json"]);
    expectSpawnExit(queried, 0);
    expect(JSON.parse(queried.stdout)).toMatchObject({
      state: "held",
      waitsOn: { waiting: "PR #23 to merge" },
    });
    const conflictingHold = await w.send([address, "hold"]);
    expectSpawnExit(conflictingHold, 1);
    expect(conflictingHold.stderr).toContain("different pickup hold");
    const invalid = await w.send([address, "release", "--until-merged", "23"]);
    expectSpawnExit(invalid, 2);
    w.api(
      "repos/{owner}/{repo}/pulls/23",
      pullDoc(23, { state: "closed", merged: true }),
    );
    expectSpawnExit(observePickupConditions(w), 0);
    const released = await w.ask([address, "--json"]);
    expectSpawnExit(released, 0);
    expect(JSON.parse(released.stdout).state).not.toBe("held");
    const sameItem = await w.send([address, "hold", "--until-closed", "#15"]);
    expectSpawnExit(sameItem, 1);
    const itemHold = await w.send([address, "hold", "--until-closed", "#14"]);
    expectSpawnExit(itemHold, 0);
    expect(itemHold.stdout).toContain("waiting for #14 to close");
    expect(writes(ops)).toEqual([]);
  });

  it("holds an assigned item locally, shows who held it, and releases it without a tracker write", async () => {
    const { w, ops } = world();
    mkdirSync(join(w.home, ".jig"), { recursive: true });
    writeFileSync(
      join(w.home, ".jig", "dispatch.yaml"),
      `repositories:\n  - path: ${w.repo}\n    stages: [pickup]\n`,
    );
    const address = `pickup@${REPO}#15`;
    const dry = await w.send([address, "hold", "--dry-run"]);
    expectSpawnExit(dry, 0);
    expect(dry.stdout).toContain("dry run: nothing was written");
    const before = await w.ask([address]);
    expectSpawnExit(before, 0);
    expect(before.stdout).not.toContain("held by maintainer");
    const held = await w.send([address, "hold"]);
    expectSpawnExit(held, 0);
    expect(held.stdout).toContain("hold pickup of #15");
    const queried = await w.ask([address]);
    expectSpawnExit(queried, 0);
    expect(queried.stdout).toContain("held by maintainer at");
    expect(queried.stdout).toContain("assigned to dana");
    const released = await w.send([address, "release"]);
    expectSpawnExit(released, 0);
    expect(released.stdout).toContain("release the local hold on #15");
    const asked = await w.ask([address]);
    expectSpawnExit(asked, 0);
    expect(asked.stdout).not.toContain("held by maintainer at");
    expect(writes(ops)).toEqual([]);
    expect(w.writes()).toEqual([]);
  });
});
