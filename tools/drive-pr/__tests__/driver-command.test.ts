import { expect, test } from "bun:test";
import { DRIVER_COMMAND } from "../../../packages/harness/src/skills/drive-pr/lib/scripts.ts";

test.each([
  "/home/a/.jig/bin/jig skill drive-pr drive 5",
  "/home/a/.jig/bin/jig skill --cwd /w/tree drive-pr drive 5",
  "/home/a/.jig/bin/jig skill --cwd /w/my tree drive-pr drive 5",
  "bun --cwd /w/my tree /p/drive.ts 5",
])("a running driver is known from its command line: %s", (line) => {
  expect(line).toMatch(DRIVER_COMMAND);
});

test.each([
  "/home/a/.jig/bin/jig skill drive-pr drives --stop 5",
  "/home/a/.jig/bin/jig skill --cwd /w/my tree drive-pr drive-status 5",
  "/home/a/.jig/bin/jig hub drive",
])("another command is not a driver: %s", (line) => {
  expect(line).not.toMatch(DRIVER_COMMAND);
});
