import { afterEach, describe, test } from "bun:test";
import { cleanup, expectRulePartPass, haveJava } from "./run.test-helper.ts";

afterEach(cleanup);

const withJava = haveJava ? describe : describe.skip;

withJava("the bounded checks, run for real: rule 10 part 1 of 3", () => {
  test("every rule gives its expected answer and the run is recorded", async () => {
    await expectRulePartPass(9, 0, 3, false);
  }, 180_000);
});
