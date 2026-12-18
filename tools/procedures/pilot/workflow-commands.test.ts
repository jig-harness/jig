import { expect, test } from "bun:test";
import { QUIET_ACTION } from "./workflow-commands.ts";

test("the actions that set a job up or hand files on between jobs run no test", () => {
  for (const action of [
    "actions/checkout@v7",
    "actions/cache@v6",
    "actions/upload-artifact@v7",
    "actions/download-artifact@v8",
    "jdx/mise-action@v5",
  ])
    expect([action, QUIET_ACTION.test(action)]).toEqual([action, true]);
  for (const action of [
    "actions/github-script@v7",
    "actions/upload-pages-artifact@v3",
    "some/upload-artifact@v1",
  ])
    expect([action, QUIET_ACTION.test(action)]).toEqual([action, false]);
});
