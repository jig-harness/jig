/**
 * Ready pull requests as waits: a drive ending converged opens one, a ready
 * notice names its lane, a follow-up's start or a re-drive's start ends it
 * (merged, or readiness lost with its cause), a delegated merge clears it
 * without a person, forge facts time the end exactly or affirm it still
 * waits, a merge no wait led to is an unseen wait, and a wait with no end
 * seen counts in the upper bound only.
 */
import { describe, expect, it } from "bun:test";
import { lostCause, readyEpisodes } from "./ready.ts";
import { ended, event, HOUR, MINUTE, rowsOf, T0 } from "./test-rows.ts";

const drive = (launch: number, reason?: string, cls = "converged") =>
  ended({
    launch,
    minutes: 30,
    stage: "rearm",
    target: "PR #7",
    class: cls,
    ...(reason === undefined ? {} : { reason }),
  });
const followup = (launch: number) =>
  ended({ launch, minutes: 20, stage: "followup", target: "PR #7" });
const ready = (at: number, lane: string) =>
  event({
    at,
    event: "ready",
    stage: "rearm",
    target: "PR #7",
    reason: `ready to merge, ${lane}: converged`,
  });

describe("lostCause", () => {
  it("reads the re-drive cause, and a drive with none is a re-arm", () => {
    expect(
      lostCause(
        "exit 0 (converged); re-drive of a stale converged pull request: conflicting with its base",
      ),
    ).toBe("conflict");
    expect(
      lostCause(
        "exit 0 (converged); re-drive of a stale converged pull request: head abc1234 past the verified head def5678",
      ),
    ).toBe("head moved");
    expect(
      lostCause(
        "exit 0 (converged); re-drive of a drive that stalled: stopped 14, stalled",
      ),
    ).toBe("other");
    expect(lostCause("exit 0 (converged)")).toBe("re-armed");
  });
});

describe("readyEpisodes", () => {
  it("opens a wait when a drive ends converged and ends it at the follow-up's start", () => {
    const [wait] = readyEpisodes(
      rowsOf(drive(T0), followup(T0 + 3 * HOUR)),
      [],
      null,
    );
    expect(wait).toMatchObject({
      source: "ready",
      cause: "lane unrecorded",
      family: "review",
      openMs: T0 + 30 * MINUTE,
      closeMs: T0 + 3 * HOUR,
      closedBy: "merged",
      closeBounded: true,
    });
  });

  it("names the lane from a ready notice and counts one merge however often a follow-up starts", () => {
    const waits = readyEpisodes(
      rowsOf(
        drive(T0),
        ready(T0 + HOUR, "approve-first"),
        followup(T0 + 3 * HOUR),
        followup(T0 + 5 * HOUR),
      ),
      [],
      null,
    );
    expect(waits.map((w) => [w.cause, w.closedBy])).toEqual([
      ["approve-first", "merged"],
    ]);
  });

  it("ends a wait at a re-drive's start as lost readiness, with its cause and cost", () => {
    const reason =
      "exit 0 (converged); re-drive of a stale converged pull request: conflicting with its base";
    const waits = readyEpisodes(
      rowsOf(drive(T0), drive(T0 + 4 * HOUR, reason), followup(T0 + 6 * HOUR)),
      [],
      null,
    );
    expect(waits.map((w) => [w.closedBy, w.lostCause, w.redriveMs])).toEqual([
      ["lost readiness", "conflict", 30 * MINUTE],
      ["merged", undefined, undefined],
    ]);
  });

  it("clears a delegated merge without a person", () => {
    const merged = event({
      at: T0 + 2 * HOUR,
      event: "delegated merge merged",
      stage: "merge",
      target: "PR #7",
    });
    const [wait] = readyEpisodes(rowsOf(drive(T0), merged), [], null);
    expect(wait).toMatchObject({
      closedBy: "delegated merge",
      family: "self-clearing",
      closeBounded: false,
    });
  });

  it("opens no wait for a notice delivered after the merge", () => {
    const waits = readyEpisodes(
      rowsOf(drive(T0), followup(T0 + HOUR), ready(T0 + 5 * HOUR, "merge-now")),
      [],
      null,
    );
    expect(waits).toHaveLength(1);
  });

  it("times the end from forge facts, and a fact that the pull request is open affirms the wait", () => {
    const merged = {
      repo: "example/app",
      number: 7,
      mergedMs: T0 + 2 * HOUR,
      closedMs: T0 + 2 * HOUR,
    };
    const [exact] = readyEpisodes(
      rowsOf(drive(T0), followup(T0 + 3 * HOUR)),
      [merged],
      null,
    );
    expect(exact).toMatchObject({
      closeMs: T0 + 2 * HOUR,
      closedBy: "merged",
      closeBounded: false,
    });
    const open = {
      repo: "example/app",
      number: 7,
      mergedMs: null,
      closedMs: null,
    };
    const [still] = readyEpisodes(rowsOf(drive(T0)), [open], null);
    expect(still?.closeMs).toBeNull();
    expect(still?.endUnseen).toBeUndefined();
  });

  it("counts a wait with no end seen in the upper bound only", () => {
    const [wait] = readyEpisodes(rowsOf(drive(T0)), [], null);
    expect(wait?.endUnseen).toBe(true);
  });

  it("keeps a merge no wait led to as unseen, begun no earlier than a drive's start that lost readiness or the assumed limit", () => {
    const parkedClose = event({
      at: T0 + HOUR,
      event: "need-closed",
      stage: "line",
      target: "PR #7",
    });
    const [after] = readyEpisodes(
      rowsOf(parkedClose, followup(T0 + 4 * HOUR)),
      [],
      null,
    );
    expect(after).toMatchObject({
      unseen: true,
      openMs: T0 + 4 * HOUR,
      closeMs: T0 + 4 * HOUR,
      earliestOpenMs: null,
    });
    const lost = drive(T0 + HOUR, undefined, "stalled");
    const [bounded] = readyEpisodes(
      rowsOf(lost, followup(T0 + 4 * HOUR)),
      [],
      null,
    );
    expect(bounded?.earliestOpenMs).toBe(T0 + HOUR);
    const [alone] = readyEpisodes(rowsOf(followup(T0 + 4 * HOUR)), [], null);
    expect(alone?.earliestOpenMs).toBeNull();
    const [limited] = readyEpisodes(
      rowsOf(followup(T0 + 4 * HOUR)),
      [],
      2 * HOUR,
    );
    expect(limited?.earliestOpenMs).toBe(T0 + 2 * HOUR);
  });

  it("keeps a forge fact for a pull request no row names as an unseen wait", () => {
    const merged = {
      repo: "example/app",
      number: 8,
      mergedMs: T0 + 2 * HOUR,
      closedMs: T0 + 2 * HOUR,
    };
    const waits = readyEpisodes(
      rowsOf(drive(T0), followup(T0 + 3 * HOUR)),
      [merged],
      null,
    );
    expect(waits).toContainEqual(
      expect.objectContaining({
        target: "PR #8",
        unseen: true,
        closeMs: T0 + 2 * HOUR,
      }),
    );
  });
});
