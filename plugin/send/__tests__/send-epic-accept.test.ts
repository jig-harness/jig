import { afterEach, expect, test } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  childWatermark,
  epicDescHash,
  readEpicAcceptRequest,
} from "../../shared/epic-closure.ts";
import { currentIso } from "../../shared/time.ts";
import {
  conn,
  issueNode,
  oneIssue,
} from "../../skills/do-item/__tests__/github-fixtures.ts";
import { REPO, sendWorld } from "./send-fixtures.ts";

const EPIC = "#14";
const DESCRIPTION = "Deliver the new interface.\r\n";
const CLOSED_AT = "2026-01-03T00:00:00.000Z";
const EPIC_URL = `https://github.com/${REPO}/issues/14`;
const COMMENT_URL = `${EPIC_URL}#issuecomment-1`;
const ADDRESS = [`pickup@${REPO}`, "14", "accept"];
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function world(
  options: {
    closed?: boolean;
    epic?: boolean;
    missingBatchChild?: boolean;
    permission?: "WRITE" | "READ";
  } = {},
) {
  const w = sendWorld();
  cleanups.push(w.close);
  w.config(`issue_tracker:
  adapter: github
  github:
    repository: ${REPO}
  facets:
    type: { store: label }
    priority: { store: label }
`);
  const mutations: { op: string; variables: Record<string, unknown> }[] = [];
  const calls: string[] = [];
  const child = issueNode({
    number: 15,
    repo: REPO,
    state: "CLOSED",
    closedAt: CLOSED_AT,
  });
  const subIssues = { ...conn([child]), totalCount: 1 };
  const epic = issueNode({
    number: 14,
    repo: REPO,
    labels: options.epic === false ? [] : ["epic"],
    body: DESCRIPTION,
    state: options.closed === true ? "CLOSED" : "OPEN",
    extra: { subIssues, subIssuesSummary: { total: 1, completed: 1 } },
  });
  let marker: string | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables: Record<string, unknown>;
      };
      const [, method, op] = /\b(query|mutation)\s+(\w+)/.exec(query) ?? [];
      if (op === undefined)
        return Response.json({ errors: [{ message: "no operation name" }] });
      calls.push(op);
      if (method === "mutation") mutations.push({ op, variables });
      if (op === "TrackerComment") marker = String(variables.body);
      const answers: Record<string, unknown> = {
        TrackerViewer: { viewer: { id: "U_maintainer", login: "maintainer" } },
        TrackerIssue: oneIssue(epic),
        TrackerChildren: oneIssue({ subIssues }),
        TrackerIssuesByNumber: {
          repository: {
            i15: options.missingBatchChild === true ? null : child,
          },
        },
        TrackerComment: { addComment: { clientMutationId: null } },
        TrackerComments: oneIssue({
          id: "I_14",
          comments: conn(
            marker === null
              ? []
              : [
                  {
                    id: "C_1",
                    url: COMMENT_URL,
                    body: marker,
                    authorAssociation: "COLLABORATOR",
                    author: { login: "maintainer", id: "U_maintainer" },
                    viewerDidAuthor: true,
                    createdAt: currentIso(),
                  },
                ],
          ),
        }),
        TrackerCollaborator: {
          repository: {
            collaborators: {
              pageInfo: { hasNextPage: false },
              edges: [
                {
                  permission: options.permission ?? "WRITE",
                  node: { login: "maintainer" },
                },
              ],
            },
          },
        },
      };
      return Response.json(
        Object.hasOwn(answers, op)
          ? { data: answers[op] }
          : { errors: [{ message: `unhandled ${op}` }] },
      );
    },
  });
  cleanups.push(() => server.stop(true));
  w.env.JIG_GITHUB_GRAPHQL_URL = `http://127.0.0.1:${server.port}/graphql`;
  return { w, calls, mutations };
}

function watermark(): string {
  const computed = childWatermark([
    {
      key: "#15",
      stateType: "completed",
      disposition: "completed",
      terminalAt: CLOSED_AT,
    },
  ]);
  if (!computed.ok) throw new Error(computed.failure.reason);
  return computed.value;
}

test("dry run shows the request's current child and description binding without writing", async () => {
  const { w, calls, mutations } = world();
  const result = await w.send([...ADDRESS, "--dry-run"]);
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain("epic-accept-request");
  expect(result.stdout).toContain(watermark());
  expect(result.stdout).toContain(epicDescHash(DESCRIPTION));
  expect(result.stdout).toContain("dry run: nothing was written");
  expect(mutations).toEqual([]);
  expect(calls).toEqual([
    "TrackerIssue",
    "TrackerChildren",
    "TrackerIssuesByNumber",
    "TrackerViewer",
  ]);
});

test("posts the bound request alone and reports the verified comment URL", async () => {
  const { w, calls, mutations } = world();
  const result = await w.send(ADDRESS);
  expectSpawnExit(result, 0);
  expect(result.stdout).toContain(COMMENT_URL);
  expect(mutations.map(({ op }) => op)).toEqual(["TrackerComment"]);
  expect(calls.slice(4)).toEqual([
    "TrackerComment",
    "TrackerComments",
    "TrackerCollaborator",
  ]);
  const wrote = mutations[0]?.variables;
  expect(wrote?.subjectId).toBe("I_14");
  const decoded = readEpicAcceptRequest(String(wrote?.body), EPIC);
  expect(decoded).toMatchObject({
    ok: true,
    value: {
      envelope: {
        key: EPIC,
        writer: {
          login: "maintainer",
          host: expect.stringMatching(/^sha256:/),
        },
      },
      payload: {
        childWatermark: watermark(),
        epicDescHash: epicDescHash(DESCRIPTION),
      },
    },
  });
});

test("refuses an epic whose child facts did not read", async () => {
  const { w, mutations } = world({ missingBatchChild: true });
  const result = await w.send(ADDRESS);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain("child #15 of #14 could not be read");
  expect(mutations).toEqual([]);
});

test("refuses a closed epic and a non-epic", async () => {
  const closed = world({ closed: true });
  const closedResult = await closed.w.send(ADDRESS);
  expectSpawnExit(closedResult, 1);
  expect(closedResult.stderr).toContain("#14 is already closed");
  expect(closed.mutations).toEqual([]);
  const issue = world({ epic: false });
  const issueResult = await issue.w.send(ADDRESS);
  expectSpawnExit(issueResult, 1);
  expect(issueResult.stderr).toContain("#14 is not a readable epic");
  expect(issue.mutations).toEqual([]);
});

test("the tracker viewer's own comment still requires write verification", async () => {
  const { w, mutations } = world({ permission: "READ" });
  const result = await w.send(ADDRESS);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain("partly sent: the request is on #14");
  expect(result.stderr).toContain("verified");
  expect(result.stderr).not.toContain("--dry-run again");
  expect(mutations.map(({ op }) => op)).toEqual(["TrackerComment"]);
});

test("refuses a dispatch-launched session's request before writing", async () => {
  const { w, mutations } = world();
  w.env.JIG_LAUNCH = "l-14";
  const result = await w.send(ADDRESS);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain("accept is a person's command");
  expect(mutations).toEqual([]);
});
