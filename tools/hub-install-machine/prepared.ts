// Scope: the machine that both walks begin from. A clean Ubuntu gets what the
// installer's guide asks a person to have: Bun at a root-owned path, this
// checkout's commit as a clone with its dependencies, and bubblewrap's
// profile, loaded with the guide's own commands. Tailscale, GitHub CLI, the
// agent and GitHub itself are stand-ins. The installer has never run on it.
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runChecked } from "../plugin/artifact.ts";
import {
  checkedImage,
  Machine,
  MachineError,
  makeSeed,
  newDisk,
  requireKvm,
} from "./machine.ts";

const ROOT = resolve(import.meta.dir, "../..");

export interface Prepared {
  readonly commit: string;
  /** Start a machine of its own from the prepared disk. Any machine before it
   * is ended first, so that one at a time uses this host's memory. */
  fresh(name: string): Promise<Machine>;
  /** Run one part of the walk and note how long it took. */
  timed<T>(what: string, part: () => Promise<T>): Promise<T>;
  /** End every machine and delete the disks. The logs stay. */
  remove(): Promise<void>;
}

/** `dir` keeps the checked image, for the next run, and the logs. Without it
 * everything lives in a temporary folder that is removed at the end. */
export async function prepare(dir?: string): Promise<Prepared> {
  requireKvm();
  const keep = dir === undefined || dir === "" ? undefined : resolve(dir);
  const home = keep ?? mkdtempSync(join(tmpdir(), "jig-hub-machine-"));
  mkdirSync(home, { recursive: true });
  const work = mkdtempSync(join(home, "run-"));
  const logs = join(home, "logs");
  rmSync(logs, { recursive: true, force: true });
  mkdirSync(logs);
  const machines: Machine[] = [];

  const timed: Prepared["timed"] = async (what, part) => {
    const from = performance.now();
    try {
      return await part();
    } finally {
      const line = `${Math.round((performance.now() - from) / 1000)} s  ${what}`;
      console.log(line);
      appendFileSync(join(logs, "times.txt"), `${line}\n`);
    }
  };
  const endAll = async () => {
    for (const machine of machines) await machine.cutPower();
  };
  const remove = async () => {
    await endAll();
    rmSync(work, { recursive: true, force: true });
    if (keep === undefined) rmSync(home, { recursive: true, force: true });
  };

  try {
    const image = await timed("the image, fetched and checked", () =>
      checkedImage(home),
    );
    const { key, seed } = makeSeed(work);
    const commit = runChecked("git", ["-C", ROOT, "rev-parse", "HEAD"]).trim();
    const base = newDisk(image, join(work, "base.qcow2"));
    await timed("the clean machine, prepared", async () => {
      const machine = new Machine({
        name: "prepare",
        disk: base,
        key,
        logs,
        seed,
      });
      machines.push(machine);
      await machine.start();
      // The committed source only, as a person's clone has it. One commit deep,
      // so that it also works from a shallow checkout.
      const source = join(work, "jig.git");
      runChecked("git", [
        ...["clone", "--quiet", "--bare", "--depth", "1"],
        ...[`file://${ROOT}`, source],
      ]);
      cpSync(process.execPath, join(work, "bun"));
      machine.copyIn(
        source,
        join(work, "bun"),
        join(import.meta.dir, "inside"),
      );
      const ran = await machine.run("prepare.sh", 15, commit);
      if (ran.exitCode !== 0)
        throw new MachineError(
          `The machine could not be prepared:\n${ran.output}`,
        );
      await machine.shutDown();
    });
    return {
      commit,
      timed,
      remove,
      fresh: async (name) => {
        await endAll();
        const disk = newDisk(base, join(work, `${name}.qcow2`));
        const machine = new Machine({ name, disk, key, logs });
        machines.push(machine);
        await machine.start();
        return machine;
      },
    };
  } catch (error) {
    await remove();
    throw error;
  }
}
