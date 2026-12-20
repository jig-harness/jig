import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { parseConfig } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-config.ts";
import {
  ceremonyRatioSignal,
  computeEpicUnits,
  type PrFact,
  type IssueFact,
  unattributedCeremony,
} from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health.ts";
import {
  forgeRearmReader,
  rearmsFromSnapshot,
} from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-rearms.ts";
import * as forge from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-forge.ts";
import * as proc from "../../../plugin/shared/drive/proc.ts";
import type { RestSpendGate } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-budget.ts";
import * as trusted from "../../../packages/harness/src/shared/trusted-authors.ts";
import {
  ledgerFromState,
  renderLedger,
  snapshotFrom,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  type RunDeps,
  runFleetHealth,
} from "../../../packages/harness/src/skills/drive-pr/fleet-health.ts";

const at = "2026-09-05T00:00:00Z";
const window = {
  sinceMs: Date.parse("2026-09-01"),
  untilMs: Date.parse("2026-09-15"),
};
const raw = yaml.load(
  readFileSync(join(import.meta.dir, "fixtures/fleet-health.yaml"), "utf8"),
) as {
  ceremony: {
    weights: Record<string, number>;
    unmeasured: Record<string, string>;
  };
};
raw.ceremony.weights.drive_rearms = 2;
raw.ceremony.unmeasured = {};

function depsFor(
  prs: Awaited<ReturnType<RunDeps["listCandidates"]>>["prs"],
  driveRearms: RunDeps["driveRearms"],
): RunDeps {
  return {
    cfg: parseConfig(raw),
    nowMs: () => window.untilMs,
    cadenceMs: () => window.untilMs,
    budget: async () => ({ remaining: 5000, resetAt: at }),
    listCandidates: async () => ({ prs, capped: false, floorStopped: false }),
    reviewedHeads: async () => 0,
    samplePr: async () => {
      throw new Error("no expensive sample needed");
    },
    driveRearms,
    prFiles: async () => [],
    prBody: async () => "",
    classifier: null,
    classifierError: "no catalog",
    tracker: null,
    trackerError: "no tracker",
    fetchIssues: async () => new Map(),
    fetchWindowIssues: async () => ({
      followups: [],
      sdlcIssues: [],
      completed: [],
    }),
    fetchEpicActivity: async () => [],
    fetchAcceptedEpics: async () => new Set(),
    fetchEpicComments: async () => ({ uuid: "epic", comments: [] }),
    note: () => undefined,
  };
}

test("re-arms contribute their configured weight only inside the window, without needing review rounds", () => {
  const cfg = parseConfig(raw);
  const pr: PrFact = {
    number: 1,
    title: "work",
    state: "OPEN",
    mergedAt: null,
    issueRefs: ["ENG-1"],
    rounds: [],
    postReviewShare: null,
    postReviewAdditions: 0,
    openingAdditions: 0,
    threads: { total: 0, answered: 0, accepted: 0 },
    productPr: null,
    driveRearms: [at, at, "2026-09-15T00:00:00Z", "2026-08-31T00:00:00Z"],
  };
  const issue: IssueFact = {
    id: "ENG-1",
    title: "Epic",
    labels: ["epic"],
    createdAt: at,
    completedAt: null,
    stateType: "started",
    description: "",
    ancestors: [],
  };
  const input = {
    cfg,
    window,
    prs: [pr],
    issues: new Map([["ENG-1", issue]]),
    followups: [],
    sdlcIssues: [],
    completed: [],
    acceptedEpics: new Set<string>(),
  };
  const u = computeEpicUnits(input).get("ENG-1");
  expect(u?.ceremony.weighted).toBe(4);
  if (u === undefined) throw new Error("the epic must have re-arm ceremony");
  const signal = ceremonyRatioSignal(u, cfg);
  expect(signal?.evidence.join(" ")).toContain("2 re-arm(s)");
  expect(signal?.evidence.join(" ")).not.toContain("lower bound");
  expect(unattributedCeremony({ ...input, issues: new Map() })).toBe(2);
});

test("the trusted canonical ledger supplies re-arms, and unreadable or older history stays unknown", () => {
  const ledger = ledgerFromState(
    {
      ...freshState(1),
      events: [
        { at, round: 1, kind: "rearm", cause: "answered" },
        { at, round: 1, kind: "restart", cause: "stall" },
      ],
    },
    {
      generation: 1,
      driver: {
        actor: "worker",
        clone: "clone-a",
        heartbeat: at,
        state: "running",
      },
      narrative: [],
      claims: [],
    },
  );
  const snapshot = () => {
    const rendered = renderLedger(ledger);
    if ("error" in rendered) throw new Error(rendered.error);
    return snapshotFrom(
      [
        {
          id: 1,
          login: "maintainer",
          association: "MEMBER",
          updatedAt: at,
          body: rendered.body,
        },
      ],
      "maintainer",
    );
  };
  expect(rearmsFromSnapshot(snapshot())).toEqual([at]);
  delete ledger.events;
  expect(rearmsFromSnapshot(snapshot())).toBe(
    "the ledger predates re-arm event history",
  );
  expect(rearmsFromSnapshot("comments unreadable: request timed out")).toBe(
    "comments unreadable: request timed out",
  );
  expect(rearmsFromSnapshot(snapshotFrom([], "maintainer"))).toEqual([]);
});

test("an unreadable forge identity leaves re-arm history unknown", async () => {
  const login = spyOn(trusted, "readGitHubRepositoryLogin").mockResolvedValue(
    null,
  );
  const snapshot = spyOn(forge, "readLedgerSnapshot");
  try {
    await expect(forgeRearmReader("owner/repo")(1)).resolves.toBe(
      "the forge login could not be resolved",
    );
    expect(snapshot).not.toHaveBeenCalled();
  } finally {
    login.mockRestore();
    snapshot.mockRestore();
  }
});

test("older configurations receive the re-arm weight and drop only its obsolete unmeasured entry", () => {
  const old = structuredClone(raw);
  delete old.ceremony.weights.drive_rearms;
  old.ceremony.unmeasured = {
    drive_rearms: "per clone",
    handoffs: "no dated history",
  };
  const cfg = parseConfig(old);
  expect(cfg.ceremony.weights.driveRearms).toBe(1);
  expect(cfg.ceremony.unmeasured).toEqual({ handoffs: "no dated history" });
});

test("the collector reads a cheap PR's ledger and reports an unreadable history as a gap", async () => {
  const reads: number[] = [];
  const deps = depsFor(
    [
      {
        number: 1,
        title: "work",
        state: "OPEN",
        body: "",
        createdAt: at,
        updatedAt: at,
        mergedAt: null,
        closedAt: null,
      },
    ],
    async (pr) => {
      reads.push(pr);
      return "comments unreadable: request timed out";
    },
  );
  const result = await runFleetHealth(
    { until: "2026-09-15", days: 14, limit: 10, concurrency: 1 },
    deps,
  );
  expect(reads).toEqual([1]);
  expect(result.report.gaps).toContain(
    "#1: drive re-arms could not be read from the forge ledger (comments unreadable: request timed out)",
  );
  const successful = await runFleetHealth(
    { until: "2026-09-15", days: 14, limit: 10, concurrency: 1 },
    { ...deps, driveRearms: async () => [at] },
  );
  expect(successful.report.caveats.join(" ")).toContain(
    "1 ceremony unit(s) name no epic",
  );
  const thrown = await runFleetHealth(
    { until: "2026-09-15", days: 14, limit: 10, concurrency: 1 },
    {
      ...deps,
      driveRearms: async () => {
        throw new Error("permission denied");
      },
    },
  );
  expect(thrown.report.gaps).toContain(
    "#1: drive re-arms could not be read from the forge ledger (permission denied)",
  );
});

test("the collector retains a historical PR when a drive re-arm falls in the window", async () => {
  const reads: number[] = [];
  const result = await runFleetHealth(
    { until: "2026-09-15", days: 14, limit: 10, concurrency: 1 },
    depsFor(
      [
        {
          number: 2,
          title: "historical work",
          state: "CLOSED",
          body: "",
          createdAt: "2026-08-01T00:00:00Z",
          updatedAt: "2026-09-20T00:00:00Z",
          mergedAt: null,
          closedAt: "2026-09-20T00:00:00Z",
        },
      ],
      async (pr) => {
        reads.push(pr);
        return [at];
      },
    ),
  );
  expect(reads).toEqual([2]);
  expect(result.report.counts.prs).toBe(1);
});

test("the collector reports an unreadable re-arm ledger even when no fact is retained", async () => {
  const result = await runFleetHealth(
    { until: "2026-09-15", days: 14, limit: 10, concurrency: 1 },
    depsFor(
      [
        {
          number: 3,
          title: "historical work",
          state: "CLOSED",
          body: "",
          createdAt: "2026-08-01T00:00:00Z",
          updatedAt: "2026-08-02T00:00:00Z",
          mergedAt: null,
          closedAt: "2026-08-02T00:00:00Z",
        },
      ],
      async () => "comments unreadable: request timed out",
    ),
  );
  expect(result.report.counts.prs).toBe(0);
  expect(result.report.gaps).toContain(
    "#3: drive re-arms could not be read from the forge ledger (comments unreadable: request timed out)",
  );
});

// ── the charged read ─────────────────────────────────────────────────────────

/** A gate that records every charge and permits them all. */
function countingGate() {
  const charges: number[] = [];
  const gate: RestSpendGate = {
    charge: async (n = 1) => {
      charges.push(n);
      return { settled: () => undefined };
    },
  };
  return { charges, gate };
}

/** A gate that refuses every charge, as the floor does. */
const refusingGate = (): RestSpendGate => ({
  charge: async () =>
    "spending 1 more REST request(s) would take the shared budget below the 1500 floor reserved for every other agent on the token",
});

/** A `gh api -i` answer: the status line, an ETag, and the body. */
const http = (body: string) => `HTTP/2.0 200 OK\r\nEtag: "e"\r\n\r\n${body}`;

/** The run result a successful `gh` call reports. */
const runOk = (stdout: string) => ({
  code: 0,
  stdout,
  stderr: "",
  timedOut: false,
  bufferExceeded: false,
  spawnFailed: false,
  stderrTail: "",
});

/** A rendered ledger body with one re-arm event, as the drive posts it. */
function ledgerBody(): string {
  const rendered = renderLedger(
    ledgerFromState(
      {
        ...freshState(1),
        events: [{ at, round: 1, kind: "rearm", cause: "answered" }],
      },
      {
        generation: 1,
        driver: {
          actor: "worker",
          clone: "clone-a",
          heartbeat: at,
          state: "running",
        },
        narrative: [],
        claims: [],
      },
    ),
  );
  if ("error" in rendered) throw new Error(rendered.error);
  return rendered.body;
}

/** A forge comment object carrying the ledger, by an author other than the reader. */
function driverLedgerComment(body: string) {
  return {
    id: 1,
    body,
    updated_at: at,
    author_association: "CONTRIBUTOR",
    user: { login: "driver" },
  };
}

test("a charged rearm read charges its login, each comment page and each permission lookup before they are sent", async () => {
  const { charges, gate } = countingGate();
  const login = spyOn(trusted, "readGitHubRepositoryLogin").mockResolvedValue(
    "me",
  );
  const permission = spyOn(
    trusted,
    "readGitHubRepositoryPermission",
  ).mockResolvedValue("write");
  const pages: string[] = [];
  const gh = spyOn(proc, "ghCall").mockImplementation(
    async (args: string[]) => {
      pages.push(args.join(" "));
      return runOk(http(JSON.stringify([driverLedgerComment(ledgerBody())])));
    },
  );
  try {
    expect(
      await forgeRearmReader("o/r")(7, undefined, undefined, gate),
    ).toEqual([at]);
  } finally {
    login.mockRestore();
    permission.mockRestore();
    gh.mockRestore();
  }
  // One request for the run's identity read, one per comment page, one per
  // permission lookup the ledger's author needs — each charged before it
  // is sent.
  expect(charges).toEqual([1, 1, 1]);
  expect(pages).toEqual([
    "api -i repos/o/r/issues/7/comments?per_page=100&page=1",
  ]);
});

test("a charged rearm read charges each comment page of a long conversation, one at a time", async () => {
  const { charges, gate } = countingGate();
  const login = spyOn(trusted, "readGitHubRepositoryLogin").mockResolvedValue(
    "me",
  );
  const permission = spyOn(
    trusted,
    "readGitHubRepositoryPermission",
  ).mockResolvedValue("write");
  const gh = spyOn(proc, "ghCall").mockImplementation(
    async (args: string[]) => {
      const page = Number(
        /[&?]page=(\d+)/.exec(args[args.length - 1] ?? "")?.[1],
      );
      const rows =
        page === 1
          ? Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              body: `note ${i}`,
              updated_at: at,
              author_association: "NONE",
              user: { login: "chatty" },
            }))
          : [driverLedgerComment(ledgerBody())];
      return runOk(http(JSON.stringify(rows)));
    },
  );
  try {
    expect(
      await forgeRearmReader("o/r")(7, undefined, undefined, gate),
    ).toEqual([at]);
  } finally {
    login.mockRestore();
    permission.mockRestore();
    gh.mockRestore();
  }
  expect(charges).toEqual([1, 1, 1, 1]);
});

test("a charged rearm read of a hub-held listing charges the login and its permission lookups, never a comment page", async () => {
  const { charges, gate } = countingGate();
  const login = spyOn(trusted, "readGitHubRepositoryLogin").mockResolvedValue(
    "me",
  );
  const permission = spyOn(
    trusted,
    "readGitHubRepositoryPermission",
  ).mockResolvedValue("write");
  const gh = spyOn(proc, "ghCall");
  try {
    expect(
      await forgeRearmReader("o/r")(
        7,
        undefined,
        [driverLedgerComment(ledgerBody())],
        gate,
      ),
    ).toEqual([at]);
    expect(gh).not.toHaveBeenCalled();
  } finally {
    login.mockRestore();
    permission.mockRestore();
    gh.mockRestore();
  }
  expect(charges).toEqual([1, 1]);
});

test("a floor-refused charge stops the rearm read as a BudgetError, never as an unreadable ledger", async () => {
  const login = spyOn(trusted, "readGitHubRepositoryLogin").mockResolvedValue(
    "me",
  );
  const permission = spyOn(
    trusted,
    "readGitHubRepositoryPermission",
  ).mockResolvedValue("write");
  try {
    await expect(
      forgeRearmReader("o/r")(7, undefined, undefined, refusingGate()),
    ).rejects.toThrow(
      "spending 1 more REST request(s) would take the shared budget below the 1500 floor",
    );
    // A floor the probe can lift does not poison the run: the identity read
    // is retried by the next pull request, not memoized as refused.
    const { gate } = countingGate();
    expect(
      await forgeRearmReader("o/r")(
        8,
        undefined,
        [driverLedgerComment(ledgerBody())],
        gate,
      ),
    ).toEqual([at]);
    // The refused read never reached the identity reader, so the login was
    // asked once: by the retried read.
    expect(login).toHaveBeenCalledTimes(1);
  } finally {
    login.mockRestore();
    permission.mockRestore();
  }
});
