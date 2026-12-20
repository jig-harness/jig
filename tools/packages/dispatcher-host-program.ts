// Scope: the dispatcher's loop as the host tests run it: the real program with
// the real ledger of effects, and a publisher that only writes down what it was
// asked. `calls.jsonl` beside the configuration holds that.
import { appendFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubEffects } from "../../packages/dispatcher/src/effects/hub.ts";
import { openEffectJournal } from "../../packages/dispatcher/src/effects/journal.ts";
import {
  effectLedger,
  type LedgerOptions,
} from "../../packages/dispatcher/src/effects/ledger.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import type { LaunchLedger } from "../../packages/dispatcher/src/host/attempt.ts";
import { follow } from "../../packages/dispatcher/src/host/cli.ts";
import { readHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { isInUnit } from "../../packages/dispatcher/src/host/process.ts";

const file = process.argv[2] as string;
const calls = join(dirname(file), "calls.jsonl");
const note = (call: string, details: object) =>
  appendFileSync(calls, `${JSON.stringify({ call, ...details })}\n`);

const config = readHostConfig(file);
const { state, instance: instanceId } = config;
const { hostId } = openEnrollmentState(state, instanceId).current();

await follow(config, (hub, { now }) => {
  /** When the loop recovers, nothing of an earlier process runs any more. The
   * ledger asks of this process's own launch too, and that one may run. In the
   * unit the ledger proves the end itself, so it is told nothing here. */
  const observe: LedgerOptions["observe"] = async (effect) => {
    const { started, incarnation, invocationId } = effect;
    const { incarnation: current } = hub.self();
    if (isInUnit() || incarnation === current) return undefined;
    const atMs = now();
    if (started?.kind === "launch-started")
      return {
        applied: {
          kind: "launch-exited",
          workerRunId: started.workerRunId,
          exitCode: 255,
          zeroLiveProcesses: true,
          exitedAtMs: atMs,
        },
      };
    return {
      fenced: {
        kind: "runtime-fence",
        previousIncarnation: incarnation,
        currentIncarnation: current,
        workerRunId: `${invocationId}`,
        runtimeHandleId: `cgroup:${invocationId}`,
        fenceKind: "cgroup-exited",
        observedProcesses: 0,
        terminalExitObservedAtMs: atMs,
        checkedAtMs: atMs,
      },
    };
  };
  const effects = effectLedger({
    journal: openEffectJournal(
      join(state, "effects.sqlite"),
      join(state, "guard", "handed-over"),
      { instanceId, hostId },
    ),
    hub: hubEffects(hub.client, hub.self),
    identity: () => ({ instanceId, hostId, ...hub.self() }),
    now,
    observe,
  });
  const ledger: LaunchLedger = {
    async perform(lease, effect, handOver) {
      note("perform", { lease, effect });
      const { attempt } = lease;
      const outcome = await effects.perform(lease, effect, async () => {
        note("handed-over", { attempt });
        // A fixture process outside the harness's namespace exercises the unit's cleanup.
        if (existsSync(join(dirname(file), "unit-leftover"))) {
          const left = Bun.spawn(["/bin/sleep", "120"], {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "inherit",
          });
          left.unref();
          note("unit-leftover", { pid: left.pid });
        }
        return await handOver();
      });
      note("performed", { attempt, ...outcome });
      return outcome;
    },
    async exited(workId, attempt, proof) {
      const outcome = await effects.exited(workId, attempt, proof);
      note("exited", { attempt, ...outcome });
    },
    async recover() {
      note("recover", { effects: await effects.recover() });
    },
  };
  return {
    ledger,
    async finish({ answer, offer, grant }) {
      note("finish", { answer, repo: offer.repo, attempt: grant.attempt });
    },
  };
});
