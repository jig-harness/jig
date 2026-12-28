// Scope: one action that a person sends at once from the browser, the command
// line and MCP to a whole Hub, while their access is revoked, the lease of the
// running attempt ends, or the recovery log loses its answer. It is recorded
// once or not at all, whoever was answered was told of that one record, and
// all three show the same afterwards, also after a restart.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { claimItem, enrollHost } from "./hub-viewer-inbox-fixture.ts";
import { tool } from "./hub-viewer-fixture.ts";
import {
  ALICE,
  bearer,
  browser,
  frame,
  issue,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { ISSUE, MINUTE, openWork, SECRETS } from "./hub-work-fixture.ts";

const WAYS = ["browser", "cli", "mcp"] as const;
type Way = (typeof WAYS)[number];
type Ways = Readonly<Record<Way, Record<string, string>>>;

interface Told {
  readonly status: number;
  readonly payload: Record<string, unknown>;
}

const TOOLS = {
  "work.hold": ["/feed/requests/hold", "hub_work_hold"],
  "work.stop": ["/feed/requests/stop", "hub_work_stop"],
  "work.show": ["/feed/work/show", "hub_work_show"],
} as const;
type Kind = keyof typeof TOOLS;

/** What Alice needs to ask in each way, under the grant she has now. */
async function waysOf(hub: TestHub, round: string): Promise<Ways> {
  const inBrowser = await browser(hub);
  const tokenOf = async (tokenClass: "human-cli" | "human-mcp") => {
    const { status, payload } = await tokens(
      hub,
      inBrowser,
      "issue",
      issue(`${tokenClass}-${round}`, {
        tokenClass,
        capabilities: ["work.read", "work.operate"],
      }),
    );
    assert.equal(status, 200);
    return bearer(payload.token);
  };
  return {
    browser: inBrowser,
    cli: await tokenOf("human-cli"),
    mcp: await tokenOf("human-mcp"),
  };
}

/** Ask one thing in one way, and return what came back in the same shape. */
async function ask(
  hub: TestHub,
  ways: Ways,
  way: Way,
  kind: Kind,
  payload: object,
): Promise<Told> {
  const [path, name] = TOOLS[kind];
  const response = await fetch(
    `${hub.listeners.feed?.origin}${way === "mcp" ? "/mcp" : path}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Jig-Shown-Occurrence": "1",
        ...ways[way],
      },
      body: JSON.stringify(
        // The installed Hub takes the whole message as a tool's arguments.
        way === "mcp" ? tool(name, frame(kind, payload)) : frame(kind, payload),
      ),
    },
  );
  const reply = (await response.json()) as Record<string, unknown> & {
    readonly payload: Record<string, unknown>;
    readonly result?: {
      readonly structuredContent?: {
        readonly payload: Record<string, unknown>;
      };
    };
  };
  // A refusal of the Hub's front door is the same message in every way.
  const { payload: said } = reply.result?.structuredContent ?? reply;
  assert(said, `${way}: ${JSON.stringify(reply)}`);
  // Each way's access ends at a time of its own; the rest is the same.
  const { grantExpiresAtMs: _, ...payloadShown } = said;
  return { status: response.status, payload: payloadShown };
}

const everyWay = (hub: TestHub, ways: Ways, kind: Kind, payload: object) =>
  Promise.all(WAYS.map((way) => ask(hub, ways, way, kind, payload)));

/** The requests of these keys that the Hub decided. */
function recorded({ config }: TestHub): string[] {
  using db = new Database(config.databasePath, { readonly: true });
  return db
    .query<{ id: string }, []>(
      "SELECT request_id AS id FROM control_request ORDER BY request_id",
    )
    .all()
    .map(({ id }) => id);
}

const HOLD = {
  workId: ISSUE,
  idempotencyKey: "one-hold",
  expectedEvidenceRevision: 1,
  reason: "Wait for the freeze",
};
const STOP = {
  workId: ISSUE,
  idempotencyKey: "one-stop",
  scope: "drive",
  reason: "Not this week",
};

/** What a person may be told when a race went against them. */
const LOST = new Set([
  "token-revoked",
  "unauthorized",
  "outside-scope",
  "grant-changed",
  "grant-stale",
  "csrf-failed",
  "not-found",
  "recovery-paused",
]);

interface World {
  readonly hub: TestHub;
  readonly scratch: ReturnType<typeof enrollmentScratch>;
}

type Stored = "revokeViewer" | "grantViewer" | "lapseAttempts";

/** What else happens, the call by which it reaches the storage, and whether
 * the action may then be refused. */
const MEANWHILE = {
  "nothing else happens": {
    run: async () => undefined,
    call: undefined,
    mayLose: false,
  },
  "their access is revoked": {
    run: ({ hub }: World) =>
      hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" }),
    call: "revokeViewer",
    mayLose: true,
  },
  "their grant loses the repository": {
    run: ({ hub }: World) =>
      hub.admin.allowViewer({ ...terms, repositories: [SECRETS.repoId] }),
    call: "grantViewer",
    mayLose: true,
  },
  "the lease lapses": {
    run: ({ hub, scratch }: World) => {
      scratch.advance(12 * MINUTE);
      return hub.hub.lapseAttempts();
    },
    call: "lapseAttempts",
    mayLose: false,
  },
  "the log loses its answer": {
    run: async () => undefined,
    call: undefined,
    mayLose: true,
  },
} as const satisfies Record<
  string,
  {
    run: (world: World) => Promise<unknown>;
    call: Stored | undefined;
    mayLose: boolean;
  }
>;

/** Settles once the storage was called so often, and each call waits for its
 * turn behind what is being written. */
function reached(
  { hub }: TestHub,
  call: Stored | "decideViewerWork",
  times: number,
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const real = hub[call].bind(hub) as (...input: unknown[]) => unknown;
  let left = times;
  spyOn(hub, call).mockImplementation(((...input: unknown[]) => {
    const result = real(...input);
    left -= 1;
    if (left === 0) resolve();
    return result;
  }) as never);
  return promise;
}
type Meanwhile = keyof typeof MEANWHILE;

/** When it happens: before the action, so that the action is sent while it is
 * being written to the log, while the action is being written, or once the
 * first of the three was answered. */
const MOMENTS = [
  "before",
  "just before",
  "as it is written",
  "once one is answered",
] as const;

const CASES = (Object.keys(MEANWHILE) as Meanwhile[]).flatMap((meanwhile) =>
  MOMENTS.filter(
    // Only an answer to this action can be lost, and nothing is not written.
    (moment) =>
      meanwhile === "the log loses its answer"
        ? moment === "as it is written"
        : meanwhile !== "nothing else happens" || moment !== "just before",
  ).flatMap((moment) =>
    (["work.hold", "work.stop"] as const).map(
      (kind) => [kind, meanwhile, moment] as const,
    ),
  ),
);

test.each(CASES)(
  "%s sent in three ways while %s (%s) is recorded once at most, and each way shows it",
  async (kind, meanwhile, moment) => {
    using scratch = enrollmentScratch();
    const { run, call, mayLose } = MEANWHILE[meanwhile];
    // Runs while the next entry is on its way to the log, which waits for it.
    let onWrite: (() => Promise<void> | undefined) | undefined;
    const wrapLog = (inner: HostedRecoveryLog): HostedRecoveryLog => ({
      ...inner,
      async append(entry) {
        const started = onWrite;
        onWrite = undefined;
        await started?.();
        const kept = await inner.append(entry);
        return started && meanwhile === "the log loses its answer"
          ? { ok: false, code: "unavailable" }
          : kept;
      },
    });
    await using hub = await openWork(scratch, { wrapLog });
    const runner = await enrollHost(hub, scratch);
    await claimItem(hub, scratch, runner, ISSUE, "offer", "1".repeat(32));
    const ways = await waysOf(hub, "before");
    const payload = kind === "work.hold" ? HOLD : STOP;

    const other = Promise.withResolvers<unknown>();
    const start = () => other.resolve(run({ hub, scratch }));
    if (moment === "before") {
      start();
      await other.promise;
    }
    if (moment === "as it is written")
      onWrite = () => {
        const waits = call && reached(hub, call, 1);
        start();
        return waits;
      };
    const sendAll = () => WAYS.map((way) => ask(hub, ways, way, kind, payload));
    const sent = Promise.withResolvers<{ asked: ReturnType<typeof sendAll> }>();
    if (moment === "just before") {
      onWrite = () => {
        const waits = reached(hub, "decideViewerWork", WAYS.length);
        sent.resolve({ asked: sendAll() });
        return waits;
      };
      start();
    } else sent.resolve({ asked: sendAll() });
    const { asked } = await sent.promise;
    if (moment === "once one is answered") {
      await Promise.race(asked);
      start();
    }
    const told = await Promise.all(asked);
    await other.promise;

    const granted = told.filter(({ status }) => status === 200);
    for (const { status, payload: said } of told)
      if (status !== 200) expect(LOST).toContain(String(said.code));
    if (!mayLose) expect(granted).toHaveLength(WAYS.length);
    // What was sent under access that ended meanwhile comes too late.
    if (mayLose && ["before", "just before"].includes(moment))
      expect(granted).toEqual([]);

    // The Hub starts again, and Alice has her access back.
    await hub.restart();
    await hub.admin.allowViewer(terms);
    const kept = recorded(hub);
    expect(kept.length).toBeLessThanOrEqual(1);
    const named = granted.map(({ payload: said }) => said.requestId);
    expect([...new Set(named)]).toEqual(granted.length > 0 ? kept : []);

    // Whoever was refused sends it again, and whoever was not does too.
    const after = await waysOf(hub, "after");
    const again = await everyWay(hub, after, kind, payload);
    const [requestId, ...more] = recorded(hub);
    expect(more).toEqual([]);
    if (kept.length > 0) expect([requestId]).toEqual(kept);
    for (const reply of again)
      expect(reply).toMatchObject({ status: 200, payload: { requestId } });

    const shown = await everyWay(hub, after, "work.show", { workId: ISSUE });
    expect(shown[0]).toMatchObject({
      status: 200,
      payload: { row: { workId: ISSUE, holds: [{ placedBy: "viewer" }] } },
    });
    expect(shown).toEqual(WAYS.map(() => shown[0] as Told));
  },
);
