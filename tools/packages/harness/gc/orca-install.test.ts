import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  gcInstallFixture,
  type GcInstallFixture,
} from "./install-test-helpers.ts";

const ORCA = "/opt/orca/orca-ide";

let fixture: GcInstallFixture;

beforeEach(() => {
  fixture = gcInstallFixture("gc-orca-install", {
    gc: { repositories: [], orca: { command: ORCA } },
  });
});
afterEach(() => fixture.dispose());

test("removing the last repository keeps the job while the terminal kind is enabled", () => {
  const text = fixture.preview([]);
  expect(text).not.toContain("job is removed");
  expect(text).toContain(ORCA);
});

test("machine-wide removal withdraws the terminal kind's authority", () => {
  const text = fixture.preview(["--machine"]);
  expect(text).toContain("job is removed");
  expect(text).not.toContain(ORCA);
});
