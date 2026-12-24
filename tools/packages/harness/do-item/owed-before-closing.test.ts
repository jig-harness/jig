/** The guard of the post-merge move to `done`: which merged issues still owe an operator step. */
import { expect, test } from "bun:test";
import { owedBeforeClosing } from "../../../../packages/harness/src/skills/do-item/lib/owed-before-closing.ts";
import type { RunResult } from "../../../../plugin/shared/proc.ts";
import type { Issue } from "../../../../plugin/shared/tracker/port.ts";

const CHECKED = { plan_epic: { ops_check_command: "bun ops.ts" } };

async function guard(
  issue: Partial<Pick<Issue, "labels" | "description">> & { type?: string },
  overlay = {},
  stdout = "",
) {
  const asked: string[][] = [];
  const refused = await owedBeforeClosing(
    {
      getIssue: async () =>
        ({
          identifier: "#5",
          labels: [],
          description: "",
          state: { name: "", type: issue.type ?? "started" },
          ...issue,
        }) as unknown as Issue,
    },
    "#5",
    overlay,
    "manual-ops",
    async (argv) => {
      asked.push(argv);
      return { code: 0, stdout, stderr: "" } as RunResult;
    },
  );
  return { refused, asked };
}

test("an issue that owes a step is sent to ops_pending with its open steps", async () => {
  expect((await guard({ labels: ["manual-ops"] })).refused).toMatchObject({
    moveTo: "ops_pending",
    refused: expect.stringContaining("manual-ops"),
  });
  const { refused } = await guard({
    description: "## Operator Checklist\n- [ ] Rotate the key",
  });
  expect(refused?.steps).toEqual(["Rotate the key"]);
});

test("an issue that owes nothing, or is closed already, is left to the move", async () => {
  const open = await guard({ description: "- [ ] A criterion" });
  expect(open).toEqual({ refused: null, asked: [] });
  const closed = { labels: ["manual-ops"], type: "completed" };
  expect(await guard(closed, CHECKED)).toEqual({ refused: null, asked: [] });
});

test("the ops check decides only when the issue owes a step", async () => {
  const answer = (complete: boolean) =>
    JSON.stringify({ complete, evidence: "Run 5" });
  const complete = await guard(
    { labels: ["manual-ops"] },
    CHECKED,
    answer(true),
  );
  expect(complete).toEqual({ refused: null, asked: [["bun", "ops.ts", "#5"]] });
  for (const issue of [
    { labels: ["manual-ops"] },
    { description: "## Operator Checklist\n- [ ] Rotate the key" },
  ])
    for (const stdout of [answer(false), ""])
      expect((await guard(issue, CHECKED, stdout)).refused).toMatchObject({
        moveTo: "ops_pending",
      });
  for (const stdout of [answer(false), ""])
    expect(await guard({}, CHECKED, stdout)).toEqual({
      refused: null,
      asked: [],
    });
  await expect(
    guard({}, { plan_epic: { ops_check_command: 3 } }),
  ).rejects.toThrow("plan_epic.ops_check_command must be");
});

test("a malformed plan_epic section refuses a post-merge close", async () => {
  await expect(guard({}, { plan_epic: ["invalid"] })).rejects.toThrow(
    "plan_epic must be a mapping",
  );
});
