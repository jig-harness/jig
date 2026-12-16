import { expect, test } from "bun:test";
import { relayWorkItems } from "./relay-model.ts";
import { prioritizeMergeWork, visibleWork } from "./work-view.ts";
import { relayWorkLine } from "../fixture-relay-work.ts";

test("a local merge move is reflected by its corresponding Work rows", () => {
  const items = relayWorkItems(relayWorkLine());
  const rows = visibleWork(
    items,
    { query: "", repo: "", sort: "priority" },
    Date.now(),
  );
  const [first, second] = rows.filter((item) => item.prNumber !== null);
  if (!first || !second) throw new Error("Missing ready work rows");
  const moved = prioritizeMergeWork(rows, [
    `${second.repo.toLowerCase()}#${second.prNumber}`,
    `${first.repo.toLowerCase()}#${first.prNumber}`,
  ]);
  expect(moved.indexOf(second)).toBeLessThan(moved.indexOf(first));
});
