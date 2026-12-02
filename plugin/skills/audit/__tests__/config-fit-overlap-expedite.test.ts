import { expect, test } from "bun:test";
import { parseOverlap } from "../../../dispatch/lib/overlap-config.ts";
import { checkConfig, loadSchema } from "../scripts/lib/schema.ts";

const schema = loadSchema();

test("dispatch.overlap.expedite accepts what dispatch accepts", () => {
  const audit = (expedite: unknown) =>
    checkConfig({ dispatch: { overlap: { expedite } } }, schema).length === 0;
  const runtime = (expedite: unknown) => parseOverlap({ expedite }).ok;
  for (const value of [
    [],
    ["urgent"],
    ["urgent", "high"],
    ["none"],
    ["medium", "low"],
    ["urgent", "urgent"],
    ["critical"],
    "urgent",
    [1],
  ])
    expect(audit(value)).toBe(runtime(value));
});
