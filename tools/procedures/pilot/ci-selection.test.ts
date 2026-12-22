/**
 * The CI test selection procedure from end to end: the package as a study
 * resolves it from a pinned catalog, its check in this host's own sandbox over
 * cases frozen from real commits, and a judge behind a loopback provider.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import type { CaseSnapshot } from "../contract.ts";
import { changedPathsReader } from "../readers.ts";
import type { FrozenCheck } from "../responses.ts";
import type { CaseResult } from "../run.ts";
import type { SanitizePolicy } from "../sanitize.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { type TestHost, testHost } from "../test-host.ts";
import { answer, type Provider, provider } from "../test-judge.ts";
import type { Comparison } from "../test-repo.ts";
import {
  testOwnershipReader,
  validationPlanReader,
} from "./routing-readers.ts";
import {
  grantPilot,
  pilotCase,
  pilotProcedure,
  type ResolvedPilot,
  replayPilot,
} from "./test-pilot.ts";
import { CATALOG, routedChange, WORKFLOW } from "./test-routing.ts";
import { workflowScopeReader } from "./workflow-reader.ts";

const { confinedTest, runner } = await confinementSuite("CI test selection");
const ROOT = join(import.meta.dir, "../../..");
const EDIT = "export const changed = 2;\n";
/** A path without a test owner, and nothing else that asks for every test. */
const UNOWNED = { "services/ledger/book.ts": EDIT };
/** The same gap beside a file that every test run loads. */
const JUSTIFIED = { ...UNOWNED, "bunfig.toml": "[test]\n" };
/** A change whose tests are selected by their owner. */
const NARROWED = { "services/orders/main.ts": EDIT };
/** The most bytes a judge request may have. */
const MOST_BYTES = 16_000;

let server: Provider;
let host: TestHost;
let pilot: ResolvedPilot;

beforeAll(async () => {
  server = provider();
  host = newHost();
  pilot = await pilotProcedure(host, "service-tests");
});
afterAll(async () => {
  host.cleanup();
  await server.stop();
});

/** A host that allows the procedure and has run nothing yet. */
function newHost(): TestHost {
  const made = testHost(server.url);
  grantPilot(made);
  return made;
}

const policyOf = ({ dir }: TestHost): SanitizePolicy => ({
  version: 1,
  exact: [dir],
});

function frozen(
  name: string,
  change: Comparison,
  on: TestHost = host,
): Promise<CaseSnapshot> {
  const readers = [
    changedPathsReader,
    testOwnershipReader,
    validationPlanReader,
    workflowScopeReader(),
  ];
  return pilotCase(name, change, pilot, readers, {
    policy: policyOf(on),
    scope: "repository",
  });
}

/** Replay one case, its judge answering with `judged`. */
async function replay(
  snapshot: CaseSnapshot,
  judged: object,
  on: TestHost = host,
): Promise<CaseResult> {
  server.respond = (name) =>
    answer(
      JSON.stringify({
        version: 1,
        case: name,
        status: "complete",
        dispositions: [],
        additions: [],
        ...judged,
      }),
    );
  const { instance } = pilot;
  const policy = policyOf(on);
  const report = await replayPilot(on, instance, [snapshot], runner(), policy);
  const [result] = report.cases;
  if (result === undefined) throw new Defect("the case was not run");
  return result;
}

function checkOf({ check }: CaseResult): FrozenCheck {
  if (!check.ok) throw new Defect(check.failure.reason);
  return check.value;
}

/** The last request the provider got: its instructions, its message and its size. */
function lastRequest() {
  const body = server.requests.at(-1)?.body;
  if (body === undefined) throw new Defect("nothing was sent");
  const { system, messages } = JSON.parse(body);
  return {
    system: JSON.stringify(system),
    message: JSON.parse(messages[0].content),
    bytes: Buffer.byteLength(body),
  };
}

const DISPOSITION = {
  id: "owner-1",
  decision: "dismiss",
  evidence: ["changed_paths", "validation_plan"],
  reason: "Every test run loads bunfig.toml, which the change edits too.",
};

confinedTest(
  "the judge sees the frozen report of the pinned check, and dismisses a finding with evidence",
  async () => {
    const snapshot = await frozen("T", routedChange(JUSTIFIED));
    const result = await replay(snapshot, { dispositions: [DISPOSITION] });
    expect(result).toMatchObject({
      reason: null,
      check: {
        value: {
          findings: [
            {
              id: "owner-1",
              scope: "services/ledger/",
              cause: "missing-test-owner",
            },
          ],
        },
      },
      judge: { value: { dispositions: [DISPOSITION], additions: [] } },
    });
    const { system, message } = lastRequest();
    expect(system).toContain("tests selected for one past change");
    expect(message.check).toEqual(JSON.parse(checkOf(result).text));
    expect(Object.keys(message.evidence).sort()).toEqual([
      "changed_paths",
      "test_ownership",
      "validation_plan",
      "workflow_scope",
    ]);
  },
  TIMEOUT,
);

confinedTest(
  "a case without a candidate is judged too, and the judge adds a finding",
  async () => {
    const addition = {
      id: "C",
      kind: "coverage",
      scope: "services/orders",
      cause: "missing-test",
      evidence: ["changed_paths", "test_ownership", "validation_plan"],
      claim: "A required test for another changed path is absent.",
      recommendation: "Restore the missing test to the suite.",
    };
    const before = server.requests.length;
    const snapshot = await frozen("N", routedChange(NARROWED));
    const result = await replay(snapshot, { additions: [addition] });
    expect(checkOf(result).findings).toEqual([]);
    expect(result).toMatchObject({
      reason: null,
      judge: { value: { dispositions: [], additions: [addition] } },
    });
    expect(server.requests).toHaveLength(before + 1);
  },
  TIMEOUT,
);

confinedTest(
  "an uncertain disposition is kept as one",
  async () => {
    const uncertain = {
      ...DISPOSITION,
      decision: "uncertain",
      reason: "The areas do not say whether the ledger has tests elsewhere.",
    };
    const snapshot = await frozen("Q", routedChange(UNOWNED));
    const result = await replay(snapshot, { dispositions: [uncertain] });
    expect(result).toMatchObject({
      reason: null,
      judge: { value: { dispositions: [uncertain] } },
    });
  },
  TIMEOUT,
);

describe("an answer that is refused leaves the check's report as it was", () => {
  const refused: [string, object][] = [
    ["leaves out a disposition", {}],
    [
      "cites evidence the case has not",
      { dispositions: [{ ...DISPOSITION, evidence: ["test_results"] }] },
    ],
    [
      "dismisses without evidence",
      { dispositions: [{ ...DISPOSITION, evidence: [] }] },
    ],
  ];
  for (const [what, judged] of refused)
    confinedTest(
      `one that ${what}`,
      async () => {
        const change = routedChange(JUSTIFIED);
        const reports: CaseResult[] = [];
        for (const answered of [{ dispositions: [DISPOSITION] }, judged]) {
          // Only a first attempt counts, so each answer has a host of its own.
          const own = newHost();
          try {
            const snapshot = await frozen("R", change, own);
            reports.push(await replay(snapshot, answered, own));
          } finally {
            own.cleanup();
          }
        }
        const [kept, left] = reports;
        if (kept === undefined || left === undefined)
          throw new Defect("a replay is missing");
        expect(kept.reason).toBeNull();
        expect(left).toMatchObject({
          reason: "malformed-response",
          judge: { ok: false, failure: { code: "malformed-response" } },
        });
        expect(checkOf(left).text).toBe(checkOf(kept).text);
        expect(checkOf(left).digest).toBe(checkOf(kept).digest);
      },
      TIMEOUT,
    );
});

/**
 * Directories that no catalog of this repository holds, so each is a gap of its
 * own whatever the installed one says. Each adds a finding to the one request,
 * which also carries the installed workflow's test steps, so the count leaves
 * the workflow room to gain a step.
 */
const STRAY = ["a", "b", "c"].map((name) => `stray-${name}/`);

/** A change to files of several areas and of none, under this repository's own catalog and workflow as they are installed. */
function ownRules(): Comparison {
  const installed = (path: string) => readFileSync(join(ROOT, path), "utf8");
  return routedChange(
    {
      "packages/harness/src/skills/drive-pr/drive.ts": EDIT,
      "packages/harness/src/skills/drive-pr/drive.test.ts": EDIT,
      "plugin/skills/drive-pr/SKILL.md": "# Drive\n",
      "plugin/shared/example.ts": EDIT,
      "design/example.md": "# Design\n",
      "changes/example.md": "Example.\n",
      "bunfig.toml": "[test]\n",
      "package.json": "{}\n",
      ...Object.fromEntries(STRAY.map((dir) => [`${dir}example.ts`, EDIT])),
    },
    {
      [CATALOG]: installed(".config/change-areas.yaml"),
      [WORKFLOW]: installed(".github/workflows/gates.yml"),
    },
  );
}

confinedTest(
  "a change across this repository's areas, with several gaps, fits in one request",
  async () => {
    const before = server.requests.length;
    const result = await replay(await frozen("S", ownRules()), {});
    const { findings } = checkOf(result);
    expect(findings.map(({ scope }) => scope)).toEqual(STRAY);
    expect(server.requests.length, JSON.stringify(result.judge)).toBe(
      before + 1,
    );
    const { message, bytes } = lastRequest();
    expect(message.case).toBe("S");
    expect(bytes).toBeLessThan(MOST_BYTES);
  },
  TIMEOUT,
);

test("a case whose workflow is not at its head is kept as incomplete", async () => {
  const change = routedChange({ ...UNOWNED, [WORKFLOW]: null });
  const { manifest } = await frozen("U", change);
  expect(manifest).toMatchObject({
    status: "incomplete",
    missing: ["workflow_scope"],
  });
});
