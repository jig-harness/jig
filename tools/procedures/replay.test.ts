/**
 * A whole replay over the real parts: a case frozen from a real repository, a
 * check in this host's own sandbox, and a judge request that reaches a
 * loopback provider.
 */
import { afterAll, beforeAll, expect } from "bun:test";
import { join } from "node:path";
import { withLedgerPath } from "../../plugin/shared/outbound/ledger.ts";
import { Defect, type Outcome } from "../../plugin/shared/outcome.ts";
import type { CaseSnapshot, CheckRunner } from "./contract.ts";
import { changedPathsReader } from "./readers.ts";
import { prepareRun, type RunReport, runPrepared } from "./run.ts";
import type { SanitizePolicy } from "./sanitize.ts";
import { buildSnapshot } from "./snapshot.ts";
import { openAttempts } from "./spend.ts";
import { confinementSuite, TIMEOUT } from "./test-confinement.ts";
import { INSTANCE, REPOSITORY, type TestHost, testHost } from "./test-host.ts";
import {
  INSTRUCTIONS,
  type Provider,
  provider,
  staged,
  STUDY,
} from "./test-judge.ts";
import { comparison } from "./test-repo.ts";

const { confinedTest, runner } = await confinementSuite("replay");

/** A check that reports what it was given and what it can see of the host. */
const CHECK = `
import { existsSync, readFileSync } from "node:fs";
const request = JSON.parse(await Bun.stdin.text());
const paths = JSON.parse(readFileSync(request.evidence.changed_paths, "utf8"));
const seen = request.parameters.outside.filter((path) => existsSync(path));
console.log(JSON.stringify({
  version: 1, case: request.case, status: "complete",
  findings: [{
    id: "B", kind: "full-suite", scope: request.scope, cause: "missing-test-owner",
    evidence: ["changed_paths"],
    claim: "sees " + JSON.stringify(paths).includes("src/old-name.ts") + " " + seen.length,
    recommendation: "Name an owner.",
  }],
}));
`;

let server: Provider;
let host: TestHost;

beforeAll(() => {
  server = provider();
  host = testHost(server.url);
});
afterAll(async () => {
  host.cleanup();
  await server.stop();
});

function settled<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Defect(outcome.failure.reason);
  return outcome.value;
}

async function replay(
  name: string,
  check: string,
  real: CheckRunner,
): Promise<{ report: RunReport; snapshot: CaseSnapshot }> {
  const { repo, base, head } = comparison();
  const policy: SanitizePolicy = { version: 1, exact: [host.dir] };
  const snapshot = settled(
    await buildSnapshot(
      {
        study: STUDY,
        instance: INSTANCE,
        case: name,
        repository: REPOSITORY,
        base,
        head,
        scope: "services/example",
        observedAt: "2026-12-16T00:00:00Z",
        required: ["changed_paths"],
      },
      { gitDir: repo.gitDir, repository: REPOSITORY },
      [changedPathsReader],
      policy,
    ),
  );
  const prepared = settled(
    prepareRun({
      study: STUDY,
      instance: {
        id: INSTANCE,
        repository: REPOSITORY,
        access: ["snapshot.read", "judge.send"],
        program: [staged("check.ts", check)],
        instructions: INSTRUCTIONS,
        parameters: { outside: [repo.dir, join(repo.gitDir, "objects")] },
        limits: {},
      },
      cases: [snapshot],
      grants: host.sources,
      runner: real.identity,
      policy,
      runMs: 60_000,
    }),
  );
  const attempts = settled(openAttempts(host.store));
  const report = await withLedgerPath(host.ledger, () =>
    runPrepared(prepared, { attempts, runner: real }),
  );
  return { report, snapshot };
}

confinedTest(
  "a frozen case passes the confined check and then the judge, once",
  async () => {
    const { report, snapshot } = await replay("T", CHECK, runner());
    const [result] = report.cases;
    expect(result).toMatchObject({
      manifest: snapshot.digest,
      reason: null,
      check: { value: { findings: [{ claim: "sees true 0" }] } },
      judge: { value: { dispositions: [{ id: "B", decision: "dismiss" }] } },
      charge: { state: "settled" },
    });
    expect(server.requests).toHaveLength(1);
  },
  TIMEOUT,
);

confinedTest(
  "a check that prints a sensitive value sends nothing",
  async () => {
    const before = server.requests.length;
    const leaking = CHECK.replace(
      '"Name an owner."',
      JSON.stringify(`Look in ${host.dir}`),
    );
    const { report } = await replay("U", leaking, runner());
    expect(report.cases[0]).toMatchObject({ reason: "unsafe-output" });
    expect(JSON.stringify(report)).not.toContain(host.dir);
    expect(server.requests).toHaveLength(before);
  },
  TIMEOUT,
);
