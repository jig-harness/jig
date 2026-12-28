import { afterEach, describe, test } from "bun:test";
import { cleanup, expectRulePartPass, haveJava } from "./run.test-helper.ts";

afterEach(cleanup);

const withJava = haveJava ? describe : describe.skip;

withJava("the bounded checks, run for real: rule 10 part 3 of 3 onward", () => {
  test("every rule gives its expected answer and the run is recorded", async () => {
    await expectRulePartPass(9, 2, 3, true);
  }, 180_000);
});
