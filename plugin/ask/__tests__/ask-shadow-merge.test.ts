/**
 * `jig ask` for a pull request names what the repository's delegated merge
 * policy, in shadow mode, would have done with it at the newest tick, from
 * the line that tick wrote, marked as a shadow's.
 */
import { afterEach, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { stoppedLedger } from "../../dispatch/__tests__/fixtures.ts";
import type {
  LineRepo,
  LineSnapshot,
} from "../../dispatch/lib/dashboard-contract.ts";
import { writeLine } from "../../dispatch/lib/line-store.ts";
import {
  ledgerOn,
  pullRequest,
  REPO,
  type SendWorld,
  sendWorld,
} from "../../send/__tests__/send-fixtures.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import type { AskAnswer } from "../lib/answer.ts";

const HEAD = "a".repeat(40);
const WOULD = `would merge PR #12 at ${HEAD} under class routine; no merge App is configured, so its eligibility and branch protection were not checked`;

let current: SendWorld | undefined;
afterEach(() => {
  current?.close();
  current = undefined;
});

function line(repos: LineRepo[]): LineSnapshot {
  return {
    version: 1,
    runId: "2026-12-05T12-00-00-000Z-1-aaaaaaaa",
    startedAt: "2026-12-05T12:00:00.000Z",
    finishedAt: "2026-12-05T12:01:00.000Z",
    exitStatus: 0,
    apply: true,
    applyWithheld: null,
    intervalMs: 300_000,
    longestTickMs: 60_000,
    plugin: "1.2.3",
    accounts: [],
    lastAccount: null,
    sessions: [],
    needs: [],
    queue: [],
    ready: [],
    repos,
  } as unknown as LineSnapshot;
}

const UNREAD =
  "PR #12 tracker evidence did not read. the tracker did not answer";

function world(
  shadowMerges?: LineRepo["shadowMerges"],
  failedReads: LineRepo["failedReads"] = [],
): SendWorld {
  const w = sendWorld();
  current = w;
  pullRequest(
    w,
    12,
    [],
    [ledgerOn(701, stoppedLedger(12, DRIVE_EXIT.CONVERGED))],
  );
  writeLine(
    line([
      {
        slug: REPO,
        path: w.repo,
        stages: ["rearm"],
        refused: null,
        failedReads,
        notes: [],
        ...(shadowMerges === undefined ? {} : { shadowMerges }),
      },
    ]),
    "{}",
    w.state,
  );
  return w;
}

it("names the shadow's verdict on this pull request, and no other's", async () => {
  const w = world(
    [
      { pr: 12, detail: WOULD },
      {
        pr: 120,
        detail:
          "PR #120 waits for a person. delegated merge refuses changes to notes/PR #12.md",
      },
    ],
    [
      {
        record: "forge",
        source: `shadow delegated merge at ${REPO}`,
        detail: UNREAD,
        shadow: true,
        pr: 12,
      },
      { record: "forge", source: "gh", detail: "PR #12 comments did not read" },
    ],
  );
  const json = await w.ask([`drive@${REPO}#12`, "--json"]);
  expectSpawnExit(json, 0);
  expect((JSON.parse(json.stdout) as AskAnswer).shadow).toEqual([
    { detail: WOULD, read: true, local: true },
    { detail: UNREAD, read: false, local: true },
  ]);
  const text = await w.ask([`drive@${REPO}#12`]);
  expectSpawnExit(text, 0);
  expect(text.stdout).toContain(`shadow merge: ${WOULD}`);
  expect(text.stdout).toContain(`shadow merge (failed read): ${UNREAD}`);
});

it("leaves the field out where no shadow ran", async () => {
  const w = world();
  const json = await w.ask([`drive@${REPO}#12`, "--json"]);
  expectSpawnExit(json, 0);
  expect(JSON.parse(json.stdout)).not.toHaveProperty("shadow");
});
