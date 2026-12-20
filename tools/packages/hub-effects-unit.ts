// Scope: the dispatcher's main process as a systemd user service starts it, for
// the tests of what a later run of the service proves. Its arguments are the
// host's directory, the attempt's lease, a launch and, for a worker that moves
// itself out of the service, the name of the control group it moves to. It
// looks for the end of the launch at every line the test adds to `ask`, and
// writes what it did to `told`.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { linuxRuntime } from "../../packages/dispatcher/src/effects/runtime.ts";
import { destination, launched, openLedger } from "./hub-effects-fixture.ts";

const [directory = "", lease = "", effect = "", outside] =
  process.argv.slice(2);
const runtime = linuxRuntime();
const open = () =>
  openLedger(directory, "hub", () => Temporal.Now.instant().epochMilliseconds, {
    runtime,
  });
const tell = (line: object) =>
  appendFileSync(join(directory, "told"), `${JSON.stringify(line)}\n`);

/** A process in a session of its own, which no signal to a group reaches. */
function startBeside(): number {
  const child = Bun.spawn(["sleep", "300"], {
    detached: true,
    stdio: ["ignore", "ignore", "inherit"],
  });
  child.unref();
  return child.pid;
}

function leave(pid: number, name: string) {
  const [, group = ""] = readFileSync("/proc/self/cgroup", "utf8")
    .trim()
    .split("::");
  const other = join("/sys/fs/cgroup", dirname(group), name);
  mkdirSync(other);
  appendFileSync(join(other, "cgroup.procs"), `${pid}`);
  tell({ group: other });
}

{
  using ledger = open();
  if (ledger.history("work-1", 1).length === 0)
    await ledger.perform(JSON.parse(lease), JSON.parse(effect), async () => {
      destination(directory).send("launch");
      const worker = startBeside();
      if (outside) leave(worker, outside);
      tell({ worker });
      return { applied: launched };
    });
  else if (existsSync(join(directory, "crowded")))
    tell({ beside: startBeside() });
}
{
  using ledger = open();
  const launched = ledger.history("work-1", 1).at(-1);
  tell({ reservation: launched?.reservationId });
}
tell({ run: process.env.INVOCATION_ID });

const ask = join(directory, "ask");
const asked = () => (existsSync(ask) ? readFileSync(ask, "utf8").length : 0);
for (let answered = asked(); ; await Bun.sleep(20)) {
  if (asked() === answered) continue;
  answered += 1;
  // Each time a ledger of its own, as the host's newest incarnation opens it.
  using ledger = open();
  const [found] = await ledger.recover();
  tell({ found: `${found?.error ?? found?.outcome.state}` });
}
