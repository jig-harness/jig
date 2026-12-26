import { afterEach, describe, test } from "bun:test";
import { cleanup, expectRulesPass, haveJava } from "./run.test-helper.ts";

afterEach(cleanup);

const withJava = haveJava ? describe : describe.skip;

withJava("the bounded checks, run for real: rule 10 onward", () => {
  test("every rule gives its expected answer and the run is recorded", async () => {
    await expectRulesPass(9, Number.POSITIVE_INFINITY);
  }, 180_000);
});
