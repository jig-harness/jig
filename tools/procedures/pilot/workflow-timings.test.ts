/**
 * What the `workflow_scope` reader makes of the steps that hand the recorded
 * test times around: none of them runs a test, and a near miss is unknown.
 */
import { expect, it } from "bun:test";
import {
  factsOf,
  readChange,
  routedChange,
  WORKFLOW,
  WORKFLOW_TEXT,
} from "./test-routing.ts";
import { workflowScopeReader } from "./workflow-reader.ts";

/** The step that runs the browser suite, as the workflow writes it. */
const BROWSER_STEP = `- run: bun run test --shard=\${{ matrix.shard }}/2 ./browser/`;

/** What the reader says of the browser suite once `step` replaces its step. */
async function browserSuiteUnder(step: string): Promise<unknown> {
  expect(WORKFLOW_TEXT).toContain(BROWSER_STEP);
  // A change that is owed every test, so the browser suite too.
  const change = routedChange(
    { "release/version.json": "{ }\n" },
    { [WORKFLOW]: WORKFLOW_TEXT.replace(BROWSER_STEP, step) },
  );
  const facts = factsOf(await readChange(workflowScopeReader(), change));
  return (facts as { suites: unknown[] }).suites[1];
}

it.each([
  "- uses: actions/cache/restore@v6",
  "- uses: actions/cache/save@v6",
  '- run: bun scripts/test-timings.ts check "$RUNNER_TEMP/test-timings.json"',
  '- run: bun scripts/test-timings.ts refresh "$RUNNER_TEMP/test-timings.json" "$RUNNER_TEMP/test-times"',
])("takes `%s` for a step that runs no test", async (step) => {
  expect(await browserSuiteUnder(step)).toEqual({
    suite: "browser",
    state: "no-job",
  });
});

it.each([
  "- uses: actions/cache/other@v6",
  "- run: bun scripts/test-timings.ts",
  "- run: bun scripts/test-timings.ts measure ./browser/",
])("cannot tell what `%s` runs", async (step) => {
  expect(await browserSuiteUnder(step)).toMatchObject({
    suite: "browser",
    state: "unknown",
  });
});
