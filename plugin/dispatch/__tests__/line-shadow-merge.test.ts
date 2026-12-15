/**
 * The line keeps what a delegated merge policy in shadow mode decided apart
 * from the repository's failed reads, so the dashboard and `jig ask` show it
 * as a shadow's verdict, while a read the shadow failed stays a failed read,
 * marked as the shadow's.
 */
import { expect, it } from "bun:test";
import { buildLine } from "../lib/line.ts";
import { input, PATH, REPO, report } from "./line-fixtures.ts";

it("lists a shadow policy's verdicts apart from its failed reads, which stay failed reads", () => {
  const line = buildLine(
    input({
      reports: [
        report({
          records: [
            {
              record: "forge",
              source: `shadow delegated merge at ${REPO}`,
              ok: false,
              detail: "PR #7 has no fresh evidence at the certified head",
              shadow: true,
              pr: 7,
            },
            {
              record: "forge",
              source: `shadow delegated merge at ${REPO}`,
              ok: true,
              detail: `would merge PR #8 at ${"a".repeat(40)} under class routine`,
              shadow: true,
              pr: 8,
            },
            {
              record: "forge",
              source: "gh",
              ok: false,
              detail: "the pull requests cannot be read",
            },
            {
              record: "forge",
              source: `delegated merge at ${REPO}`,
              ok: true,
              detail:
                "PR #9 waits for a person because its review summary has a finding without a disposition",
              mergeRefusal: true,
              pr: 9,
            },
          ],
        }),
      ],
    }),
  );
  expect(line.repos).toEqual([
    {
      slug: REPO,
      path: PATH,
      stages: ["rearm", "notify"],
      refused: null,
      failedReads: [
        {
          record: "forge",
          source: `shadow delegated merge at ${REPO}`,
          detail: "PR #7 has no fresh evidence at the certified head",
          shadow: true,
          pr: 7,
        },
        {
          record: "forge",
          source: "gh",
          detail: "the pull requests cannot be read",
        },
      ],
      notes: [],
      shadowMerges: [
        {
          detail: `would merge PR #8 at ${"a".repeat(40)} under class routine`,
          pr: 8,
        },
      ],
      mergeRefusals: [
        {
          detail:
            "PR #9 waits for a person because its review summary has a finding without a disposition",
          pr: 9,
        },
      ],
    },
  ]);
});

it("leaves the field out where no shadow ran", () => {
  const line = buildLine(input({ reports: [report()] }));
  expect(line.repos[0]).not.toHaveProperty("shadowMerges");
  expect(line.repos[0]).not.toHaveProperty("mergeRefusals");
});
