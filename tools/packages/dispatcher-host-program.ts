// Scope: the dispatcher's loop as the host tests run it: the real program with
// the real ledger of effects, and a publisher that only writes down what it was
// asked. `calls.jsonl` beside the configuration holds that.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubEffects } from "../../packages/dispatcher/src/effects/hub.ts";
import { openEffectJournal } from "../../packages/dispatcher/src/effects/journal.ts";
import {
  effectLedger,
  type LedgerOptions,
} from "../../packages/dispatcher/src/effects/ledger.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import type { LaunchLedger } from "../../packages/dispatcher/src/host/attempt.ts";
import { follow } from "../../packages/dispatcher/src/host/cli.ts";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import type { Measured } from "../../packages/dispatcher/src/host/usage.ts";
import { readHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { isInUnit } from "../../packages/dispatcher/src/host/process.ts";

const file = process.argv[2] as string;
const calls = join(dirname(file), "calls.jsonl");
const note = (call: string, details: object) =>
  appendFileSync(calls, `${JSON.stringify({ call, ...details })}\n`);

const config = readHostConfig(file);
const { state, instance: instanceId } = config;
const { hostId } = openEnrollmentState(state, instanceId).current();

const written: Parameters<typeof follow>[1] = (hub, { now }) => {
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
    launchEnded: effects.launchEnded,
    async perform(lease, effect, handOver, beforeHandOver, beforeReserve) {
      note("perform", { lease, effect });
      const { workId, attempt, leaseId } = lease;
      // While this file exists, the ledger is busy with another attempt.
      while (existsSync(join(dirname(file), "ledger-busy")))
        await Bun.sleep(20);
      const outcome = await effects.perform(
        lease,
        effect,
        async () => {
          note("handed-over", { workId, attempt });
          const handed = await handOver();
          const target = effect.target as unknown as {
            route?: { runner?: string };
          };
          const runner = target.route?.runner;
          const hold = runner && join(dirname(file), `hold-${runner}`);
          if (hold && existsSync(hold)) {
            note("held", { workId, attempt, runner });
            while (existsSync(hold)) await Bun.sleep(20);
            note("hold-released", { workId, attempt, runner });
          }
          // A process beside the harness, in the attempt's control group.
          if (existsSync(join(dirname(file), "unit-leftover"))) {
            const [, unit] = readFileSync("/proc/self/cgroup", "utf8")
              .trim()
              .split("::");
            const group = `/sys/fs/cgroup${unit}/attempt-${leaseId}`;
            const left = Bun.spawn(
              [
                "/bin/sh",
                "-c",
                'echo $$ > "$0" && exec /bin/sleep 120',
                `${group}/cgroup.procs`,
              ],
              { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
            );
            left.unref();
            note("unit-leftover", { pid: left.pid });
          }
          return handed;
        },
        async () => {
          // While this file exists, an admitted launch waits for its start.
          const busy = join(dirname(file), "hand-over-busy");
          if (existsSync(busy)) note("admitted", { workId, attempt });
          while (existsSync(busy)) await Bun.sleep(20);
          await beforeHandOver?.();
        },
        beforeReserve,
      );
      note("performed", { attempt, ...outcome });
      return outcome;
    },
    async exited(workId, attempt, proof) {
      // While this file exists, stop before recording the worker's exit.
      const busy = join(dirname(file), "exit-busy");
      if (existsSync(busy)) note("exit-waiting", { workId, attempt });
      while (existsSync(busy)) await Bun.sleep(20);
      const outcome = await effects.exited(workId, attempt, proof);
      note("exited", { attempt, ...outcome });
    },
    async recover() {
      note("recover", { effects: await effects.recover() });
    },
  };
  return {
    ledger,
    ownIssues: async () => new Set(),
    async measure({ workId, attempt }: Grant, measured: Measured) {
      note("measure", { workId, attempt, measured });
      // While this file exists, the Hub fails on every such report.
      if (existsSync(join(dirname(file), "measure-fails")))
        throw new HubRefusal("internal-defect", "the report failed");
    },
    async finish({ answer, offer, grant, executionMeta, measured }) {
      const { workId, attempt } = grant;
      note("finish", {
        answer,
        repo: offer.repo,
        workId,
        attempt,
        executionMeta,
        measured,
      });
      // The Hub refuses the result of the work that this file names.
      const refused = join(dirname(file), "finish-refused");
      if (existsSync(refused) && readFileSync(refused, "utf8") === workId)
        throw new HubRefusal("stale-evidence", "the result was refused");
    },
  };
};

await follow(config, written, file);
