import { expect, test } from "bun:test";
import { parseCommandLine } from "../../jig.ts";
import { dispatchJobSpec } from "../install.ts";

test("the installed dispatch job's command line parses as the applying tick", async () => {
  expect(await parseCommandLine(dispatchJobSpec(5).args)).toMatchObject({
    component: "dispatch",
    args: { action: "tick", apply: true },
  });
});
