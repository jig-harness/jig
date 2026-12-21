// Scope: what the Merge pane says of a pressed merge that has not gone yet.
import { expect, test } from "bun:test";
import type { MergeControl } from "@jig/protocol/contract";
import { status } from "../merge-actions.ts";

function pressed(
  waitReason?: { reason: string; host: string },
  waitsFor: MergeControl["waitsFor"] = [],
): MergeControl {
  return {
    workId: "pull:github.com:1001:9",
    repoId: "sample/widgets",
    prNumber: 9,
    evidenceRevision: 3,
    button: "none",
    whenReady: "unavailable",
    waitsFor,
    wish: {
      requestId: "request-9",
      mode: "merge",
      stage: "waiting",
      askedBy: "octo",
      askedAtMs: 1,
      endsAtMs: 2,
      headSha: "a".repeat(40),
      ...(waitReason ? { waitReason } : {}),
    },
  } as MergeControl;
}

test("a pressed merge that a host holds back says why", () => {
  expect(status(pressed({ reason: "rules-blocked", host: "builder" }))).toEqual(
    [
      "Held up",
      "Requested by octo. A branch rule on GitHub is not met yet: a review, a check or an update from the base. Open the pull request on GitHub to see which.",
    ],
  );
});

test("a reason the page doesn't know says so and names the host", () => {
  const [heading, text] = status(
    pressed({ reason: "newer-reason", host: "builder" }),
  );
  expect(heading).toBe("Held up");
  expect(text).toContain("The host builder");
  expect(text).toContain("newer-reason");
});

test("without a reason, as from an older host or Hub, it is in line", () => {
  expect(status(pressed())).toEqual([
    "In line",
    "Requested by octo. Waiting for the previous merge.",
  ]);
});

test("the Hub's own waits come before the host's reason", () => {
  expect(
    status(pressed({ reason: "rules-blocked", host: "builder" }, ["checks"])),
  ).toEqual(["In line", "Requested by octo. Waiting for checks to finish."]);
});

test("a reservation that ran out with a host's reason is held up, not sending", () => {
  const item = pressed({ reason: "draft", host: "builder" });
  const wish = { ...item.wish, stage: "sending" } as MergeControl["wish"];
  expect(status({ ...item, ...(wish ? { wish } : {}) })[0]).toBe("Held up");
  expect(status(pressed())[0]).toBe("In line");
});
