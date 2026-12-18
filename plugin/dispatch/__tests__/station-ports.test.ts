/**
 * The steps the tick takes on a person's answer refuse, naming why, when a
 * fact that makes them safe no longer holds: the stage is off, the labels
 * cannot carry a re-arm, an open pull request carries the item, a session
 * holds it; and a release moves the item only when none of those stops it.
 */
import { claimedLaunchRoot } from "./plan-input-fixtures.ts";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureIdentity } from "../../shared/liveness.ts";
import { ok } from "../../shared/outcome.ts";
import type { SharedRecords } from "../../shared/records/shared.ts";
import type {
  CommentFact,
  Tracker,
  TrackerUser,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { releaseEnded } from "../lib/actions/pickup-hold.ts";
import { DEFAULT_LABELS } from "../lib/labels.ts";
import {
  type LaunchClaim,
  type LaunchRecord,
  readLaunches,
} from "../lib/launches.ts";
import { readEnded, recordExit, writeRecord } from "../lib/launches.ts";
import type { SessionsReport, Workspace } from "../lib/runtime/port.ts";
import type { SharedContext } from "../lib/shared-launches.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { stationRearmRefusal } from "../lib/sources/ledgers.ts";
import { stoppedLedger } from "./fixtures.ts";
import { type StationInputs, stationPorts } from "../lib/station-ports.ts";
import { closeStateDb } from "../lib/state.ts";
import type { DispatchSection } from "../lib/types.ts";
import type { WorkLinks } from "../../skills/followup/scripts/lib/work-links.ts";

it("offers re-arm after convergence only when the forge confirms a stale drive", async () => {
  const noBase = async () => {
    throw new Error("unexpected base read");
  };
  const verifiedSha = "a".repeat(40);
  const ledger = stoppedLedger(7, DRIVE_EXIT.CONVERGED, { verifiedSha });
  const changed = { headRefOid: "b".repeat(40), mergeable: "MERGEABLE" };
  expect(await stationRearmRefusal(ledger, changed, noBase)).toBeNull();
  expect(
    await stationRearmRefusal(
      ledger,
      { ...changed, headRefOid: verifiedSha },
      noBase,
    ),
  ).not.toBeNull();
  expect(
    await stationRearmRefusal(
      ledger,
      { ...changed, mergeable: "UNKNOWN" },
      noBase,
    ),
  ).not.toBeNull();
  expect(await stationRearmRefusal(ledger, {}, noBase)).not.toBeNull();
});

it("checks the live base before re-arming a conflicting converged drive", async () => {
  const ledger = stoppedLedger(7, DRIVE_EXIT.CONVERGED, {
    verifiedSha: "a".repeat(40),
  });
  const pull = {
    headRefOid: "b".repeat(40),
    mergeable: "CONFLICTING",
    baseRefName: "main",
  };
  expect(
    await stationRearmRefusal(ledger, pull, async (branch) => {
      expect(branch).toBe("main");
      return { oid: "c".repeat(40) };
    }),
  ).toBeNull();
  expect(
    await stationRearmRefusal(ledger, pull, async () => ({
      unreadable: "offline",
    })),
  ).toContain("offline");
});

const FREE: SessionsReport = { ok: true, source: "test", workspaces: [] };

function inputs(fields: Partial<StationInputs> = {}): StationInputs & {
  moved: string[];
} {
  const moved: string[] = [];
  const tracker = {
    getIssue: async () => ({ state: { name: "In Progress", type: "started" } }),
    transition: async (key: string, state: string) => {
      moved.push(`${key} ${state}`);
    },
  } as unknown as Tracker;
  const links: WorkLinks = { itemsOf: () => null, prsOf: () => [] };
  return {
    moved,
    repo: {
      path: "/srv/work/web",
      slug: "example-org/web",
      defaultBranch: "main",
    },
    enabled: new Set(["pickup", "followup", "rearm"]),
    section: {
      states: ["todo"],
      labels: { ...DEFAULT_LABELS, enabled: false },
    } as unknown as DispatchSection,
    shared: {} as SharedContext,
    login: "drive-bot",
    tracker,
    issueRepository: "example-org/web",
    links,
    sessions: async () => FREE,
    ...fields,
  };
}

const reasonOf = (
  r: { ok: boolean } & ({ failure: { reason: string } } | object),
) => ("failure" in r ? r.failure.reason : null);

let batchRoots: string[] = [];
afterEach(() => {
  for (const root of batchRoots) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
  batchRoots = [];
});

function batchRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "jig-carried-batch-"));
  batchRoots.push(root);
  return root;
}

/** An ended batch pickup of #513, #514 and #515 whose question names no member, its pass having claimed `claimed`. */
function wholeBatchRecord(root: string, claimed: string[]): string {
  const record = {
    version: 1,
    id: "20261112T164041Z-carried",
    token: "t",
    account: "a",
    action: "pickup",
    repo: "example-org/web",
    repoPath: "/srv/work/web",
    configDir: "/tmp",
    facts: "f",
    vendor: "claude",
    item: "#513",
    pr: null,
    workspace: null,
    createdAt: "2026-11-12T16:40:41.000Z",
    wallBackoffMs: 0,
    replaces: null,
    attempts: [],
    released: false,
    claimedItems: claimed,
    batchItems: [
      { key: "#513", person: "writer" },
      { key: "#514", person: "writer" },
      { key: "#515", person: "writer" },
    ],
  };
  writeRecord(record as never, root);
  recordExit(
    record.id,
    {
      at: "2026-11-12T17:00:00Z",
      code: 0,
      signal: null,
      said: "Question: Should the batch follow the shared approach?\n",
    },
    root,
  );
  return record.id;
}

const STARTED = { name: "In Progress", type: "started" };
const PR_OPEN = { name: "PR Open", type: "started" };
const TODO = { name: "Todo", type: "unstarted" };
const CARRIED: WorkLinks = {
  itemsOf: () => null,
  prsOf: (item) => (item === "#513" ? [{ number: 793, url: "u" }] : []),
};

/** A tracker reading each key in the state `states` names, else Todo, and naming PR Open its `pr_open`; `reads` lists the keys it read. */
function batchTracker(states: Record<string, { name: string; type: string }>): {
  tracker: Tracker;
  reads: string[];
} {
  const reads: string[] = [];
  const tracker = {
    getIssue: async (key: string) => {
      reads.push(key);
      return { identifier: key, state: states[key] ?? TODO, nativeType: null };
    },
    stateName: (state: string) => (state === "pr_open" ? "PR Open" : "Todo"),
    transition: async () => undefined,
  } as unknown as Tracker;
  return { tracker, reads };
}

/** The plan's release of the batch's records with its anchor claimed, as each tick runs it before the answers. */
async function planRelease(root: string): Promise<void> {
  releaseEnded(
    (await readLaunches(root)).records,
    "example-org/web",
    new Set(["#513", "#514", "#515"]),
    new Set(["#513"]),
    new Set(),
    root,
  );
}

describe("the steps on a person's answer", () => {
  it("rechecks ownership after the reads before a follow-up marker changes", async () => {
    const calls: string[] = [];
    const end: SharedRecords["end"] = async (...args) => {
      calls.push("read to edit");
      const admission = await args[5]?.beforeWrite();
      if (admission?.ok === false) return admission;
      calls.push("edited");
      return ok(undefined);
    };
    const records = {
      list: async () => {
        calls.push("read marker");
        return ok([
          {
            id: 41,
            trusted: true,
            says: ok({
              run: "tick",
              record: "kept",
              host: null,
              owner: null,
              end: null,
            }),
          },
        ]);
      },
      release: async () => {
        calls.push("deleted");
        return ok(undefined);
      },
      end,
    } as unknown as SharedRecords;
    const port = stationPorts(
      inputs({
        shared: { records } as SharedContext,
        ownerPermit: async () => {
          calls.push("permit");
          return false;
        },
      }),
    );
    expect(reasonOf(await port.rerunFollowup(7, 41))).toContain(
      "owner permission",
    );
    expect(reasonOf(await port.doneFollowup(7, 41))).toContain(
      "owner permission",
    );
    expect(calls).toEqual([
      "read marker",
      "permit",
      "read marker",
      "read to edit",
      "permit",
    ]);
  });
  it("releases a stalled pickup's claim to the state a pickup starts from", async () => {
    const i = inputs();
    const done = await stationPorts(i).releasePickup("#513");
    expect(done).toEqual({
      ok: true,
      value: expect.stringContaining("moved #513 to todo"),
    });
    expect(i.moved).toEqual(["#513 todo"]);
  });

  it("does not release an unrecorded claim that changed after the card was formed", async () => {
    const i = inputs();
    const result = await stationPorts(i).releasePickup(
      "#513",
      null,
      "2026-11-12T16:42:00.000Z",
    );
    expect(reasonOf(result)).toContain("changed since the line verified");
    expect(i.moved).toEqual([]);
  });

  it("moves nothing for an item no longer in progress, and refuses one the tracker has completed", async () => {
    const i = inputs();
    for (const [type, moves] of [
      ["unstarted", 0],
      ["completed", 0],
    ] as const) {
      (i.tracker as unknown as { getIssue: unknown }).getIssue = async () => ({
        state: { name: "x", type },
      });
      const r = await stationPorts(i).releasePickup("#513");
      expect(r.ok).toBe(type === "unstarted");
      expect(i.moved.length).toBe(moves);
    }
  });

  it("refuses to detach a checkout whose launch stage is off", async () => {
    const r = await stationPorts(
      inputs({ enabled: new Set(["followup"]) }),
    ).detachCheckout("#513", "513", "/srv/work/web-513", "pickup");
    expect(reasonOf(r)).toContain("the pickup stage is off");
  });

  it("refuses a release the stage, a carrying pull request, an unread link or a session stops, moving nothing", async () => {
    const cases: Array<[Partial<StationInputs>, string]> = [
      [{ enabled: new Set(["followup"]) }, "the pickup stage is off"],
      [
        {
          links: {
            itemsOf: () => null,
            prsOf: () => [{ number: 793, url: "u" }],
          },
        },
        "open pull request #793 carries #513",
      ],
      [{ links: null }, "cannot be told this tick"],
      [
        {
          sessions: async () => ({
            ok: true,
            source: "test",
            workspaces: [
              {
                id: "w",
                path: "/srv/work/web-513",
                branch: "513",
                items: ["#513"],
                prs: [],
                agents: [
                  {
                    id: "a",
                    state: "working",
                    agentType: "claude",
                    since: null,
                  },
                ],
                unverifiableTerminals: 0,
                comment: "",
                unread: false,
                name: "",
              },
            ],
          }),
        },
        "a session holds #513",
      ],
      [{ tracker: null }, "the issue service did not open"],
    ];
    for (const [fields, says] of cases) {
      const i = inputs(fields);
      const refused = await stationPorts(i).releasePickup("#513");
      expect(reasonOf(refused)).toContain(says);
      expect(i.moved).toEqual([]);
    }
  });

  it("continues a whole-batch question behind an open pull request on the members waiting for its answer, reading each item once", async () => {
    const root = batchRoot();
    const id = wholeBatchRecord(root, ["#513"]);
    await planRelease(root);
    expect(readEnded(id, root)?.record.releasedItems).toBeUndefined();
    const t = batchTracker({ "#513": STARTED });
    const i = inputs({ root, tracker: t.tracker, links: CARRIED });
    const ports = stationPorts(i);
    const released = await ports.releasePickup("#513", id);
    expect(released.ok ? null : released.failure).toEqual({
      code: "carried",
      reason:
        "open pull request #793 carries #513, which keeps its claim; its claim is not released",
    });
    const continued = await ports.continueBatch?.("#513", id);
    expect(continued).toEqual({
      ok: true,
      value: {
        detail: expect.stringContaining("released #514, #515"),
        scope: ["#514", "#515"],
        anchor: "#513",
        carriedBy: "open pull request #793",
      },
    });
    expect(t.reads).toEqual(["#513", "#514", "#515"]);
    expect(i.moved).toEqual([]);
    const after = readEnded(id, root)?.record;
    expect(after?.releasedItems).toEqual(["#514", "#515"]);
    expect(after?.continuedItems).toEqual(["#514", "#515"]);
    expect(after?.released).toBe(false);
  });

  it("waits, releasing nothing, while a member another launch record holds is pending or live, though no session shows it", async () => {
    const root = batchRoot();
    const id = wholeBatchRecord(root, ["#513"]);
    await planRelease(root);
    const ended = readEnded(id, root);
    if (ended === null) throw new Error("the record did not read");
    const { claimedItems: _claimed, ...base }: LaunchRecord = ended.record;
    writeRecord(
      {
        ...base,
        id: "20261112T170500Z-pending",
        item: "#514",
        batchItems: [{ key: "#514", person: "writer" }],
      },
      root,
    );
    const t = batchTracker({ "#513": STARTED });
    const continued = await stationPorts(
      inputs({ root, tracker: t.tracker, links: CARRIED }),
    ).continueBatch?.("#513", id);
    expect(reasonOf(continued ?? { ok: true })).toContain("#514");
    expect(readEnded(id, root)?.record.releasedItems).toBeUndefined();
  });

  it("refuses a continuation whose sessions listing does not come back before the tick's deadline", async () => {
    const root = batchRoot();
    const id = wholeBatchRecord(root, ["#513"]);
    await planRelease(root);
    const t = batchTracker({ "#513": STARTED });
    const hung = new AbortController();
    const pending = stationPorts(
      inputs({
        root,
        tracker: t.tracker,
        links: CARRIED,
        sessions: () => new Promise<SessionsReport>(() => undefined),
        bound: { signal: hung.signal, deadline: Date.now() + 60_000 },
      }),
    ).continueBatch?.("#513", id);
    setTimeout(() => hung.abort(), 20);
    const refused = await pending;
    expect(reasonOf(refused ?? { ok: true })).toContain("did not list");
    expect(readEnded(id, root)?.record.releasedItems).toBeUndefined();
  });

  it("continues a whole-batch question whose anchor rests in pr_open with no pull request linked", async () => {
    const root = batchRoot();
    const id = wholeBatchRecord(root, ["#513"]);
    await planRelease(root);
    const t = batchTracker({ "#513": PR_OPEN });
    const i = inputs({ root, tracker: t.tracker });
    const ports = stationPorts(i);
    const released = await ports.releasePickup("#513", id);
    expect(released.ok ? null : released.failure.code).toBe("carried");
    const continued = await ports.continueBatch?.("#513", id);
    expect(continued).toMatchObject({
      ok: true,
      value: {
        scope: ["#514", "#515"],
        anchor: "#513",
        carriedBy: "its pr_open state, PR Open",
      },
    });
    expect(i.moved).toEqual([]);
    const after = readEnded(id, root)?.record;
    expect(after?.releasedItems).toEqual(["#514", "#515"]);
    expect(after?.released).toBe(false);
  });

  it("leaves out of the continuation a member the record already released", async () => {
    const root = batchRoot();
    const id = wholeBatchRecord(root, ["#513"]);
    const ended = readEnded(id, root);
    if (ended === null) throw new Error("the record did not read");
    writeRecord({ ...ended.record, releasedItems: ["#515"] }, root);
    const t = batchTracker({ "#513": STARTED });
    const continued = await stationPorts(
      inputs({ root, tracker: t.tracker, links: CARRIED }),
    ).continueBatch?.("#513", id);
    expect(continued).toMatchObject({ ok: true, value: { scope: ["#514"] } });
    expect(t.reads).toEqual(["#513", "#514"]);
  });

  it("leaves out of the continuation a member a later pickup claimed on the tracker", async () => {
    const root = batchRoot();
    const id = wholeBatchRecord(root, ["#513"]);
    await planRelease(root);
    const t = batchTracker({ "#513": STARTED, "#515": STARTED });
    const continued = await stationPorts(
      inputs({ root, tracker: t.tracker, links: CARRIED }),
    ).continueBatch?.("#513", id);
    expect(continued).toMatchObject({ ok: true, value: { scope: ["#514"] } });
  });

  it("refuses a continuation with no member left to act on, and one whose carriage cannot be read", async () => {
    const root = batchRoot();
    const claimedByPass = wholeBatchRecord(root, ["#513", "#514", "#515"]);
    const all = batchTracker({ "#513": STARTED });
    const none = await stationPorts(
      inputs({ root, tracker: all.tracker, links: CARRIED }),
    ).continueBatch?.("#513", claimedByPass);
    expect(reasonOf(none ?? { ok: true })).toContain("no member is left");
    expect(all.reads).toEqual(["#513"]);
    const later = batchRoot();
    const id = wholeBatchRecord(later, ["#513"]);
    await planRelease(later);
    const taken = batchTracker({
      "#513": STARTED,
      "#514": STARTED,
      "#515": STARTED,
    });
    const allTaken = await stationPorts(
      inputs({ root: later, tracker: taken.tracker, links: CARRIED }),
    ).continueBatch?.("#513", id);
    expect(reasonOf(allTaken ?? { ok: true })).toContain("no member is left");
    const unread = await stationPorts(
      inputs({ root: later, tracker: taken.tracker, links: null }),
    ).releasePickup("#513", id);
    expect(unread.ok ? null : unread.failure.code).toBe("refused");
    expect(reasonOf(unread)).toContain("cannot be told this tick");
  });

  it("refuses a re-arm with the stage off or the labels off, and a follow-up step with its stage off", async () => {
    expect(
      reasonOf(
        await stationPorts(inputs({ enabled: new Set() })).rearmDrive(7),
      ),
    ).toContain("the rearm stage is off");
    expect(reasonOf(await stationPorts(inputs()).rearmDrive(7))).toContain(
      "dispatch labels off",
    );
    const off = stationPorts(inputs({ enabled: new Set(["pickup"]) }));
    expect(reasonOf(await off.rerunFollowup(12, 41))).toContain(
      "the followup stage is off",
    );
    expect(reasonOf(await off.doneFollowup(12, 41))).toContain(
      "the followup stage is off",
    );
  });
});

describe("the answers on an item of another tracker", () => {
  const FACTORY = { id: "u-factory", name: "Jig Factory" };
  const DANA = { id: "u-dana", name: "Dana Lee" };
  const fact = (
    body: string,
    author: TrackerUser | null,
    fields: Partial<CommentFact> = {},
  ): CommentFact => ({
    id: `c-${body.length}-${author?.id ?? "none"}`,
    body,
    createdAt: "2026-11-12T11:00:00.000Z",
    trusted: author !== null,
    author,
    ...fields,
  });

  /** A Linear-like tracker holding `comments` on every item, counting its reads. */
  function onTracker(
    comments: CommentFact[] | Error,
    fields: Partial<Tracker> = {},
  ): { tracker: Tracker; reads: string[] } {
    const reads: string[] = [];
    const tracker = {
      adapter: "linear",
      commentAuthors: true,
      viewer: async () => {
        reads.push("viewer");
        return FACTORY;
      },
      issueComments: async (key: string) => {
        reads.push(key);
        if (comments instanceof Error) throw comments;
        return { uuid: "uuid-1", comments };
      },
      ...fields,
    } as unknown as Tracker;
    return { tracker, reads };
  }

  it("names each author, counts a member's comment trusted, and keeps the tracker's own user's apart", async () => {
    const { tracker, reads } = onTracker([
      // The tracker's own user is no member (a guest), yet its answer is still detected.
      fact("answer pickup: approve [d1]", FACTORY, { trusted: false }),
      fact("answer pickup: approve \\[0123456789ab\\]", DANA, {
        url: "https://linear.app/acme/issue/ENG-12/x#comment-7",
        editedAt: "2026-11-12T12:00:00.000Z",
      }),
      fact(
        "answer pickup: approve",
        { id: "u-guest", name: "Guest" },
        {
          trusted: false,
          id: "c-guest",
        },
      ),
      fact("an integration wrote this", null, { id: "c-bot" }),
    ]);
    const ports = stationPorts(inputs({ tracker }));
    const read = await ports.trackerComments("ENG-12");
    expect(read).toEqual({
      ok: true,
      value: {
        own: {
          name: "Jig Factory",
          comments: [
            {
              author: "Jig Factory",
              association: "MEMBER",
              authorRepositoryWriter: true,
              at: "2026-11-12T11:00:00.000Z",
              editedAt: null,
              url: `ENG-12#comment-c-27-u-factory`,
              body: "answer pickup: approve [d1]",
            },
          ],
        },
        comments: [
          {
            author: "Dana Lee",
            association: "MEMBER",
            authorRepositoryWriter: true,
            at: "2026-11-12T11:00:00.000Z",
            editedAt: "2026-11-12T12:00:00.000Z",
            url: "https://linear.app/acme/issue/ENG-12/x#comment-7",
            body: "answer pickup: approve [0123456789ab]",
          },
          {
            author: "Guest",
            association: "NONE",
            authorRepositoryWriter: false,
            at: "2026-11-12T11:00:00.000Z",
            editedAt: null,
            url: "ENG-12#comment-c-guest",
            body: "answer pickup: approve",
          },
          {
            author: "",
            association: "NONE",
            authorRepositoryWriter: false,
            at: "2026-11-12T11:00:00.000Z",
            editedAt: null,
            url: "ENG-12#comment-c-bot",
            body: "an integration wrote this",
          },
        ],
      },
    });
    await ports.trackerComments("ENG-13");
    // The tracker's own user is asked once a tick.
    expect(reads).toEqual(["viewer", "ENG-12", "ENG-13"]);
  });

  it("hands the identity read a signal, and asks again after a read that failed", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const { tracker } = onTracker([], {
      viewer: async (signal?: AbortSignal) => {
        signals.push(signal);
        if (signals.length === 1) throw new Error("cancelled");
        return FACTORY;
      },
    });
    const ports = stationPorts(inputs({ tracker }));
    expect((await ports.trackerComments("ENG-12")).ok).toBe(false);
    expect((await ports.trackerComments("ENG-13")).ok).toBe(true);
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });

  it("tells two people of one name apart, so neither's answer replaces the other's", async () => {
    const { tracker } = onTracker([
      fact("answer pickup: approve", { id: "u-sam-1", name: "Sam" }),
      fact("answer pickup: approve", { id: "u-sam-2", name: "Sam" }),
    ]);
    const read = await stationPorts(inputs({ tracker })).trackerComments(
      "ENG-12",
    );
    expect(read.ok && read.value.comments.map((c) => c.author)).toEqual([
      "Sam (u-sam-1)",
      "Sam (u-sam-2)",
    ]);
  });

  it("keeps a label apart when a user's real name spells another user's label", async () => {
    const { tracker } = onTracker([
      fact("answer pickup: approve", { id: "u1", name: "Sam" }),
      fact("answer pickup: approve", { id: "u2", name: "Sam" }),
      fact("answer pickup: approve", { id: "u3", name: "Sam (u1)" }),
    ]);
    const read = await stationPorts(inputs({ tracker })).trackerComments(
      "ENG-12",
    );
    const labels = read.ok
      ? read.value.comments.map((c) => c.author.toLowerCase())
      : [];
    expect(labels).toHaveLength(3);
    expect(new Set(labels).size).toBe(3);
  });

  it("does not read a tracker that cannot name who wrote a comment, one that did not open, or one that fails, and says why", async () => {
    const cases: Array<[Tracker | null, string]> = [
      [
        onTracker([], { commentAuthors: false }).tracker,
        "the linear tracker does not name who wrote each comment, so answers on ENG-12 cannot be told apart and are not read",
      ],
      [null, "the tracker did not open this tick"],
      [onTracker(new Error("HTTP 503")).tracker, "HTTP 503"],
      [
        onTracker([], {
          viewer: async () => Promise.reject(new Error("no viewer")),
        }).tracker,
        "the user the tracker's credential acts as did not read",
      ],
    ];
    for (const [tracker, says] of cases) {
      const read = await stationPorts(inputs({ tracker })).trackerComments(
        "ENG-12",
      );
      expect(read.ok).toBe(false);
      expect(reasonOf(read)).toContain(says);
    }
  });
});

describe("clearing a launch record of unknown process", () => {
  const ID = "20261118T120000Z-aaaaaaaa";
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      closeStateDb(root);
      rmSync(root, { recursive: true });
    }
  });

  const claimed = (claim: LaunchClaim): string =>
    claimedLaunchRoot(roots, ID, claim, {
      prefix: "jig-station-clear-",
      repo: "example-org/web",
      repoPath: "/srv/work/web",
      createdAt: "2026-11-18T12:00:00.000Z",
    });

  async function ownIdentity() {
    const captured = await captureIdentity();
    if (!captured.ok) throw new Error(captured.failure.reason);
    return { ...captured.value, claimedAt: "2026-11-18T12:00:01.000Z" };
  }

  /** A supervised claim whose wrapper, supervisor and child have all gone. */
  async function allGone(): Promise<LaunchClaim> {
    const own = await ownIdentity();
    return {
      ...own,
      pid: 2147483647,
      supervision: {
        supervisor: { ...own, pid: 2147483646 },
        child: { ...own, pid: 2147483645 },
      },
    };
  }

  it("removes one whose every process was judged gone", async () => {
    const root = claimed(await allGone());
    const outcome = await stationPorts(inputs({ root })).clearRecord(ID);
    expect(outcome).toEqual({ ok: true, value: `cleared launch record ${ID}` });
    expect((await readLaunches(root)).records).toEqual([]);
  });

  it("refuses one whose process is on another host, whose handoff names none or whose claim does not read, and keeps it", async () => {
    const gone = await allGone();
    for (const claim of [
      { ...(await ownIdentity()), hostId: "another-host-id" },
      { ...gone, supervision: { supervisor: null, child: null } },
      { hostId: 1 } as unknown as LaunchClaim,
    ]) {
      const root = claimed(claim);
      const outcome = await stationPorts(inputs({ root })).clearRecord(ID);
      expect(reasonOf(outcome)).toContain("could not be judged");
      expect((await readLaunches(root)).records).toHaveLength(1);
    }
  });

  it("refuses one a running session is joined to, and keeps it", async () => {
    const root = claimed(await allGone());
    const sessions = async (): Promise<SessionsReport> => ({
      ok: true,
      source: "test",
      workspaces: [
        {
          id: "w",
          path: "/srv/work/web/pr-7",
          branch: "feature/7",
          items: [],
          prs: [7],
          agents: [{ state: "working" }],
          unverifiableTerminals: 0,
          comment: "",
          unread: false,
          name: "",
        },
      ] as unknown as Workspace[],
    });
    const outcome = await stationPorts(inputs({ root, sessions })).clearRecord(
      ID,
    );
    expect(reasonOf(outcome)).toContain("a session holds");
    expect((await readLaunches(root)).records).toHaveLength(1);
  });

  it("refuses one whose supervised process is alive, and keeps it", async () => {
    const child = await ownIdentity();
    const root = claimed({
      ...child,
      pid: 2147483647,
      supervision: { supervisor: child, child },
    });
    const outcome = await stationPorts(inputs({ root })).clearRecord(ID);
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? "" : outcome.failure.reason).toContain("still runs");
    expect((await readLaunches(root)).records).toHaveLength(1);
  });
});
