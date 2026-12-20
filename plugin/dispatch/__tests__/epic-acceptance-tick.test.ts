/** The real tick and wrapper run against a local tracker fixture and a fake harness. */
import { afterEach, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  encodeEpicAcceptRequest,
  readEpicAcceptClaim,
} from "../../shared/epic-closure.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { currentIso, parseMs } from "../../shared/time.ts";
import {
  conn,
  issueNode,
} from "../../skills/do-item/__tests__/github-fixtures.ts";
import { readLine } from "../lib/line-store.ts";
import { readEnded, readRecord as readLaunch } from "../lib/launches.ts";
import type { TickReceipt } from "../receipts.ts";
import { SLUG, world, type World } from "./fixtures.ts";
import { publishConfig } from "./hub-copy-fixture.ts";
import {
  account,
  dispatchState,
  exitWritten,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";
import { enrollOwner } from "./hub-enrolled-fixture.ts";
import { withOrigin } from "./pickup-fixtures.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
`;

const author = { id: "U_drive-bot", login: "drive-bot" };

function fixture(owner = true) {
  let canEdit = true;
  const parent = issueNode({
    number: 8,
    repo: SLUG,
    assignee: "factory-bot",
    labels: ["epic"],
    body: "A finished project",
  });
  const child = issueNode({
    number: 9,
    repo: SLUG,
    state: "CLOSED",
    stateReason: "COMPLETED",
    closedAt: "2026-01-03T00:00:00Z",
    extra: { parent },
  });
  const epic = {
    ...parent,
    subIssuesSummary: { total: 1 },
    subIssues: conn([child]),
  };
  const comments: {
    id: string;
    body: string;
    url: string;
    createdAt: string;
    lastEditedAt: string | null;
    author: typeof author;
    viewerDidAuthor: boolean;
    authorAssociation: string;
  }[] = [];
  const add = (body: string) => {
    const id = `IC_${comments.length + 1}`;
    const url = `https://github.com/${SLUG}/issues/8#issuecomment-${comments.length + 1}`;
    comments.push({
      id,
      body,
      url,
      createdAt: currentIso(),
      lastEditedAt: null,
      author,
      viewerDidAuthor: true,
      authorAssociation: "MEMBER",
    });
    return url;
  };
  const w = world((operation, v) => {
    switch (operation) {
      case "TrackerChildren":
        return { repository: { issue: { subIssues: conn([child]) } } };
      case "TrackerDispatchChanges": {
        const last = comments.at(-1);
        return {
          repository: {
            issues: conn(
              last === undefined
                ? []
                : [
                    {
                      ...epic,
                      updatedAt: last.lastEditedAt ?? last.createdAt,
                      assignees: conn([{ login: "factory-bot" }]),
                    },
                  ],
            ),
          },
        };
      }
      case "TrackerViewer":
        return { viewer: author };
      case "TrackerComments":
        return {
          repository: { issue: { id: "I_8", comments: conn(comments) } },
        };
      case "TrackerCollaborator":
        return {
          repository: {
            collaborators: {
              edges: [{ permission: "WRITE", node: { login: author.login } }],
            },
          },
        };
      case "TrackerComment":
        add(String(v.body));
        return { addComment: { clientMutationId: null } };
      case "TrackerUpdateComment": {
        if (!canEdit) return undefined;
        const found = comments.find((entry) => entry.id === v.id);
        if (found === undefined) return null;
        found.body = String(v.body);
        found.lastEditedAt = currentIso();
        return { updateIssueComment: { issueComment: { id: found.id } } };
      }
    }
    return undefined;
  });
  live = w;
  w.setIssues([epic, child]);
  w.setAssigner(8, author.login, "WRITE");
  w.setConfig(CONFIG);
  withOrigin(w);
  publishConfig(w, CONFIG);
  machineFile(w, [account(w, "a", "a@example.com")], {}, ["epic-accept"], {
    owner,
  });
  return {
    w,
    add,
    comments,
    editsAllowed: (allowed: boolean) => {
      canEdit = allowed;
    },
  };
}

let live: World | null = null;
afterEach(() => {
  if (live) writeFileSync(join(live.dir, "claude-exit"), "0");
  live?.close();
  live = null;
});

async function tick(w: World, apply = false): Promise<TickReceipt> {
  const result = await w.dispatch([...(apply ? ["--apply"] : []), "--json"]);
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout) as TickReceipt;
}

it("keeps a replica from planning or posting a launch and leaves the pass to the owner", async () => {
  const { w, comments } = fixture(false);
  const result = await tick(w, true);
  expect(result.repos[0]?.actions).toEqual([]);
  expect(comments).toEqual([]);
  const line = readLine(dispatchState(w));
  expect(line.ok && line.value?.needs).toEqual([]);
}, 60_000);

it("fences an enrolled owner's launch by its lease and runs the pass under the account's deadline", async () => {
  const { w, comments } = fixture();
  const hub = await enrollOwner(w);
  try {
    const receipt = await tick(w, true);
    expect(hub.calls.hello).toBe(1);
    const launched = receipt.repos[0]?.launches[0];
    expect(launched).toMatchObject({
      action: "epic-accept",
      outcome: "launched",
    });
    const record = readLaunch(String(launched?.record), dispatchState(w));
    expect(record?.passTimeoutSec).toBe(90 * 60);
    const claim = readEpicAcceptClaim(comments[0]?.body ?? "", "#8");
    if (!claim.ok) throw new Error(claim.failure.reason);
    const { envelope, payload } = claim.value;
    expect(parseMs(payload.leaseExpiresAt) - parseMs(envelope.at)).toBe(
      92 * 60_000,
    );
  } finally {
    await hub.stop();
  }
}, 60_000);

it("settles an ended launch on the owner's next tick when its exit could not edit the comment", async () => {
  const { w, comments, editsAllowed } = fixture();
  editsAllowed(false);
  writeFileSync(join(w.dir, "claude-exit"), "0");
  const first = await tick(w, true);
  expect(first.repos[0]?.launches[0]?.outcome).toBe("launched");
  await waitFor("the wrapper's refused settlement", () =>
    w.trackerOps().includes("TrackerUpdateComment"),
  );
  expect(comments[0]?.lastEditedAt).toBeNull();
  editsAllowed(true);
  const next = await tick(w, true);
  expect(next.repos[0]?.launches).toEqual([]);
  const claim = readEpicAcceptClaim(comments[0]?.body ?? "", "#8");
  expect(claim.ok && claim.value.payload.outcome).toBe("ended");
  expect(comments).toHaveLength(1);
}, 60_000);

it("writes and verifies a request's claim before starting a headless pass and settles it at exit", async () => {
  const { w, add, comments } = fixture();
  const dry = await tick(w);
  const planned = dry.repos[0]?.actions.find(
    (action) => action.stage === "epic-accept",
  );
  expect(planned?.target).toBe("#8");
  const { childWatermark, epicDescHash } = planned?.evidence ?? {};
  if (typeof childWatermark !== "string" || typeof epicDescHash !== "string")
    throw new Error("the acceptance plan did not carry its binding");
  const request = add(
    encodeEpicAcceptRequest(
      {
        key: "#8",
        writer: localWriter("tracker", author.login),
        at: currentIso(),
      },
      { childWatermark, epicDescHash },
    ),
  );
  // The fake process may exit as soon as the real wrapper starts it.
  writeFileSync(join(w.dir, "claude-exit"), "0");
  const applied = await tick(w, true);
  const launched = applied.repos[0]?.launches[0];
  expect(launched).toMatchObject({
    outcome: "launched",
    action: "epic-accept",
    target: "#8",
  });
  try {
    await waitFor(
      "the acceptance wrapper to settle its claim",
      () => comments[1]?.lastEditedAt != null,
      10_000,
    );
  } catch (error) {
    const log = readFileSync(join(w.dir, "terminal.log"), "utf8");
    const exited = launched?.record != null && exitWritten(w, launched.record);
    const ended =
      launched?.record == null
        ? null
        : readEnded(launched.record, dispatchState(w));
    const configCalls = readFileSync(join(w.dir, "gh-calls.log"), "utf8")
      .split("\n")
      .filter((line) => line.includes("contents/"));
    throw new Error(
      `${String(error)}\nExit written ${exited}\n${JSON.stringify({ ending: ended?.state.kind, binding: ended?.record.epicAccept, configCalls })}\n${w.trackerOps().join("\n")}\n${log}`,
      { cause: error },
    );
  }
  const claim = readEpicAcceptClaim(comments[1]?.body ?? "", "#8");
  expect(claim.ok && claim.value.payload).toMatchObject({
    launchId: launched?.record,
    requestUrl: request,
    outcome: "ended",
  });
  const command = JSON.parse(
    readFileSync(join(w.dir, "claude-runs.jsonl"), "utf8"),
  );
  expect(command.argv.join(" ")).toContain("/jig:accept-epic #8");
  expect(
    readFileSync(join(command.cwd, ".config", "jig.yaml"), "utf8"),
  ).toEqual(CONFIG);
  const next = await tick(w, true);
  expect(next.repos[0]?.launches).toEqual([]);
  expect(next.repos[0]?.unplaced).toContainEqual(
    expect.objectContaining({
      cause: "epic-acceptance-needed",
      target: "#8",
    }),
  );
  expect(comments).toHaveLength(2);
}, 60_000);
