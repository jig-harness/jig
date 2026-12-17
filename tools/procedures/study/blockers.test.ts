/** What a host lacks before a study may be sealed: each thing is found on its own, and all of them at once. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { failed, ok } from "../../../plugin/shared/outcome.ts";
import type { Examination } from "../examination.ts";
import type { ResolvedProcedure } from "../resolve/types.ts";
import { INSTANCE, REPOSITORY, type TestHost, testHost } from "../test-host.ts";
import { blockersOf } from "./blockers.ts";
import type { Study } from "./study-file.ts";

let host: TestHost;
beforeEach(() => {
  host = testHost();
});
afterEach(() => host.cleanup());

const confined = { runner: ok({}) } as unknown as Examination;
const named = { grader: "An Example Person" } as Study;

/** The procedure the host grants, with what the host was found not to give it. */
const procedure = (...missing: string[]) =>
  ({
    id: INSTANCE,
    repository: REPOSITORY,
    capabilities: {
      requested: {
        access: host.request.access,
        agentProfile: "investigator",
        limits: {},
      },
      missing,
    },
  }) as unknown as ResolvedProcedure;

const found = (
  study: Study,
  procedures: ResolvedProcedure[],
  examined = confined,
) =>
  blockersOf(study, procedures, examined, host.sources).map(
    ({ kind, instance }) => [kind, instance],
  );

/** Let the judge's account spend `daily` dollars a day. */
const daily = (amount: string) =>
  host.machine(({ accounts }) => {
    const [account] = accounts;
    if (account !== undefined)
      account.spend_cap = { daily: amount, timezone: "UTC" };
  });

test("a host that gives everything blocks nothing", () => {
  expect(found(named, [procedure()])).toEqual([]);
});

test("everything that is missing is said at once, with whose it is", () => {
  host.grant((doc) => {
    doc.repositories = {};
  });
  const open = {
    runner: failed("not-confined", "no sandbox"),
  } as unknown as Examination;
  const study = { grader: null } as Study;
  expect(found(study, [procedure("context:workflow_scope")], open)).toEqual([
    ["isolation", null],
    ["grader", null],
    ["procedure", INSTANCE],
    ["inference", INSTANCE],
  ]);
});

test("a day that cannot hold one request at its worst is no budget, and one that just can is", () => {
  // 16,000 tokens in at $4 and 4,000 out at $20 a million.
  daily("0.144");
  expect(found(named, [procedure()])).toEqual([]);
  daily("0.143");
  expect(found(named, [procedure()])).toEqual([["budget", INSTANCE]]);
});
