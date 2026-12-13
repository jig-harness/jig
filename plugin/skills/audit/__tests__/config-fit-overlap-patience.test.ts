import { expect, test } from "bun:test";
import { parseOverlap } from "../../../dispatch/lib/overlap-config.ts";
import { checkConfig, loadSchema } from "../scripts/lib/schema.ts";

const schema = loadSchema();

test("dispatch.overlap.patience accepts what dispatch accepts", () => {
  const audit = (patience: unknown) =>
    checkConfig({ dispatch: { overlap: { patience } } }, schema).length === 0;
  const runtime = (patience: unknown) => parseOverlap({ patience }).ok;
  for (const value of [
    { urgent: 0 },
    { high: "0" },
    { medium: "000 " },
    { low: "0s" },
    { none: "30m" },
    { urgent: 1 },
    { high: "25d" },
    { low: "soon" },
  ])
    expect(audit(value)).toBe(runtime(value));
});
