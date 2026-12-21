// Defects the joined replay must notice: real storage built with one behaviour
// changed, or wrapped so one call answers wrongly, replayed over the recorded
// cases.

import { beforeAll, expect, test } from "bun:test";
import * as storage from "../../packages/hub/src/storage/index.ts";
import { recoveryFixture } from "../design/hub-storage-recovery-fixture.ts";
import { loadReplayCases, type ReplayCase } from "./hub-replay/cases.ts";
import { STORAGE_FAULTS, storageFaults } from "./hub-replay/faults.ts";
import { GrantLedger } from "./hub-replay/grant-ledger.ts";
import { runGate } from "./hub-replay/gate.ts";
import {
  buildMutatedStorage,
  type Replacement,
} from "./hub-replay/mutated-storage.ts";
import { formatReport } from "./hub-replay/report.ts";
import { storageSubject } from "./hub-replay/storage-subject.ts";
import {
  type StorageModule,
  StorageWorld,
} from "./hub-replay/storage-world.ts";
import {
  firstDifference,
  replayCase,
  type ReplaySubject,
} from "./hub-replay/subject.ts";

const root = new URL("../..", import.meta.url).pathname;
const STORAGE = "packages/hub/src/storage";
/** Full replay gates run every recorded case against on-disk SQLite and
 * recovery-log files; the 30 s default expires under CI disk contention. */
const GATE_TIMEOUT_MS = 90_000;
let cases: ReplayCase[];

beforeAll(async () => {
  cases = await loadReplayCases(root);
});

const caseNamed = (name: string) => {
  const found = cases.find((c) => c.name === name);
  if (!found) throw new Error(`No case ${name}`);
  return found;
};

/** Run against a storage build with the replacements applied. */
async function withMutation<T>(
  replacements: Replacement[],
  use: (module: StorageModule) => Promise<T>,
): Promise<T> {
  const built = await buildMutatedStorage(root, replacements);
  try {
    return await use(built.module);
  } finally {
    built.cleanup();
  }
}

/** Commit a transition without appending it when its payload holds `marker`. */
const skipAppendOf = (marker: string): Replacement[] => [
  {
    file: `${STORAGE}/recovered.ts`,
    find: "const confirmed = await options.log.append(request);",
    replace: `const confirmed = new TextDecoder().decode(payload).includes(${JSON.stringify(marker)})
        ? ({ ok: true, value: { seq, digest: expected } } as const)
        : await options.log.append(request);`,
  },
];

test.each([
  {
    what: "settlement",
    marker: "confirmed-absent",
    name: "lost_reply_crash_recover",
    step: 11,
  },
  { what: "escalation", marker: "escalated", name: "escalate_twice", step: 3 },
])(
  "a recorded $what committed without its recovery-log entry differs on effects",
  async ({ marker, name, step }) => {
    const run = await withMutation(skipAppendOf(marker), (module) =>
      replayCase(storageSubject(module), caseNamed(name)),
    );
    expect(firstDifference(run)).toMatchObject({
      case: name,
      step,
      facet: "effects",
      expected: { logAppends: 1 },
      observed: { logAppends: 0 },
    });
  },
);

test(
  "storage that keeps the exclusive target after a burn settlement fails the gate",
  async () => {
    const report = await withMutation(
      [
        {
          file: `${STORAGE}/settlement.ts`,
          find: "UPDATE exclusive_target SET reservation=NULL",
          replace: "UPDATE exclusive_target SET reservation=reservation",
        },
      ],
      (module) =>
        runGate({
          root,
          storage: module,
          skip: ["evidence", "contract-cases", "faults", "archive"],
        }),
    );
    expect(report.ok).toBe(false);
    const failures = report.stages.flatMap((s) => s.failures);
    expect(failures.join("\n")).toMatch(
      /lost_reply_crash_recover step 11 .*durable.*"targetHeldBy":null.*observed.*"targetHeldBy":0/,
    );
  },
  GATE_TIMEOUT_MS,
);

test("storage that refuses every reservation catches no seeded fault", async () => {
  const refuseAll: Replacement[] = [
    {
      file: `${STORAGE}/effects.ts`,
      find: 'if (expiresAtMs <= nowMs) return conflict("lease-lost");',
      replace: 'if (expiresAtMs > 0) return conflict("lease-lost");',
    },
  ];
  const faults = Object.fromEntries(
    Object.keys(STORAGE_FAULTS).map((fault) => [
      fault,
      { replacements: refuseAll, note: "every reservation is refused" },
    ]),
  );
  const results = await storageFaults(
    root,
    cases,
    storageSubject(storage),
    faults,
  );
  expect(results.map((r) => r.fault).sort()).toEqual([
    "anyGrant",
    "bareReadSettles",
    "regrantOnRecover",
    "rivalAfterExpiry",
  ]);
  for (const result of results) {
    expect(result.caught).toBe(false);
    expect(result.reason).toContain("the first difference is at step 1");
  }
});

/** A revocation is recorded, and its new revision stays enabled. */
const REVOKES_NOTHING: Replacement[] = [
  {
    file: `${STORAGE}/directory.ts`,
    find: "enabled: input.enabled ? 1n : 0n,",
    replace: "enabled: 1n,",
  },
  {
    file: `${STORAGE}/directory.ts`,
    find: "const enabled = input.enabled && destinations.includes(p);",
    replace: "const enabled = destinations.includes(p);",
  },
];

test("a stored grant no model revision stands for is never read as no grant", async () => {
  const ledger = new GrantLedger();
  ledger.opened(1, 1, true);
  ledger.revoked(1, 2);
  expect(ledger.toModel(1, 1)).toBe(1);
  expect(ledger.toModel(1, 2)).toBe(
    "stored revision 2 stands for no model revision",
  );
  const run = await withMutation(REVOKES_NOTHING, (module) =>
    replayCase(
      storageSubject(module),
      caseNamed("revoked_lease_cannot_reserve"),
    ),
  );
  expect(firstDifference(run)).toMatchObject({
    step: 1,
    facet: "state",
    expected: { grants: [{ host: 1, enabled: null }] },
    observed: {
      grants: [
        { host: 1, enabled: "stored revision 2 stands for no model revision" },
      ],
    },
  });
});

test.each([
  {
    what: "a missing partition",
    sql: "DELETE FROM access_revision WHERE p='work'",
    reads: "grant recorded in 1 of 2 partitions",
  },
  {
    what: "partitions that disagree",
    sql: "UPDATE access_revision SET enabled=0 WHERE p='directory'",
    reads: "the directory and work partitions disagree on the grant",
  },
])("$what never reads as no grant", async ({ sql, reads }) => {
  using fixture = recoveryFixture();
  const world = new StorageWorld(storage, fixture);
  try {
    await world.start(caseNamed("successful_launch").initial);
    expect(world.reader.readState([1]).grants).toEqual([
      { host: 1, enabled: 1 },
    ]);
    fixture.db.run(sql);
    expect(world.reader.readState([1]).grants).toEqual([
      { host: 1, enabled: reads },
    ]);
  } finally {
    world.close();
  }
});

test("an error inside storage stops the replay with its cause, not a refusal code", async () => {
  const failing = withMutation(
    [
      {
        file: `${STORAGE}/recovered.ts`,
        find: "const confirmed = await options.log.append(request);",
        replace:
          'if (new TextDecoder().decode(payload).includes("possibly-started")) throw new Error("the disk is gone"); const confirmed = await options.log.append(request);',
      },
    ],
    (module) =>
      replayCase(storageSubject(module), caseNamed("successful_launch")),
  );
  await expect(failing).rejects.toThrow(
    /storage successful_launch step 2 .*the disk is gone/,
  );
});

test("a stale replacement text is named in the fault's reason", async () => {
  const [result] = await storageFaults(root, cases, storageSubject(storage), {
    anyGrant: {
      replacements: [
        { file: `${STORAGE}/replay.ts`, find: "no such guard", replace: "" },
      ],
      note: "stale",
    },
  });
  expect(result?.caught).toBe(false);
  expect(result?.reason).toContain(
    "replay.ts: the text to replace occurs 0 times, not once: no such guard",
  );
});

test("a mutation that does not parse names the build error", async () => {
  const broken = buildMutatedStorage(root, [
    {
      file: `${STORAGE}/replay.ts`,
      find: "if (!checkedGenerationAndGrant(db, input)) return grantStale;",
      replace: "if (",
    },
  ]);
  await expect(broken).rejects.toThrow(
    /did not build: .*(Expected|Unexpected)/,
  );
});

/** The real storage with one call answering something else. */
function answering(
  call: string,
  answer: () => Promise<unknown>,
): StorageModule {
  return {
    ...storage,
    async recoverHubStorage(...args) {
      const opened = await storage.recoverHubStorage(...args);
      if (!opened.ok) return opened;
      return { ...opened, value: { ...opened.value, [call]: answer } };
    },
  };
}

test.each([
  "recordSourceObservation",
  "applySourceInvalidation",
  "confirmSourceInvalidation",
  "recordDirectoryGrant",
  "applyDirectoryGrant",
  "recordWorkOffer",
])("a refused setup call %s stops the replay with its code", async (call) => {
  const module = answering(call, async () => ({ ok: false, code: "nope" }));
  await expect(
    replayCase(storageSubject(module), caseNamed("successful_launch")),
  ).rejects.toThrow(/storage successful_launch .*Setup: .* refused nope/);
});

/** The real storage with one field of a successful reply replaced. */
function replying(
  call: "claimWork" | "reserveEffect" | "consumeEffect",
  change: Record<string, unknown>,
): StorageModule {
  return {
    ...storage,
    async recoverHubStorage(...args) {
      const opened = await storage.recoverHubStorage(...args);
      if (!opened.ok) return opened;
      const real: (input: never) => Promise<{ ok: boolean }> = opened.value[
        call
      ].bind(opened.value);
      const changed = async (input: never) => {
        const reply = await real(input);
        return reply.ok && "value" in reply
          ? { ...reply, value: { ...Object(reply.value), ...change } }
          : reply;
      };
      return { ...opened, value: { ...opened.value, [call]: changed } };
    },
  };
}

test.each([
  { call: "claimWork", change: { attempt: 99 }, step: 0 },
  { call: "claimWork", change: { leaseId: "another" }, step: 0 },
  { call: "reserveEffect", change: { reservationId: "63" }, step: 1 },
  { call: "consumeEffect", change: { invocationId: "63" }, step: 2 },
] as const)(
  "a reply to $call naming $change differs on the decision",
  async ({ call, change, step }) => {
    const run = await replayCase(
      storageSubject(replying(call, change)),
      caseNamed("successful_launch"),
    );
    expect(firstDifference(run)).toMatchObject({ step, facet: "decision" });
  },
);

test("storage that frees the target on settlement admits a rival and differs", async () => {
  const name = "rival_after_settlement_live_lease";
  const real = await replayCase(storageSubject(storage), caseNamed(name));
  expect(real.status).toBe("full");
  expect(real.steps.flatMap((s) => s.differences)).toEqual([]);
  const run = await withMutation(
    [
      {
        file: `${STORAGE}/settlement.ts`,
        find: "UPDATE exclusive_target SET reservation=NULL WHERE",
        replace: "DELETE FROM exclusive_target WHERE",
      },
    ],
    (module) => replayCase(storageSubject(module), caseNamed(name)),
  );
  expect(firstDifference(run)).toMatchObject({
    step: 5,
    facet: "decision",
    expected: { kind: "refused", code: "exclusivity-held" },
    observed: { kind: "claimed" },
  });
});

test("an escalation after the revocation stops at the declared boundary", async () => {
  const run = await replayCase(
    storageSubject(storage),
    caseNamed("escalate_after_revocation"),
  );
  expect(run.boundary?.name).toBe("settlement refused after revocation");
  expect(run.steps.flatMap((s) => s.differences)).toEqual([]);
});

test(
  "cases without the faulty controls fail the gate",
  async () => {
    const report = await runGate({
      root,
      cases: cases.filter((c) => c.fault === "none"),
      writing: true,
      skip: ["evidence", "contract-cases"],
    });
    expect(report.ok).toBe(false);
    expect(formatReport(report)).toContain(
      "the cases hold no control that shows bareReadSettles",
    );
  },
  GATE_TIMEOUT_MS,
);

const throwing = () =>
  answering("consumeEffect", async () => {
    throw new Error("the disk is gone");
  });

test("a throw inside a step names the layer, case, step and operation", async () => {
  const error = await replayCase(
    storageSubject(throwing()),
    caseNamed("competing_attempts"),
  ).catch((caught: unknown) => caught);
  if (!(error instanceof Error)) throw new Error("nothing was thrown");
  expect(error.message).toBe(
    "storage competing_attempts step 3 (effect.consume): the disk is gone",
  );
  expect(error.cause).toMatchObject({ message: "the disk is gone" });
});

test(
  "a stage that throws fails with its message and the report still prints",
  async () => {
    const report = await runGate({
      root,
      storage: throwing(),
      skip: ["evidence", "contract-cases"],
    });
    expect(report.ok).toBe(false);
    expect(report.stages.map((s) => s.name)).toEqual([
      "cases",
      "contract-replay",
      "storage-replay",
      "host-revocation",
      "faults",
      "archive",
    ]);
    const text = formatReport(report);
    expect(text).toContain(
      "FAIL [storage-replay] storage successful_launch step 2 (effect.consume): the disk is gone",
    );
    expect(text).toEndWith("FAILED");
  },
  GATE_TIMEOUT_MS,
);

test("a field neither observed nor declared is a failure, and so is a stale declaration", async () => {
  const subject = storageSubject(storage);
  const replayWith = (fieldGaps: ReplaySubject["fieldGaps"]) =>
    replayCase({ ...subject, fieldGaps }, caseNamed("successful_launch"));
  const silent = await replayWith([]);
  expect(silent.problems.join("\n")).toContain(
    "did not observe the durable field reservations.evidence and does not declare it",
  );
  const stale = await replayWith([
    ...subject.fieldGaps,
    { facet: "durable", field: "reservations.host", reason: "stale" },
  ]);
  expect(stale.problems.join("\n")).toContain(
    "declares the durable field reservations.host unreadable, yet shows it",
  );
});

const RECOVER = `${STORAGE}/recover.ts`;

test.each([
  {
    what: "holds admissions for less than six minutes",
    edit: {
      find: 'safeInteger(now + 360_000, "minimum quarantine deadline")',
      replace: 'safeInteger(now + 359_999, "minimum quarantine deadline")',
    },
    at: { step: 6, observed: { kind: "open too early" } },
  },
  {
    what: "keeps the authority generation",
    edit: {
      find: "UPDATE instance_root SET generation=",
      replace: "UPDATE instance_root SET generation=-1+",
    },
    at: { step: 2, observed: { kind: "kept the authority generation" } },
  },
  {
    what: "holds them past its six minutes",
    edit: {
      find: "safeInteger(now + 360_000,",
      replace: "safeInteger(now + 360_001,",
    },
    at: {
      step: 6,
      observed: { kind: "refused", code: "recovery-paused" },
    },
  },
])("a restore that $what differs on the decision", async ({ edit, at }) => {
  const run = await withMutation([{ file: RECOVER, ...edit }], (module) =>
    replayCase(storageSubject(module), caseNamed("premature_restore_open")),
  );
  expect(firstDifference(run)).toMatchObject({ ...at, facet: "decision" });
});

test("a claim after a released lease is replayed, also under a reused attempt number", async () => {
  for (const name of [
    "late_result_older_attempt",
    "reclaimed_attempt_number",
  ]) {
    const run = await replayCase(storageSubject(storage), caseNamed(name));
    const released = run.steps.findIndex((s) => s.op === "lease.release");
    expect(run.steps[released + 1]).toMatchObject({
      op: "work.claim",
      observed: { decision: { kind: "claimed" } },
      differences: [],
    });
  }
});

test("a claim after a lease its host did not release is owed, whether or not anything was reserved", async () => {
  for (const name of [
    "claim_after_revocation",
    "claim_after_expiry",
    "stale_grant_race",
  ]) {
    const run = await replayCase(storageSubject(storage), caseNamed(name));
    expect(run.status).toBe("partial");
    expect(run.stopsAt).toMatchObject({
      operation: "work.claim",
      issue: 3559,
    });
    expect(run.steps.flatMap((s) => s.differences)).toEqual([]);
  }
});

test("storage must refuse a settlement after the revocation and take it after a new grant", async () => {
  const replay = (name: string) =>
    replayCase(storageSubject(storage), caseNamed(name));
  const refused = await replay("settle_after_revocation");
  expect(refused.boundary?.name).toBe("settlement refused after revocation");
  expect(refused.steps.at(-1)?.observed).toMatchObject({
    decision: { kind: "refused", code: "grant-stale" },
    effects: { logAppends: 0 },
  });
  expect(refused.steps.flatMap((s) => s.differences)).toEqual([]);
  const settled = await replay("settle_after_regrant");
  expect(settled.status).toBe("full");
  expect(settled.steps.flatMap((s) => s.differences)).toEqual([]);
});

test("a reconciliation that names another attempt is sent to storage as another attempt", async () => {
  const name = "reconcile_wrong_attempt";
  const run = await replayCase(storageSubject(storage), caseNamed(name));
  expect(run.status).toBe("full");
  expect(run.steps.flatMap((s) => s.differences)).toEqual([]);
  const unchecked = await withMutation(
    [
      {
        file: `${STORAGE}/settlement.ts`,
        find: "Number(effect.attempt_no) === input.attempt &&",
        replace: "",
      },
    ],
    (module) => replayCase(storageSubject(module), caseNamed(name)),
  );
  expect(firstDifference(unchecked)).toMatchObject({
    step: 4,
    facet: "decision",
    observed: { kind: "settled" },
  });
});
