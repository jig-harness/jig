import { afterEach, describe, test } from "bun:test";
import { cleanup, expectRulesPass, haveJava } from "./run.test-helper.ts";

afterEach(cleanup);

const withJava = haveJava ? describe : describe.skip;

withJava("the bounded checks, run for real: rules 1 to 3", () => {
  test("every rule gives its expected answer and the run is recorded", async () => {
    await expectRulesPass(0, 3);
  }, 180_000);
});
