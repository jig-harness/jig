import { expect, test } from "bun:test";
import {
  checkConfig,
  loadSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";

const schema = loadSchema();

test("dispatch.overlap.patience accepts a zero or a duration within the bound", () => {
  const audit = (patience: unknown) =>
    checkConfig({ dispatch: { overlap: { patience } } }, schema).length === 0;
  const accepted = [
    { urgent: 0 },
    { high: "0" },
    { medium: "000 " },
    { low: "0s" },
    { none: "30m" },
  ];
  const refused = [{ urgent: 1 }, { high: "25d" }, { low: "soon" }];
  for (const value of accepted) expect(audit(value)).toBe(true);
  for (const value of refused) expect(audit(value)).toBe(false);
});
