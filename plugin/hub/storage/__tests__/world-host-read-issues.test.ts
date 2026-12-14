import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import { hostWorldReader } from "../../core/world-host-read.ts";
import { fixture, host, REPO, upstream } from "./world-host-read-fixtures.ts";

test("a confirmed issue written by a repository read serves from the copy without a read-through", async () => {
  const { ports, context, close } = fixture();
  try {
    const asked: string[] = [];
    const read = hostWorldReader(
      ports,
      upstream(async (_context, input) => {
        asked.push(`${input.kind}:${input.target}`);
        const now = ports.clock.now();
        return ok({
          writes: [
            {
              target: "repo",
              kind: "repo",
              facts: [
                { fact: "slug", value: REPO, version: now },
                { fact: "assignedIssues", value: [12], version: now },
              ],
            },
            {
              target: "issue:12",
              kind: "issue",
              confirmed: true,
              open: { value: true, version: now },
              facts: [
                { fact: "title", value: "Queued", version: now },
                { fact: "dispatchRow", value: { number: 12 }, version: now },
              ],
            },
          ],
          notModified: false,
        });
      }),
    );
    const at = ports.clock.now();
    const repoAns = await read(context, host("a"), {
      targets: [{ kind: "repo", repository: REPO }],
      notOlderThan: at,
    });
    expect(repoAns.ok && repoAns.value.status).toBe(200);
    const issueAns = await read(context, host("a"), {
      targets: [{ kind: "issue", repository: REPO, issue: 12 }],
      notOlderThan: at,
    });
    expect(asked).toEqual(["repo:repo"]);
    expect(
      issueAns.ok && JSON.parse(issueAns.value.body).targets[0],
    ).toMatchObject({
      target: "issue:12",
      kind: "issue",
      confirmedAt: at,
      facts: {
        dispatchRow: { value: { number: 12 }, confirmedAt: at },
      },
    });
  } finally {
    close();
  }
});
