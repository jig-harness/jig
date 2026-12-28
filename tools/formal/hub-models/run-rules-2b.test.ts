import { afterEach, describe, test } from "bun:test";
import { cleanup, expectRulesPass, haveJava } from "./run.test-helper.ts";

afterEach(cleanup);

const withJava = haveJava ? describe : describe.skip;

withJava("the bounded checks, run for real: rules 5 to 6", () => {
  test("every rule gives its expected answer and the run is recorded", async () => {
    await expectRulesPass(4, 6);
  }, 180_000);
});
