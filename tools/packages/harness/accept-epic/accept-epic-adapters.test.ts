/**
 * A verdict comment `/jig:accept-epic` posts, read back through each
 * tracker adapter's recorded comment responses: the envelope and last-line
 * marker survive the adapter's body conversion and read as the newest valid
 * verdict.
 */
import { describe, expect, test } from "bun:test";
import {
  type EpicVerdict,
  newestEpicAcceptance,
  newestEpicVerdict,
} from "../../../../packages/harness/src/shared/epic-closure.ts";
import { world } from "../../../../plugin/shared/__tests__/tracker/epic-acceptance-world.ts";
import {
  conn,
  gitHub,
} from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  assignable,
  comment as jiraComment,
  comments as jiraComments,
  issue as jiraIssue,
  jira,
  MEMBER,
  routes,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";
import {
  formatVerdictComment,
  readAcceptance,
} from "../../../../packages/harness/src/shared/pickup/epic-acceptance.ts";
import { parseTrackerConfig } from "../../../../plugin/shared/tracker/config.ts";
import { linearTracker } from "../../../../packages/harness/src/shared/tracker/linear.ts";

const STATES = parseTrackerConfig({}).states;
const WRITER = { host: "sha256:0123456789abcdef" };
const AT = "2026-12-14T00:00:00.000Z";

/** The verdict comment for a finished epic, keyed as `key`. */
async function verdictBody(key: string, verdict: EpicVerdict) {
  const w = world();
  w.addChild("#2", "done");
  const { snapshot } = await readAcceptance(w.tracker, "#1", w.options);
  const keyed = { ...snapshot, epic: { ...snapshot.epic, key } };
  return {
    body: formatVerdictComment(keyed, verdict, "## Report\n\nMet.", WRITER, AT),
    watermark: snapshot.childWatermark,
  };
}

function expectValid(
  comments: Parameters<typeof newestEpicAcceptance>[0],
  key: string,
  verdict: EpicVerdict,
  watermark: string,
) {
  expect(newestEpicVerdict(comments, key)).toBe(verdict);
  const reading = newestEpicAcceptance(comments, key);
  expect(reading.status).toBe("valid");
  if (reading.status === "valid") {
    expect(reading.verdict).toBe(verdict);
    expect(reading.meta.childWatermark).toBe(watermark);
  }
}

describe("verdict comments through recorded tracker responses", () => {
  test("GitHub", async () => {
    const { body, watermark } = await verdictBody("#42", "ACCEPT");
    const { t } = gitHub((c) => {
      if (c.op === "TrackerComments")
        return {
          repository: {
            issue: {
              id: "I_42",
              comments: conn([
                {
                  id: "C1",
                  url: "https://github.com/acme/app/issues/42#issuecomment-1",
                  body,
                  createdAt: "2026-12-14T00:00:01Z",
                  authorAssociation: "MEMBER",
                  author: { login: "rw-writer", id: "U_1" },
                },
              ]),
            },
          },
        };
      if (c.op === "TrackerCollaborator")
        return {
          repository: {
            collaborators: {
              edges: [{ permission: "WRITE", node: { login: "rw-writer" } }],
            },
          },
        };
      throw new Error(`unexpected ${c.op}`);
    });
    const { comments } = await t.issueComments("#42");
    expectValid(comments, "#42", "ACCEPT", watermark);
  });

  test("Linear", async () => {
    const { body, watermark } = await verdictBody(
      "ENG-1",
      "ACCEPT-WITH-FOLLOWUPS",
    );
    const t = linearTracker({
      team: "ENG",
      states: STATES,
      transport: async () => ({
        issue: {
          id: "uuid-1",
          comments: conn([
            {
              id: "c1",
              body,
              createdAt: "2026-12-14T00:00:01Z",
              editedAt: null,
              user: {
                id: "u1",
                name: "Team Writer",
                guest: false,
                teams: { nodes: [{ key: "ENG" }] },
              },
            },
          ]),
        },
      }),
    });
    const { comments } = await t.issueComments("ENG-1");
    expectValid(comments, "ENG-1", "ACCEPT-WITH-FOLLOWUPS", watermark);
  });

  test("Jira", async () => {
    const { body, watermark } = await verdictBody("ENG-1", "REJECT");
    const { t } = jira(
      routes({
        "GET issue/ENG-1": jiraIssue({ key: "ENG-1", id: "10001" }),
        "GET issue/ENG-1/comment": jiraComments(
          jiraComment("1", body, MEMBER, "2026-12-14T00:00:01.000+0000"),
        ),
        "GET user/assignable/search": assignable(MEMBER.accountId),
      }),
    );
    const { comments } = await t.issueComments("ENG-1");
    expectValid(comments, "ENG-1", "REJECT", watermark);
  });
});
