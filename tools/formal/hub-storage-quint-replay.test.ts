import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { join, resolve } from "node:path";
import type { LocalBurnAttestation } from "../../packages/protocol/src/contract/entry.ts";
import { failure } from "../../packages/hub/src/recovery-log/integrity.ts";
import type {
  AppendRecoveryEntry,
  HostedRecoveryLog,
  RecoveryFence,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  burnAttestationBytes,
  type HubRecoveryOptions,
  recoverHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import { grant } from "../design/hub-storage-fixture.ts";
import {
  chainLink,
  initial,
  journal,
  recoveryFixture,
  reserveLaunch,
  runner,
} from "../design/hub-storage-recovery-fixture.ts";
import { sha256 } from "./hub-models/catalog-ops.ts";
import { planIndex } from "./hub-models/checks.ts";
import { loadIndex } from "./hub-models/index-file.ts";
import traces from "./fixtures/hub-storage-quint-traces.json";

const accepted = { ok: true, changed: true } as const;
const root = resolve(import.meta.dir, "../..");
const model = loadIndex(root).index;
if (!model) throw new Error("Missing Hub model index");

function unknownAction(action: string): never {
  throw new Error(`Unmapped Quint action ${action}`);
}

async function open(
  f: ReturnType<typeof recoveryFixture>,
  expectedFence: RecoveryFence,
  databasePath = f.config.databasePath,
  log: HostedRecoveryLog = f.anchor,
  reason: HubRecoveryOptions["reason"] = "reconcile",
) {
  const result = await recoverHubStorage(
    { ...f.config, databasePath },
    {
      log,
      coordinator: f.anchor,
      expectedFence,
      reason,
      now: () => 230,
    },
  );
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

function obligation(index: number) {
  return {
    action: "hold",
    requestId: `hold-${index}`,
    actor: "operator",
    revision: 1,
    target: "work",
  } as const;
}

async function replayIncompleteRecovery(actions: string[]) {
  using f = recoveryFixture();
  using live = await open(f, initial);
  const backup = join(f.dir, "backup.sqlite");
  let restoring = false;
  for (const [index, action] of actions.entries()) {
    switch (action) {
      case "init":
        break;
      case "backup":
        f.db.query("VACUUM INTO ?").run(backup);
        break;
      case "record":
        expect(await live.recordWorkControl(obligation(index))).toEqual(
          accepted,
        );
        break;
      case "restore":
        restoring = true;
        break;
      case "resume": {
        expect(restoring).toBe(true);
        const incomplete: HostedRecoveryLog = {
          ...f.anchor,
          async readTail(input) {
            const tail = await f.anchor.readTail(input);
            return tail.ok
              ? { ok: true, value: { ...tail.value, entries: [] } }
              : tail;
          },
        };
        expect(
          await recoverHubStorage(
            { ...f.config, databasePath: backup },
            {
              log: incomplete,
              coordinator: f.anchor,
              expectedFence: live.fence,
              reason: "restore",
              now: () => 230,
            },
          ),
        ).toEqual({ ok: false, code: "history-gap" });
        using local = new Database(backup, { readonly: true });
        expect(
          local
            .query("SELECT applied_seq FROM partition_head WHERE p='work'")
            .get(),
        ).toEqual({ applied_seq: 0 });
        const advanced = await f.anchor.readCoordinator(initial.instanceId);
        if (!advanced.ok) throw new Error(advanced.code);
        await expect(open(f, advanced.value, backup)).rejects.toThrow(
          "restore-required",
        );
        const current = await f.anchor.readCoordinator(initial.instanceId);
        if (!current.ok) throw new Error(current.code);
        using recovered = await open(
          f,
          current.value,
          backup,
          f.anchor,
          "restore",
        );
        expect(recovered.partitionHead("work")?.sequence).toBe(1);
        break;
      }
      default:
        unknownAction(action);
    }
  }
}

async function replayDelayedAppend(actions: string[]) {
  using f = recoveryFixture();
  let delayed: AppendRecoveryEntry | undefined;
  let defer = false;
  const log: HostedRecoveryLog = {
    ...f.anchor,
    async append(input) {
      if (!defer) return f.anchor.append(input);
      delayed = input;
      return failure("unavailable");
    },
  };
  let live = await open(f, initial, f.config.databasePath, log);
  const backup = join(f.dir, "backup.sqlite");
  let locator = f.config.databasePath;
  let restored = false;
  try {
    for (const [index, action] of actions.entries()) {
      switch (action) {
        case "init":
          f.db.query("VACUUM INTO ?").run(backup);
          break;
        case "startDelayedAppend":
          defer = true;
          expect(await live.recordWorkControl(obligation(index))).toMatchObject(
            { ok: false, code: "recovery-paused" },
          );
          expect(await live.sign(() => "must not issue")).toEqual({
            ok: false,
            code: "unavailable",
          });
          defer = false;
          break;
        case "restore": {
          live[Symbol.dispose]();
          restored = true;
          locator = backup;
          live = await open(f, live.fence, locator, log);
          expect(live.partitionHead("work")?.sequence).toBe(1);
          break;
        }
        case "landDelayedAppend": {
          if (!delayed) throw new Error("Missing delayed append");
          const landed = await f.anchor.append(delayed);
          if (restored) {
            expect(landed).toEqual({ ok: false, code: "stale-fence" });
            expect(live.partitionHead("work")?.sequence).toBe(
              delayed.expectedPrevSeq,
            );
          } else {
            expect(landed).toMatchObject({ ok: true });
            live[Symbol.dispose]();
            live = await open(f, live.fence, locator, log);
            expect(live.partitionHead("work")?.sequence).toBe(
              delayed.expectedPrevSeq + 1,
            );
          }
          break;
        }
        default:
          unknownAction(action);
      }
    }
  } finally {
    live[Symbol.dispose]();
  }
}

async function replayDirectoryRace(actions: string[]) {
  using f = recoveryFixture();
  using hub = await open(f, initial);
  const consume = await reserveLaunch(hub);
  const subject = runner.hostId;
  const closing = { subject, revision: 2 };
  let workClosed = false;
  let hostClosed = false;
  let checked = false;
  for (const action of actions) {
    switch (action) {
      case "init":
        break;
      case "check":
        checked = true;
        break;
      case "beginRevoke":
        expect(
          await hub.recordDirectoryGrant({
            ...grant,
            ...closing,
            enabled: false,
          }),
        ).toEqual(accepted);
        break;
      case "closeDeciding":
        expect(
          await hub.applyDirectoryGrant({ ...closing, destination: "work" }),
        ).toEqual(accepted);
        workClosed = true;
        break;
      case "closeOther":
        expect(
          await hub.applyDirectoryGrant({
            ...closing,
            destination: "host:runner",
          }),
        ).toEqual(accepted);
        hostClosed = true;
        break;
      case "confirm": {
        const confirmed = await hub.confirmDirectoryChange(
          subject,
          closing.revision,
          230,
        );
        if (workClosed && hostClosed) expect(confirmed).toEqual(accepted);
        else {
          expect(confirmed).toEqual({ ok: false, code: "grant-unavailable" });
          expect(
            hub.outstandingDirectoryGrants(subject, closing.revision),
          ).toEqual(["host:runner", "work"]);
        }
        break;
      }
      case "regrant":
        expect(
          await hub.recordDirectoryGrant({ ...grant, subject, revision: 3 }),
        ).toEqual(accepted);
        for (const destination of ["work", "host:runner"])
          expect(
            await hub.applyDirectoryGrant({
              subject,
              revision: 3,
              destination,
            }),
          ).toEqual(accepted);
        break;
      case "admit":
        expect(checked).toBe(true);
        expect(await hub.consumeEffect(consume)).toMatchObject({
          ok: false,
          code: "grant-stale",
        });
        expect(hub.effectStatus(consume.reservationId)?.state).toBe("reserved");
        break;
      default:
        unknownAction(action);
    }
  }
}

async function replayLateSettlement(actions: string[]) {
  using f = recoveryFixture();
  using hub = await open(f, initial);
  let current: Awaited<ReturnType<typeof reserveLaunch>> | undefined;
  let changedAttempt = false;
  for (const action of actions) {
    switch (action) {
      case "init":
        break;
      case "newAttempt":
        changedAttempt = true;
        break;
      case "record":
        current = await reserveLaunch(hub);
        expect(await hub.consumeEffect(current)).toMatchObject({ ok: true });
        break;
      case "lateResult": {
        if (!current || !changedAttempt)
          throw new Error("Missing current attempt in the recovery trace");
        const pending = current.anchorExtension[0];
        if (!pending) throw new Error("Missing journal entry");
        const tail = chainLink(
          pending.seq + 1,
          pending.entryDigest,
          "burned-unused",
        );
        const fields: Omit<LocalBurnAttestation, "signature"> = {
          ...journal,
          kind: "local-burn-attestation",
          reservationId: current.reservationId,
          invocationId: current.invocationId,
          baseAnchorSeq: pending.seq,
          baseAnchorDigest: pending.entryDigest,
          anchoredTipSeq: pending.seq,
          anchoredTipDigest: pending.entryDigest,
          journalSeq: tail.seq,
          journalPrevDigest: tail.prevDigest,
          checkpointKind: "os-monotonic-counter",
          checkpointSeq: tail.seq,
          checkpointTipDigest: tail.entryDigest,
          chainProof: [tail],
          burnedAtMs: tail.recordedAtMs,
        };
        const key = generateKeyPairSync("ed25519");
        const proof = {
          ...fields,
          signature: sign(
            null,
            burnAttestationBytes(fields),
            key.privateKey,
          ).toString("base64url"),
        };
        const settlement = {
          ...current,
          id: "settlement",
          idempotencyKey: "settlement",
          proof,
          publicKey: key.publicKey,
        };
        // The reused model slot maps to a different attempt identity in the
        // same real reservation. Only the exact stored identity may settle.
        expect(
          await hub.reconcileLocalBurn({
            ...settlement,
            attempt: current.attempt + 1,
          }),
        ).toMatchObject({ ok: false });
        expect(hub.effectStatus(current.reservationId)?.state).toBe(
          "possibly-started",
        );
        expect(await hub.reconcileLocalBurn(settlement)).toMatchObject({
          ok: true,
          value: { state: "confirmed-absent" },
        });
        break;
      }
      default:
        unknownAction(action);
    }
  }
}

const replays: Record<string, (actions: string[]) => Promise<void>> = {
  "fault-enabled-only": replayDirectoryRace,
  "fault-early-confirmation": replayDirectoryRace,
  "fault-resume-with-gap": replayIncompleteRecovery,
  "fault-delayed-append": replayDelayedAppend,
  "fault-late-settlement": replayLateSettlement,
};

test("replays every seeded Quint recovery and access fault", () => {
  const faults = planIndex(model, new Set(["access", "recovery"])).filter(
    ({ kind }) => kind === "fault",
  );
  expect(traces.traces.map(({ fault }) => fault)).toEqual(
    faults.map(({ id }) => id),
  );
});

for (const trace of traces.traces) {
  test(`Quint ${trace.fault} exercises the corresponding storage refusal`, async () => {
    expect(sha256(await Bun.file(join(root, trace.model)).text())).toBe(
      trace.modelSha256,
    );
    const replay = replays[trace.fault];
    if (!replay) throw new Error(`Missing storage replay for ${trace.fault}`);
    await replay(trace.actions);
  });
}
