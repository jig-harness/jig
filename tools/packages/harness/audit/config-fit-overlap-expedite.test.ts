import { expect, test } from "bun:test";
import {
  checkConfig,
  loadSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";

const schema = loadSchema();

test("dispatch.overlap.expedite accepts each priority at most once", () => {
  const audit = (expedite: unknown) =>
    checkConfig({ dispatch: { overlap: { expedite } } }, schema).length === 0;
  const accepted = [
    [],
    ["urgent"],
    ["urgent", "high"],
    ["none"],
    ["medium", "low"],
  ];
  const refused = [["urgent", "urgent"], ["critical"], "urgent", [1]];
  for (const value of accepted) expect(audit(value)).toBe(true);
  for (const value of refused) expect(audit(value)).toBe(false);
});
