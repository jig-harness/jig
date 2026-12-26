import { expect, test } from "bun:test";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { refusesWork } from "./hub.ts";

test.each([
  ["stale-revision", true],
  ["stale-evidence", true],
  // The Hub also says it of a work's repository.
  ["outside-scope", true],
  ["credential-revoked", false],
  ["incarnation-fenced", false],
  ["credential-suspended", false],
  ["instance-mismatch", false],
  // Asked again a few times first, so by then the host's clock is wrong.
  ["signature-expired", false],
])("whether %s is about the work and not its host: %p", (code, isWork) => {
  expect(refusesWork(new HubRefusal(code, "No"))).toBe(isWork);
});

test("an error that is no refusal is about no work", () => {
  expect(refusesWork(new TypeError("A mistake"))).toBe(false);
});
