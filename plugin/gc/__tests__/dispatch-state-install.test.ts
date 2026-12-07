/**
 * `jig gc install` keeps the scheduled job on a machine whose dispatcher
 * keeps a state database, since only gc bounds it, and machine-wide removal
 * withdraws the dispatch-state kind with the other machine kinds.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  gcInstallFixture,
  type GcInstallFixture,
} from "./install-test-helpers.ts";

let fixture: GcInstallFixture;

beforeEach(() => {
  fixture = gcInstallFixture("gc-dispatch-state-install", {
    gc: { repositories: [] },
  });
});
afterEach(() => fixture.dispose());

/** Give the machine a dispatcher's state database. */
function dispatching(): void {
  const dir = join(fixture.home, ".local", "state", "jig", "dispatch");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.sqlite"), "");
}

test("a machine with no dispatcher state and no entries loses the job", () => {
  expect(fixture.preview([])).toContain("job is removed");
});

test("a dispatching machine keeps the job with no repository entries", () => {
  dispatching();
  expect(fixture.preview([])).not.toContain("job is removed");
});

test("machine-wide removal withdraws the dispatch-state kind", () => {
  dispatching();
  const text = fixture.preview(["--machine"]);
  expect(text).toContain("job is removed");
  expect(text).toMatch(/disabled:\n\s+- dispatch-state\n/);
});
