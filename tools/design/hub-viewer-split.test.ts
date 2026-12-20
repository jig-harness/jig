import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readRequest,
  writeReply,
} from "../../packages/protocol/src/contract/binding-runtime.ts";
import type { BrowserCalls } from "../../packages/protocol/src/bindings/browser.ts";
import type {
  ViewerBatchReply,
  ViewerHelloReply,
  WatchRecord,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  LiveViewer,
  type LiveState,
} from "../../packages/app/src/live-viewer.ts";
import { ViewerProtocol } from "../../packages/app/src/protocol.ts";
import {
  BatchAssembly,
  type CommittedView,
} from "../../packages/app/src/viewer-state.ts";
import { browser } from "../../packages/app/src/__tests__/binding.ts";
import { snapshot as appSnapshot } from "../../packages/app/src/__tests__/fixtures.ts";
import { connectHub } from "../../packages/harness/src/hub/client.ts";
import { runWatch } from "../../packages/harness/src/hub/watch.ts";

type Part = ViewerBatchReply["payload"];

const START = "cur_view_bob_g11_s1400";
const COMMITTED = "cur_view_bob_g11_s1402";

/** The trace's own messages, read at run time so the test cannot drift from them. */
function traceParts(): { part1: Part; part2: Part } {
  const text = readFileSync(
    join(import.meta.dir, "../../design/hub-protocol/traces.md"),
    "utf8",
  );
  const found = new Map<string, Part>();
  for (const block of text.matchAll(/```json\n([\s\S]*?)\n```/g)) {
    try {
      const message = JSON.parse(block[1] ?? "") as {
        id?: string;
        payload: Part;
      };
      if (message.id === "vb-part1" || message.id === "vb-part2")
        found.set(message.id, message.payload);
    } catch {
      // Other blocks are not all complete JSON documents.
    }
  }
  const part1 = found.get("vb-part1");
  const part2 = found.get("vb-part2");
  if (part1 === undefined || part2 === undefined)
    throw new Error("Trace 4 split batch messages were not found.");
  return { part1, part2 };
}

const { part1, part2 } = traceParts();
const hello = {
  instanceId: "hub-prod-eu1",
  principalId: "usr-bob",
  principalKind: "human",
  fleetScope: "owned",
  grantRevision: part1.grantRevision,
  grantExpiresAtMs: part1.grantExpiresAtMs,
  scopeDigest: part1.scopeDigest,
  capabilities: ["work.read", "work.operate"],
  serverTimeMs: part1.serverTimeMs - 10_000,
} satisfies ViewerHelloReply["payload"];

const withSeq = (part: Part, streamSeq: number, extra: Partial<Part> = {}) =>
  ({ ...part, streamSeq, ...extra }) as Part;
const middle = (streamSeq: number): Part =>
  withSeq(part2, streamSeq, {
    cursor: null,
    batchPart: 2,
    batchTotal: 3,
    inboxUpdates: [],
  });
const three = (second: number, third: number): Part[] => [
  withSeq(part1, 1401, { batchTotal: 3 }),
  middle(second),
  withSeq(part2, third, { batchPart: 3, batchTotal: 3 }),
];

/** Serves each scripted poll in turn; a poll is the list of its parts. */
async function watchScript(
  polls: Part[][],
  startCursor = START,
): Promise<{
  records: WatchRecord[];
  file: string;
  error: unknown;
  cursors: string[];
}> {
  const directory = await mkdtemp(join(tmpdir(), "jig-split-"));
  const saved = join(directory, "cursor");
  await writeFile(saved, `${startCursor}\n`);
  const controller = new AbortController();
  const cursors: string[] = [];
  let poll = -1;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { id, payload } = (await request.json()) as {
        id: string;
        payload: { cursor?: string; partIndex?: number };
      };
      const reply = (kind: string, body: unknown) =>
        Response.json({ kind, payload: body, replyTo: id, v: 1, id: "reply" });
      if (new URL(request.url).pathname === "/feed/hello")
        return reply("viewer.hello", hello);
      if (payload.partIndex === undefined) {
        poll++;
        cursors.push(payload.cursor ?? "");
      }
      const script = polls[poll];
      if (script === undefined) {
        controller.abort();
        return new Response(null, { status: 503 });
      }
      const part = script[(payload.partIndex ?? 1) - 1];
      return part === undefined
        ? new Response(null, { status: 500 })
        : reply("viewer.batch", part);
    },
  });
  try {
    const connection = connectHub(
      { JIG_HUB_URL: server.url.origin, JIG_HUB_TOKEN: "fixture-token" },
      controller.signal,
    );
    if (!("client" in connection)) throw new Error("No Hub client.");
    const lines: string[] = [];
    const error = await runWatch(
      connection.client,
      { cursorFile: saved },
      controller.signal,
      async (text) => {
        lines.push(text);
      },
    );
    return {
      records: lines
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as WatchRecord),
      file: (await readFile(saved, "utf8").catch(() => "")).trim(),
      error,
      cursors,
    };
  } finally {
    await server.stop(true);
    await rm(directory, { force: true, recursive: true });
  }
}

const sequenceOf = (record: WatchRecord) =>
  record.kind === "watch.batch" ? record.payload.streamSeq : undefined;

test("jig hub watch commits the trace's consecutive split batch at its final sequence", async () => {
  const result = await watchScript([[part1, part2]]);
  expect(result.error).toBeUndefined();
  expect(result.records.map(sequenceOf)).toEqual([1401, 1402]);
  expect(result.file).toBe(COMMITTED);
  expect(result.cursors).toEqual([START, COMMITTED]);
});

const BROKEN: [string, Part[]][] = [
  ["part 2 equal to part 1", [part1, withSeq(part2, 1401)]],
  ["a gap", [part1, withSeq(part2, 1403)]],
  ["a decrease", [part1, withSeq(part2, 1400)]],
  ["a gap in the third part", three(1402, 1404)],
  ["a repeat in the third part", three(1402, 1402)],
];

for (const [name, parts] of BROKEN)
  test(`jig hub watch refuses a split batch with ${name} and keeps its cursor`, async () => {
    const result = await watchScript([parts]);
    expect(result.error).toMatchObject({
      payload: {
        code: "internal-defect",
        reason: "The Hub returned an inconsistent watch batch.",
      },
    });
    expect(result.records).toEqual([]);
    expect(result.file).toBe(START);
  });

test("jig hub watch accepts a consecutive three-part batch", async () => {
  const result = await watchScript([three(1402, 1403)]);
  expect(result.error).toBeUndefined();
  expect(result.records.map(sequenceOf)).toEqual([1401, 1402, 1403]);
  expect(result.cursors.at(-1)).toBe(COMMITTED);
});

test("jig hub watch stores the last part's sequence, so a later split cannot reuse it", async () => {
  const reused = [withSeq(part1, 1402), withSeq(part2, 1403)];
  const result = await watchScript([[part1, part2], reused]);
  expect(result.error).toMatchObject({ payload: { code: "internal-defect" } });
  expect(result.records.map(sequenceOf)).toEqual([1401, 1402]);
  expect(result.file).toBe(COMMITTED);
});

const single = (streamSeq: number, extra: Partial<Part> = {}): Part => {
  const { batchId: _id, batchPart: _part, batchTotal: _total, ...rest } = part1;
  return { ...rest, streamSeq, cursor: COMMITTED, ...extra };
};

for (const [name, next] of [
  ["row changes at the committed sequence", single(1402)],
  [
    "a removal at the committed sequence",
    single(1402, { updates: [], removals: ["w7"] }),
  ],
  [
    "an inbox change at the committed sequence",
    single(1402, { updates: [], inboxRemovals: ["inb-w7-q1"] }),
  ],
  [
    "a health change at the committed sequence",
    single(1402, { updates: [], healthDelta: appSnapshot.health }),
  ],
  ["a reply below the committed sequence", single(1401, { updates: [] })],
] as const)
  test(`both clients refuse ${name}`, async () => {
    const result = await watchScript([[part1, part2], [next]]);
    expect(result.error).toMatchObject({
      payload: { code: "internal-defect" },
    });
    expect(result.records.map(sequenceOf)).toEqual([1401, 1402]);
    expect(result.file).toBe(COMMITTED);
    const view = commit([part1, part2]);
    expect(() => commit([next], view)).toThrow("feed-sequence");
  });

test("jig hub watch reports a changed grant before a sequence problem", async () => {
  const next = single(1401, {
    updates: [],
    grantRevision: part1.grantRevision + 1,
  });
  const result = await watchScript([[part1, part2], [next]]);
  expect(result.error).toMatchObject({ payload: { code: "grant-changed" } });
});

test("both clients accept an empty reply at the committed sequence", async () => {
  const empty = single(1402, { updates: [] });
  const result = await watchScript([[part1, part2], [empty]]);
  expect(result.error).toBeUndefined();
  expect(result.cursors).toEqual([START, COMMITTED, COMMITTED]);
  const view = commit([part1, part2]);
  expect(commit([empty], view).streamSeq).toBe(1402);
});

const base = (): CommittedView => ({
  cursor: START,
  streamSeq: 1400,
  rows: new Map(),
  inbox: new Map(),
  health: appSnapshot.health,
});

function commit(parts: Part[], from = base()): CommittedView {
  const assembly = new BatchAssembly(from);
  let last: ReturnType<BatchAssembly["add"]> | undefined;
  for (const part of parts) last = assembly.add(part);
  if (last === undefined || "batchId" in last)
    throw new Error("The batch did not commit.");
  return last;
}

test("the Relay app commits the trace's split batch at its final sequence", async () => {
  const protocol = new ViewerProtocol(browser, (wire, _headers, signal) => {
    const read = readRequest(browser, wire, {
      versions: [1],
      capabilities: hello.capabilities,
    });
    if (!read.ok) throw new Error(read.reason);
    const message = read.message as Extract<
      NonNullable<BrowserCalls[keyof BrowserCalls]["request"]>,
      { kind: "viewer.hello" | "viewer.snapshot" | "viewer.changes" }
    >;
    const answer = (kind: string, payload: unknown) => {
      const reply = writeReply(browser, message.kind, {
        kind,
        payload,
        v: 1,
        id: "reply",
        replyTo: message.id,
      });
      if (!reply.ok) throw new Error(reply.reason);
      return Promise.resolve(
        new Response(reply.body, {
          headers: { "content-type": "application/json" },
        }),
      );
    };
    if (message.kind === "viewer.hello") return answer("viewer.hello", hello);
    if (message.kind === "viewer.snapshot")
      return answer("viewer.snapshot", {
        ...appSnapshot,
        grantRevision: hello.grantRevision,
        grantExpiresAtMs: hello.grantExpiresAtMs,
        scopeDigest: hello.scopeDigest,
        serverTimeMs: hello.serverTimeMs,
        cursor: START,
        streamSeq: 1400,
        rows: [
          {
            workId: "w7",
            repoId: "acme/app",
            hostId: null,
            prNumber: 7,
            title: "Fix rebase race in dispatch queue",
            state: "ready-to-merge",
            evidenceRevision: 82,
            updatedAtMs: hello.serverTimeMs,
            checking: false,
            mergeReadiness: "ready",
            readinessExpiresAtMs: null,
            mergeCommand: null,
          },
        ],
      });
    if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
    const { cursor, partIndex } = message.payload;
    if (cursor === START)
      return answer("viewer.batch", partIndex === 2 ? part2 : part1);
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  });
  const viewer = new LiveViewer(protocol);
  try {
    viewer.setActive(true);
    const state = await new Promise<LiveState>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("The split batch did not commit.")),
        3_000,
      );
      const stop = viewer.subscribe((next) => {
        if (next.view?.cursor !== COMMITTED) return;
        clearTimeout(timer);
        stop();
        resolve(next);
      });
    });
    expect(state.view?.streamSeq).toBe(1402);
    expect(state.view?.rows.get("w7")?.checking).toBe(true);
  } finally {
    viewer.dispose();
  }
});

test("the Relay app commits consecutive parts", () => {
  expect(commit([part1, part2]).streamSeq).toBe(1402);
  expect(commit(three(1402, 1403)).streamSeq).toBe(1403);
});

const APP_BROKEN: [string, Part[]][] = [
  ...BROKEN,
  [
    "a part 1 equal to the committed sequence",
    [withSeq(part1, 1400), withSeq(part2, 1401)],
  ],
  [
    "an empty part 1 equal to the committed sequence",
    [withSeq(part1, 1400, { updates: [] }), withSeq(part2, 1401)],
  ],
];

for (const [name, parts] of APP_BROKEN)
  test(`the Relay app refuses a split batch with ${name}`, () => {
    expect(() => commit(parts)).toThrow("feed-sequence");
  });

test("the Relay app refuses a split that reuses the committed sequence", () => {
  const view = commit([part1, part2]);
  expect(() =>
    commit([withSeq(part1, 1402), withSeq(part2, 1403)], view),
  ).toThrow("feed-sequence");
});

test("jig hub watch refuses parts served out of order and keeps its cursor", async () => {
  const result = await watchScript([[part2, part1]]);
  expect(result.error).toMatchObject({ payload: { code: "internal-defect" } });
  expect(result.records).toEqual([]);
  expect(result.file).toBe(START);
});

test("the Relay app refuses parts added out of order", () => {
  expect(() => commit([part2, part1])).toThrow("feed-sequence");
});

test("jig hub watch that loses a part restarts the batch and emits each part once", async () => {
  const lost = await watchScript([[part1]]);
  expect(lost.records).toEqual([]);
  expect(lost.file).toBe(START);
  const resumed = await watchScript([[part1, part2]], lost.file);
  expect(resumed.error).toBeUndefined();
  expect(resumed.records.map(sequenceOf)).toEqual([1401, 1402]);
  expect(resumed.file).toBe(COMMITTED);
  const next = await watchScript([[single(1403)]], resumed.file);
  expect(next.error).toBeUndefined();
  expect(next.cursors[0]).toBe(COMMITTED);
  expect(next.records.map(sequenceOf)).toEqual([1403]);
});

test("the Relay app drops a half-read batch on reconnect and applies each part once", () => {
  const dropped = new BatchAssembly(base());
  dropped.add(part1);
  const view = commit([part1, part2]);
  expect(view.streamSeq).toBe(1402);
  expect(view.cursor).toBe(COMMITTED);
  const again = commit(
    [
      withSeq(part1, 1403),
      withSeq(part2, 1404, { cursor: "cur_view_bob_g11_s1404" }),
    ],
    view,
  );
  expect(again.streamSeq).toBe(1404);
});
