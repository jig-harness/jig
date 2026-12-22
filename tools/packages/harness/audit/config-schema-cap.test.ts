/**
 * `gates.single_file_test_cap` is read by the repository's own gate script,
 * not by a skill: its value set and default in the schema must match the
 * reader's.
 */
import { expect, test } from "bun:test";
import {
  CAP_ACTIONS,
  DEFAULT_CAP_ACTION,
} from "../../../../scripts/test-durations.ts";
import { loadSchema } from "../../../../packages/harness/src/skills/audit/lib/schema.ts";

const field = loadSchema().fields.find(
  (f) => f.path === "gates.single_file_test_cap",
);

test("the schema lists the cap's actions and default as the reader accepts them", () => {
  expect(field?.values).toEqual([...CAP_ACTIONS]);
  expect(field?.default).toBe(DEFAULT_CAP_ACTION);
});
