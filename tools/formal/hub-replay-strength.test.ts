// Wrong records the joined replay must notice although the answer is right:
// the real storage answers each call, and a second connection then changes what
// it stored, as a defect in the write would leave it.

import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import * as storage from "../../packages/hub/src/storage/index.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import { loadReplayCases, type ReplayCase } from "./hub-replay/cases.ts";
import { compareStep } from "./hub-replay/compare.ts";
import { contractSubject, stateBefore } from "./hub-replay/contract-subject.ts";
import {
  CONTRACT_FAULTS,
  contractFaults,
  STORAGE_FAULTS,
  storageFaults,
} from "./hub-replay/faults.ts";
import { hostIdOf } from "./hub-replay/identifiers.ts";
import { storageSubject } from "./hub-replay/storage-subject.ts";
import type { StorageModule } from "./hub-replay/storage-world.ts";
import { firstDifference, replayCase } from "./hub-replay/subject.ts";

const root = resolve(import.meta.dir, "../..");
let cases: ReplayCase[];

beforeAll(async () => {
  cases = await loadReplayCases(root);
});

const caseNamed = (name: string) => {
  const found = cases.find((c) => c.name === name);
  if (!found) throw new Error(`No case ${name}`);
  return structuredClone(found);
};

type Call =
  | "claimWork"
  | "reserveEffect"
  | "consumeEffect"
  | "signAdmission"
  | "reconcileLocalBurn"
  | "escalateEffect";
type Hub = Extract<
  Awaited<ReturnType<typeof storage.recoverHubStorage>>,
  { ok: true }
>["value"];

/** The real storage, with `after` run once `call` has answered. */
function following(
  call: Call,
  after: (hub: Hub, databasePath: string) => Promise<void> | void,
): StorageModule {
  return {
    ...storage,
    async recoverHubStorage(...args) {
      const opened = await storage.recoverHubStorage(...args);
      if (!opened.ok) return opened;
      const hub = opened.value;
      const real: (...input: never[]) => Promise<unknown> = hub[call];
      const changed = async (...input: never[]) => {
        const reply = await real(...input);
        await after(hub, args[0].databasePath);
        return reply;
      };
      return { ...opened, value: { ...hub, [call]: changed } };
    },
  };
}

const writing = (call: Call, sql: string) =>
  following(call, (_hub, databasePath) => {
    using db = new Database(databasePath);
    db.run(sql);
  });

const firstAt = async (module: StorageModule, name: string) =>
  firstDifference(await replayCase(storageSubject(module), caseNamed(name)));

const FREE_TARGET = "UPDATE exclusive_target SET reservation=NULL";

test.each([
  {
    what: "a refused settlement that frees the target",
    call: "reconcileLocalBurn",
    sql: FREE_TARGET,
    name: "settle_after_revocation",
    at: { step: 5, facet: "durable" },
  },
  {
    what: "a refused escalation that escalates",
    call: "escalateEffect",
    sql: "UPDATE effect SET status='escalated'",
    name: "escalate_after_revocation",
    at: { step: 4, facet: "state" },
  },
  {
    what: "a withheld receipt that frees the target",
    call: "signAdmission",
    sql: FREE_TARGET,
    name: "interleave_revoke_after_consume",
    at: { step: 4, facet: "durable" },
  },
  {
    what: "a second attempt left live",
    call: "claimWork",
    sql: `INSERT INTO attempt SELECT p,'work-8',attempt_no,host_id,boot,generation,'lease-8',expires_ms,patch_digest,proposal,terminal,granted_ms+1 FROM attempt;
      INSERT INTO attempt_recovery SELECT p,'work-8',attempt_no,offer_id,grant_rev FROM attempt_recovery`,
    name: "successful_launch",
    at: { step: 0, facet: "state" },
  },
  {
    what: "a lock on another resource",
    call: "consumeEffect",
    sql: "UPDATE exclusive_target SET resource_id=resource_id||'x'",
    name: "successful_launch",
    at: { step: 2, facet: "durable" },
  },
  {
    what: "a second lock",
    call: "consumeEffect",
    sql: "INSERT INTO exclusive_target SELECT p,resource_kind,'z'||resource_id,work_id,attempt_no,reservation FROM exclusive_target",
    name: "successful_launch",
    at: { step: 2, facet: "durable" },
  },
  {
    what: "an effect under another attempt number",
    call: "consumeEffect",
    sql: "UPDATE attempt SET attempt_no=2; UPDATE attempt_recovery SET attempt_no=2; UPDATE effect SET attempt_no=2; UPDATE exclusive_target SET attempt_no=2",
    name: "successful_launch",
    at: { step: 2, facet: "state" },
  },
  {
    what: "another host whose name starts the same",
    call: "claimWork",
    sql: "UPDATE attempt SET host_id='1'||substr(host_id,2,30)||'f'",
    name: "successful_launch",
    at: { step: 0, facet: "state" },
  },
] as const)("$what differs", async ({ call, sql, name, at }) => {
  expect(await firstAt(writing(call, sql), name)).toMatchObject(at);
});

test("a decision that appends more than its own entries differs on effects", async () => {
  const module = following("claimWork", async (hub) => {
    await hub.recordDirectoryGrant({
      ...grant,
      subject: hostIdOf(9),
      revision: 1,
      enabled: true,
    });
  });
  expect(await firstAt(module, "successful_launch")).toMatchObject({
    step: 0,
    facet: "effects",
    expected: { logAppends: 1 },
    observed: { logAppends: 2 },
  });
});

test("an identifier that reads as no number never equals a missing one", () => {
  const step = caseNamed("successful_launch").steps[1];
  if (!step) throw new Error("no step");
  const reservation = (invocation: number | null) => ({
    durable: {
      lease: null,
      reservations: [
        {
          id: 0,
          state: "reserved",
          invocation,
          attempt: 1,
          host: 1,
          effectKind: "launch",
        },
      ],
    },
  });
  expect(
    compareStep("x", 1, step.event, reservation(null), reservation(Number.NaN)),
  ).toHaveLength(1);
});

test("the stand-in's own writes carry over to its next answered call", () => {
  const replayed = caseNamed("competing_attempts");
  const [first, second] = replayed.steps;
  if (!first || !second) throw new Error("no steps");
  const seeded = stateBefore(undefined, replayed.initial, first.event);
  const written = { ...seeded, claims: { "claim-0": { workId: "w1" } } };
  const next = stateBefore(written, first.state, second.event);
  expect(next.claims).toEqual(written.claims);
  expect(next.leases).toEqual(seeded.leases);
  expect(next.offers).not.toEqual(seeded.offers);
});

test("a fault that gives the right kind of answer with other contents is no catch", async () => {
  const [found] = await contractFaults(cases, contractSubject(root), {
    grant: {
      ...CONTRACT_FAULTS.grant,
      decision: { kind: "admitted", invocation: 99 },
    },
  });
  expect(found?.caught).toBe(false);
  expect(found?.reason).toContain("the fault produces");
  const { bareReadSettles } = STORAGE_FAULTS;
  const [other] = await storageFaults(root, cases, storageSubject(storage), {
    bareReadSettles: {
      ...bareReadSettles,
      replacements: [
        ...bareReadSettles.replacements,
        {
          file: "packages/hub/src/storage/settlement.ts",
          find: "value: { state: value.state, tip },",
          replace: 'value: { state: "settled", tip },',
        },
      ],
    },
  });
  expect(other?.caught).toBe(false);
});
