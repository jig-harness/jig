import { describe, expect, it } from "bun:test";
import {
  encodeEpicAcceptClaim,
  encodeEpicAcceptRequest,
  epicDescHash,
} from "../../shared/epic-closure.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import type { CommentFact } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import {
  claimEpicAcceptance,
  endOfEpicRecord,
  settleEpicRecordClaim,
  settleKnownEpicClaims,
  type EpicClaimTracker,
} from "../lib/epic-acceptance-claims.ts";
import { readAcceptanceComments } from "../lib/epic-acceptance-decision.ts";
import { launchRecord } from "./launch-record-fixture.ts";

const KEY = "#8";
const HOST = epicDescHash("this host");
const FOREIGN = epicDescHash("another host");
const BINDING = {
  childWatermark: epicDescHash("children"),
  epicDescHash: epicDescHash("scope"),
};

function fixture() {
  const start = currentMs();
  const time = (ms: number) => isoFromMs(start + ms);
  const comments: CommentFact[] = [];
  const author = { id: "reader", name: "Writer" };
  const changes: string[] = [];
  const add = (body: string, createdAt = time(0)) => {
    const id = String(comments.length + 1);
    const entry = {
      id,
      body,
      createdAt,
      trusted: true,
      authorRepositoryWriter: true,
      author,
      url: `https://example.test/epics/8#comment-${id}`,
    };
    comments.push(entry);
    return entry;
  };
  const tracker: EpicClaimTracker = {
    viewer: async () => author,
    issueComments: async () => ({ uuid: "epic-id", comments: [...comments] }),
    postComment: async (_, body) => {
      add(body);
      changes.push("posted");
    },
    editComment: async (_, id, edited) => {
      const current = comments.find((comment) => comment.id === id);
      if (current === undefined) throw new Error("comment missing");
      current.body = edited;
      current.editedAt = time(1000);
      changes.push("edited");
    },
  };
  return {
    tracker,
    add,
    comments,
    changes,
    time,
    start,
    claim: (launchId: string, host = HOST) =>
      add(
        encodeEpicAcceptClaim(
          { key: KEY, writer: { host }, at: time(0) },
          { ...BINDING, launchId, host, leaseExpiresAt: time(60_000) },
        ),
      ),
  };
}

const inputs = () => ({
  key: KEY,
  host: HOST,
  launchId: "launch",
  binding: BINDING,
  requestUrl: null,
  passDeadlineSec: 60,
  signal: AbortSignal.timeout(1000),
});

function read(comments: CommentFact[]) {
  const got = readAcceptanceComments(KEY, comments);
  if (!got.ok) throw new Error(got.failure.reason);
  return got.value;
}

describe("the tracker reservation of an epic acceptance pass", () => {
  it("writes a requested pass's consumption before it returns the first verified claim", async () => {
    const f = fixture();
    const request = f.add(
      encodeEpicAcceptRequest(
        { key: KEY, writer: { host: HOST }, at: f.time(-1000) },
        BINDING,
      ),
      f.time(-1000),
    );
    const got = await claimEpicAcceptance(f.tracker, {
      ...inputs(),
      requestUrl: request.url,
    });
    expect(got.ok && got.value.payload.requestUrl).toBe(request.url);
    expect(got.ok && got.value.comment.id).toBe("2");
    expect(
      got.ok && parseMs(got.value.payload.leaseExpiresAt) - f.start,
    ).toBeGreaterThan(60_000);
    expect(f.changes).toEqual(["posted"]);
  });

  it("stands down behind a concurrent earlier claim and marks its own loss", async () => {
    const f = fixture();
    const post = f.tracker.postComment;
    f.tracker.postComment = async (issue, body, bound) => {
      f.claim("earlier", FOREIGN);
      await post(issue, body, bound);
    };
    expect((await claimEpicAcceptance(f.tracker, inputs())).ok).toBe(false);
    expect(read(f.comments).claims[1]?.payload).toMatchObject({
      stoodDown: true,
      outcome: "died",
    });
    expect(f.changes).toEqual(["posted", "edited"]);
  });

  it("does not write a claim once owner permission is refused", async () => {
    const f = fixture();
    const got = await claimEpicAcceptance(f.tracker, {
      ...inputs(),
      permit: async () => false,
    });
    expect(got.ok).toBe(false);
    expect(f.changes).toEqual([]);
  });

  it("settles ended and missing own launch records, leaving other hosts' claims alone", async () => {
    const f = fixture();
    f.claim("exited");
    f.claim("gone");
    f.claim("foreign", FOREIGN);
    const terminal = {
      record: launchRecord("exited", {
        action: "epic-accept",
        pr: null,
        item: KEY,
      }),
      state: {
        kind: "ended" as const,
        process: null,
        exit: { at: f.time(1000), code: 0, signal: null },
      },
      result: null,
    };
    const settled = await settleKnownEpicClaims(f.tracker, {
      key: KEY,
      host: HOST,
      claims: read(f.comments).claims,
      records: [terminal],
      nowMs: f.start + 1000,
      signal: inputs().signal,
    });
    expect(settled.failures).toEqual([]);
    expect(settled.records.sort()).toEqual(["exited", "gone"]);
    expect(
      read(f.comments).claims.map((claim) => claim.payload.outcome),
    ).toEqual(["ended", "died", undefined]);
    const again = await settleKnownEpicClaims(f.tracker, {
      key: KEY,
      host: HOST,
      claims: read(f.comments).claims,
      records: [terminal],
      nowMs: f.start + 2000,
      signal: inputs().signal,
    });
    expect(again.failures).toEqual([]);
    expect(f.changes).toEqual(["edited", "edited"]);
  });

  it("posts one claim only when this login's write permission is not verified", async () => {
    const f = fixture();
    const post = f.tracker.postComment;
    f.tracker.postComment = async (issue, body, bound) => {
      await post(issue, body, bound);
      const last = f.comments.at(-1);
      if (last !== undefined)
        Object.assign(last, {
          trusted: false,
          authorRepositoryWriter: false,
          self: true,
        });
    };
    expect((await claimEpicAcceptance(f.tracker, inputs())).ok).toBe(false);
    expect((await claimEpicAcceptance(f.tracker, inputs())).ok).toBe(false);
    expect(f.changes).toEqual(["posted"]);
  });

  it("stops settling a record whose claim is gone or ended by its lease", async () => {
    const f = fixture();
    const settle = (comment: string, leaseExpiresAt: string) =>
      settleEpicRecordClaim(
        f.tracker,
        {
          record: launchRecord("launch", {
            action: "epic-accept",
            pr: null,
            item: KEY,
            epicAccept: { comment, leaseExpiresAt, defaultBranch: "main" },
          }),
          state: {
            kind: "ended",
            process: null,
            exit: { at: f.time(0), code: 0, signal: null },
          },
          result: null,
        },
        HOST,
        inputs().signal,
      );
    expect((await settle("deleted", f.time(60_000))).ok).toBe(true);
    const claim = f.claim("launch");
    claim.trusted = false;
    expect((await settle(claim.id, f.time(60_000))).ok).toBe(false);
    expect((await settle(claim.id, f.time(-1))).ok).toBe(true);
    expect(f.changes).toEqual([]);
  });

  it("counts a session that failed as it started as a launch that died", () => {
    const record = launchRecord("walled", {
      action: "epic-accept",
      pr: null,
      item: KEY,
    });
    const at = "2026-12-01T10:00:00.000Z";
    const end = (startup?: "quota") =>
      endOfEpicRecord(
        {
          record,
          state: {
            kind: "ended",
            process: null,
            exit: {
              at,
              code: 1,
              signal: null,
              ...(startup === undefined ? {} : { startup }),
            },
          },
          result: null,
        },
        at,
      );
    expect(end("quota")).toEqual({
      state: "died",
      at,
    });
    expect(end()).toMatchObject({ state: "ended" });
  });
});
