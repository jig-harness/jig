import { describe, expect, it } from "bun:test";
import {
  encodeEpicAcceptanceMeta,
  encodeEpicAcceptClaim,
  encodeEpicAcceptRequest,
  epicDescHash,
  type EpicVerdict,
} from "../../shared/epic-closure.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { CommentFact } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { commentFacts } from "../../skills/do-item/scripts/lib/tracker/linear-comments.ts";
import {
  acceptanceDecision,
  readAcceptanceComments,
  winningEpicClaims,
} from "../lib/epic-acceptance-decision.ts";

const KEY = "#10";
const HOST = epicDescHash("host");
const BINDING = {
  childWatermark: epicDescHash("children"),
  epicDescHash: epicDescHash("description"),
};
const START = parseMs("2026-12-01T10:00:00Z");
const at = (seconds: number) => isoFromMs(START + seconds * 1000);
const header = (seconds: number) => ({
  key: KEY,
  writer: { login: "writer", host: HOST },
  at: at(seconds),
});

function comment(body: string, seconds: number): CommentFact & { url: string } {
  return {
    id: String(seconds),
    url: `https://example.test/epics/10#comment-${seconds}`,
    body,
    createdAt: at(seconds),
    trusted: true,
    authorRepositoryWriter: true,
  };
}

function verdict(kind: EpicVerdict, seconds: number): CommentFact {
  const body = encodeEpicAcceptanceMeta(header(seconds), {
    ...BINDING,
    verdict: kind,
    baseHead: "1".repeat(40),
    children: {
      completed: ["#11"],
      abandoned: [],
      open: [],
      personTails: [],
      ordinaryTails: [],
    },
    statusEntries: { plan: null, roadmap: null },
    manualOps: false,
  });
  return comment(`${body}\n<!-- epic-acceptance-verdict: ${kind} -->`, seconds);
}

const request = (seconds: number) =>
  comment(encodeEpicAcceptRequest(header(seconds), BINDING), seconds);

function claim(
  seconds: number,
  requestUrl: string | null = null,
  end?: ["died" | "ended", number],
): CommentFact {
  return {
    ...comment(
      encodeEpicAcceptClaim(header(seconds), {
        ...BINDING,
        host: HOST,
        launchId: `record-${seconds}`,
        leaseExpiresAt: at(seconds + 10),
        requestUrl,
        ...(end === undefined ? {} : { outcome: end[0], endedAt: at(end[1]) }),
      }),
      seconds,
    ),
    ...(end === undefined ? {} : { editedAt: at(end[1]) }),
  };
}

function read(comments: CommentFact[]) {
  const outcome = readAcceptanceComments(KEY, comments);
  if (!outcome.ok) throw new Error(outcome.failure.reason);
  return outcome.value;
}

const plan = (comments: CommentFact[], now: number, enabled = true) =>
  acceptanceDecision(read(comments), BINDING, parseMs(at(now)), enabled);

describe("finished epic acceptance decisions", () => {
  it("only plans a pass when the owner host enables it", () => {
    expect(plan([], 0)).toEqual({ kind: "launch", requestUrl: null });
    expect(plan([], 0, false)).toMatchObject({
      kind: "need",
      cause: "epic-acceptance-needed",
    });
  });

  it.each([
    ["ACCEPT", "epic-acceptance-ready"],
    ["ACCEPT-WITH-FOLLOWUPS", "epic-acceptance-followups"],
    ["REJECT", "epic-acceptance-rejected"],
  ] as const)("frames %s for the person", (kind, cause) => {
    expect(plan([verdict(kind, 1)], 2)).toMatchObject({ kind: "need", cause });
  });

  it("supersedes a past rejection when the description or child facts move", () => {
    const reading = read([verdict("REJECT", 1)]);
    for (const binding of [
      { ...BINDING, epicDescHash: epicDescHash("changed scope") },
      { ...BINDING, childWatermark: epicDescHash("changed child") },
    ]) {
      expect(
        acceptanceDecision(reading, binding, parseMs(at(2)), true),
      ).toEqual({
        kind: "launch",
        requestUrl: null,
      });
    }
  });

  it("keeps a request posted during an active claim for the next window", () => {
    const rerun = request(3);
    const earlier = verdict("REJECT", 1);
    expect(plan([earlier, claim(2), rerun], 4)).toMatchObject({ kind: "wait" });
    expect(plan([earlier, claim(2, null, ["ended", 5]), rerun], 6)).toEqual({
      kind: "launch",
      requestUrl: rerun.url,
    });
    expect(plan([earlier, claim(2), rerun], 12)).toEqual({
      kind: "launch",
      requestUrl: rerun.url,
    });
  });

  it("retries a request once after a death or expiry and leaves it consumed", () => {
    const rerun = request(3);
    const earlier = verdict("ACCEPT", 1);
    const first = claim(4, rerun.url, ["died", 5]);
    expect(plan([earlier, rerun, first], 6)).toEqual({
      kind: "launch",
      requestUrl: rerun.url,
    });
    expect(
      plan([earlier, rerun, first, claim(7, rerun.url)], 17),
    ).toMatchObject({ kind: "need", cause: "epic-acceptance-needed" });
    const newer = request(18);
    expect(
      plan([earlier, rerun, first, claim(7, rerun.url), newer], 19),
    ).toEqual({ kind: "launch", requestUrl: newer.url });
  });

  it("spends an ended pass without a verdict without reusing its prior verdict", () => {
    const rerun = request(3);
    expect(
      plan([verdict("REJECT", 1), rerun, claim(4, rerun.url, ["ended", 5])], 6),
    ).toMatchObject({ kind: "need", cause: "epic-acceptance-needed" });
    expect(plan([claim(2, null, ["ended", 3])], 4)).toMatchObject({
      kind: "need",
      cause: "epic-acceptance-needed",
    });
  });

  it("honors a newer verified verdict even if its claim died", () => {
    const rerun = request(2);
    expect(
      plan([rerun, claim(3, rerun.url, ["died", 5]), verdict("ACCEPT", 4)], 6),
    ).toMatchObject({ kind: "need", cause: "epic-acceptance-ready" });
  });

  it("does not fall back to an old verdict when a newer author's permission is unreadable", () => {
    const invalid = {
      ...verdict("ACCEPT", 3),
      trusted: false,
      unverifiedAuthority: true,
      authorRepositoryWriter: null,
    };
    expect(plan([verdict("ACCEPT", 1), invalid], 4)).toEqual({
      kind: "launch",
      requestUrl: null,
    });
    expect(plan([invalid, claim(4), claim(14)], 24)).toMatchObject({
      kind: "need",
      cause: "epic-acceptance-needed",
    });
  });

  it("ignores re-run requests that were edited or left without write permission", () => {
    const edited = { ...request(2), editedAt: at(3) };
    const outsider = { ...request(4), authorRepositoryWriter: false };
    expect(plan([verdict("REJECT", 1), edited, outsider], 5)).toMatchObject({
      kind: "need",
      cause: "epic-acceptance-rejected",
    });
  });

  it("waits a day, and no longer, for the author of a re-run request to read", () => {
    const comments = [
      verdict("REJECT", 1),
      { ...request(4), authorRepositoryWriter: null },
    ];
    const day = 24 * 60 * 60 * 1000;
    expect(
      readAcceptanceComments(KEY, comments, { nowMs: START + day }).ok,
    ).toBe(false);
    const later = readAcceptanceComments(KEY, comments, {
      nowMs: START + day + 5000,
    });
    expect(later.ok && later.value.requests).toEqual([]);
  });

  it("keeps the first concurrent claim and never spends a loser's request", () => {
    const rerun = request(3);
    const comments = [claim(2, null, ["died", 7]), rerun, claim(4, rerun.url)];
    expect(
      winningEpicClaims(read(comments).claims).map((c) => c.payload.launchId),
    ).toEqual(["record-2"]);
    expect(plan(comments, 8)).toEqual({
      kind: "launch",
      requestUrl: rerun.url,
    });
  });

  it("does not let the verdict of a pass that was already running answer a later request", () => {
    const rerun = request(3);
    const running = claim(2, null, ["ended", 5]);
    expect(plan([running, rerun, verdict("REJECT", 4)], 6)).toEqual({
      kind: "launch",
      requestUrl: rerun.url,
    });
    // A pass that claimed the request answers it.
    expect(
      plan(
        [
          running,
          rerun,
          verdict("REJECT", 4),
          claim(6, rerun.url, ["ended", 8]),
          verdict("ACCEPT", 7),
        ],
        9,
      ),
    ).toMatchObject({ kind: "need", cause: "epic-acceptance-ready" });
    // So does a person's own review once that pass has ended.
    expect(plan([running, rerun, verdict("ACCEPT", 6)], 7)).toMatchObject({
      kind: "need",
      cause: "epic-acceptance-ready",
    });
  });

  it("asks for a person instead of claiming again when this login's claim counts for nobody", () => {
    for (const permission of [
      { authorRepositoryWriter: false },
      { authorRepositoryWriter: null, ownReadBack: true },
    ])
      expect(
        plan([{ ...claim(1), trusted: false, self: true, ...permission }], 20),
      ).toMatchObject({
        kind: "need",
        cause: "epic-acceptance-needed",
        reason: expect.stringContaining("write permission"),
      });
    // Another login's claim without write permission is nobody's business.
    expect(
      plan(
        [{ ...claim(1), trusted: false, authorRepositoryWriter: false }],
        20,
      ),
    ).toMatchObject({ kind: "launch" });
  });

  it.each([
    [
      "an unverified author",
      { ...claim(1), trusted: false, authorRepositoryWriter: null },
    ],
    ["an unreadable record", { ...claim(1), editedAt: at(2) }],
  ])("waits a day, and no longer, on a claim with %s", (_, unreadable) => {
    const day = 24 * 60 * 60 * 1000;
    expect(
      readAcceptanceComments(KEY, [unreadable], { nowMs: START + day }).ok,
    ).toBe(false);
    const later = readAcceptanceComments(KEY, [unreadable], {
      nowMs: START + day + 2000,
    });
    if (!later.ok) throw new Error(later.failure.reason);
    expect(later.value.claims).toEqual([]);
    // Another claim would go the way of this one, so a person is asked.
    expect(
      acceptanceDecision(later.value, BINDING, START + day + 2000, true),
    ).toMatchObject({ kind: "need", cause: "epic-acceptance-needed" });
  });

  it.each([
    ["a guest", { id: "u2", name: "Visitor", guest: true }, 1],
    ["no named user", null, 24 * 60 * 60 + 1],
  ])(
    "knows its own claim by its host on a tracker that names %s as its author",
    (_, user, seconds) => {
      const posted = claim(0);
      const nowMs = START + seconds * 1000;
      const comments = commentFacts(
        [{ id: "c1", body: posted.body, createdAt: posted.createdAt, user }],
        KEY,
        "ENG",
      );
      const decided = (host: string) => {
        const got = readAcceptanceComments(KEY, comments, { host, nowMs });
        if (!got.ok) throw new Error(got.failure.reason);
        return acceptanceDecision(got.value, BINDING, nowMs, true);
      };
      // A second claim would be no more verified than this one.
      expect(decided(HOST)).toMatchObject({
        kind: "need",
        cause: "epic-acceptance-needed",
      });
      if (user !== null)
        expect(decided(epicDescHash("another host"))).toMatchObject({
          kind: "launch",
        });
    },
  );

  it("says why no further launch can supply a verdict", () => {
    const reason = (comments: CommentFact[], now: number) => {
      const decision = plan(comments, now);
      return decision.kind === "need" &&
        decision.cause === "epic-acceptance-needed"
        ? decision.reason
        : null;
    };
    expect(reason([claim(1), claim(12)], 24)).toContain("two launches");
    expect(reason([claim(1, null, ["ended", 2])], 3)).toContain("pass ended");
    const unverified = {
      ...verdict("ACCEPT", 2),
      trusted: false,
      unverifiedAuthority: true,
      authorRepositoryWriter: null,
    };
    expect(reason([claim(1, null, ["ended", 3]), unverified], 4)).toContain(
      "does not count",
    );
  });
});
