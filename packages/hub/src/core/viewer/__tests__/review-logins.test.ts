import { expect, test } from "bun:test";
import type { AccessPart, ViewerAccess } from "../ports.ts";
import { reviewLoginsOf } from "../review-logins.ts";

const part = (
  repository: string,
  capabilities: AccessPart["capabilities"],
): NonNullable<ViewerAccess["parts"]>[number] => ({
  repositories: [repository],
  capabilities,
  fleetScope: "none",
  visibleHostIds: [],
});
const access = (over: Partial<ViewerAccess>) =>
  ({
    repositories: ["acme/app", "labs/site"],
    capabilities: ["work.read"],
    ...over,
  }) as ViewerAccess;
const at = (id: string, ...owners: string[]) => ({
  source: "github.com",
  id,
  owners,
});

test("a login recorded for an owner whose work the person cannot read says nothing about another", () => {
  // Their own terms give Health at one owner, a group gives Work at the other.
  const elsewhere = access({
    parts: [
      part("acme/app", ["health.read"]),
      part("labs/site", ["work.read"]),
    ],
    forgeLogins: { acme: "alice" },
  });
  expect(reviewLoginsOf(elsewhere)).toEqual([]);
  // Nor does stating the same login once more, without an owner.
  const workIdentities = [{ source: "github.com", id: "alice" }];
  expect(reviewLoginsOf({ ...elsewhere, workIdentities })).toEqual([]);
});

test("each login names only the owners whose work the person may read", () => {
  const forgeLogins = { acme: "Alice", labs: "alice-labs", gone: "alice" };
  expect(reviewLoginsOf(access({ forgeLogins }))).toEqual([
    at("alice", "acme"),
    at("alice-labs", "labs"),
  ]);
  expect(reviewLoginsOf(access({ forgeLogin: "alice" }))).toEqual([
    at("alice", "acme", "labs"),
  ]);
  expect(
    reviewLoginsOf(access({ forgeLogin: "alice", repositories: [] })),
  ).toEqual([]);
});
