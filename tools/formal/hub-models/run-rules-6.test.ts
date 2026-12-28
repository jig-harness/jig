import { afterEach, describe, test } from "bun:test";
import { basename } from "node:path";
import { cleanup, expectRuleShard, haveJava } from "./run.test-helper.ts";

afterEach(cleanup);

const withJava = haveJava ? describe : describe.skip;

withJava("the bounded checks, run for real: rule 10 part 3 of 3 onward", () => {
  test("every rule gives its expected answer and the run is recorded", async () => {
    await expectRuleShard(basename(import.meta.filename));
  }, 180_000);
});
