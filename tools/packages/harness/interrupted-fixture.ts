// Scope: machines for the tests that cut a change of sets off at every step:
// what the steps are, several machines that are cut at the same time, the two
// that repair what is left, and what must hold afterwards.
import { expect } from "bun:test";
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type Ran,
  type SwitchMachine,
  switchMachine,
} from "./switch-fixture.ts";
import { type Cut, TORN } from "./switch-program.ts";

/** How many machines are cut at the same time. */
const MACHINES = 6;

export interface Point extends Omit<Cut, "command"> {
  readonly step: string;
}

/** Every step, and once more for each write, cut off halfway. A flush changes nothing that a killed process leaves. */
export const cuts = (steps: readonly string[]): Point[] =>
  steps.flatMap((step, at): Point[] => {
    const call = step.split(" ", 1)[0] ?? "";
    return call === "fsyncSync"
      ? []
      : [
          { step, at, how: "before" },
          ...(TORN.includes(call) ? [{ step, at, how: "torn" } as const] : []),
        ];
  });

/** Which change puts the other record in force: the one rename onto it. */
export function activation(steps: readonly string[]): number {
  const onto = steps.flatMap((step, at) =>
    step.startsWith("renameSync") && step.endsWith("/installation.json")
      ? [at]
      : [],
  );
  expect(onto).toHaveLength(1);
  return onto[0] as number;
}

/** Starts the dispatcher as its service does, and gives the name it says. */
export async function startDispatcher(m: SwitchMachine): Promise<string> {
  const ran = await m.run(process.execPath, [
    "--no-install",
    "--no-env-file",
    join(m.harness, "dispatcher.js"),
  ]);
  expectSpawnExit(ran, 0, "starting the dispatcher");
  expectRefreshed(ran, "starting the dispatcher");
  return /the dispatcher of (\w+)/.exec(ran.stdout)?.[1] ?? ran.stdout;
}

/** The repair brought the machine files to the set in force as well. */
const expectRefreshed = ({ stderr }: Ran, where: string): void =>
  expect(stderr, where).not.toMatch(/: failed|could not refresh/);

/** Writes the `jig` command as well, which starts through the launcher. */
const COMMAND = ["--bun", process.execPath];

const NAMES: Readonly<Record<number, string>> = { 2: "two", 3: "three" };

/** The set in force is `sequence`, whole, and no change is under way. */
export async function expectWhole(
  m: SwitchMachine,
  sequence: number,
  where: string,
) {
  expect(m.record().sequence, where).toBe(sequence);
  expectSpawnExit(await m.jig(["check-release"]), 0, where);
  expectSpawnExit(await m.jig(["verify", "--managed"]), 0, where);
  expect(m.pending(), where).toBeUndefined();
}

export const REPAIRS: readonly (readonly [
  string,
  (m: SwitchMachine, where: string) => Promise<void>,
])[] = [
  [
    "the next jig command",
    async (m, where) => {
      const ran = await m.command(["verify"]);
      expectSpawnExit(ran, 0, `${where}: jig verify`);
      expectRefreshed(ran, where);
    },
  ],
  [
    "the starting dispatcher",
    async (m, where) => {
      // It is the one of the set that is in force once it runs.
      const name = await startDispatcher(m);
      expect(name, where).toBe(NAMES[m.record().sequence] ?? "");
    },
  ],
];

/** Nothing unfinished is left either, once a change has ended. */
export const expectNothingLeft = (m: SwitchMachine, where: string): void =>
  expect(
    readdirSync(m.harness).filter((name) => name.startsWith(".staging-")),
    where,
  ).toEqual([]);

/** What a repair leaves: no release but the two of the record, and nothing unfinished once a change was written down. */
export function expectNothingUnused(m: SwitchMachine, where: string): void {
  const { manifest, kept } = m.record();
  const named = [manifest, kept?.manifest].flatMap((each) =>
    each === undefined ? [] : [basename(dirname(each.path))],
  );
  const there = readdirSync(m.harness).filter((name) =>
    /^[0-9a-f]{64}/.test(name),
  );
  expect(there.toSorted(), where).toEqual(named.toSorted());
}

export const upgrade = (m: SwitchMachine): Promise<Ran> =>
  m.jig(["upgrade", "--release", m.at("releases", "three"), "--json"]);
export const back = (m: SwitchMachine): Promise<Ran> =>
  m.jig(["rollback", "--json"]);
export const install = (m: SwitchMachine): Promise<Ran> =>
  m.install(m.at("releases", "two"), COMMAND);

/** A change, the command that makes it and the state it begins from. */
export interface Changing {
  readonly command: string;
  readonly from: "empty" | "on-two" | "on-three";
  readonly change: (m: SwitchMachine) => Promise<Ran>;
}
export const UPGRADE: Changing = {
  command: "upgrade",
  from: "on-two",
  change: upgrade,
};

/** Machines that can each begin from nothing, from release 2, or from release 3 with 2 kept. */
export async function interruptedMachines(count = MACHINES) {
  const machines = Array.from({ length: count }, switchMachine);
  await Promise.all(
    machines.map(async (m) => {
      m.makeRelease("three", 3);
      m.makeRelease("two", 2);
      m.save("empty");
      expectSpawnExit(await install(m), 0);
      m.save("on-two");
      expectSpawnExit(await upgrade(m), 0);
      m.save("on-three");
    }),
  );
  const one = machines[0] as SwitchMachine;

  /** What `change` does to the disk when nobody interrupts it. */
  async function stepsOf({
    command,
    from,
    change,
  }: Changing): Promise<string[]> {
    const m = one;
    m.restore(from);
    m.forgetSteps();
    m.setRig({ count: command });
    expectSpawnExit(await change(m), 0, "the change nobody interrupts");
    m.setRig();
    return m.steps();
  }

  /** Runs `check` for every cut, on several machines at the same time. */
  async function atEach(
    points: readonly Point[],
    { command, from, change }: Changing,
    check: (m: SwitchMachine, point: Point, where: string) => Promise<void>,
  ) {
    const rest = [...points];
    const ended = await Promise.allSettled(
      machines.map(async (m) => {
        for (let point = rest.shift(); point; point = rest.shift()) {
          const { step, at, how } = point;
          const where = `killed ${how === "torn" ? "halfway through" : "before"} step ${at}, ${step}`;
          m.restore(from);
          m.setRig({ cut: { command, at, how } });
          const ran = await change(m);
          expect(ran.signalCode, `${where}\n${ran.stderr}`).toBe("SIGKILL");
          m.setRig();
          await check(m, point, where);
        }
      }),
    );
    for (const end of ended) if (end.status === "rejected") throw end.reason;
  }

  return {
    one,
    stepsOf,
    atEach,
    [Symbol.dispose]() {
      for (const m of machines) m[Symbol.dispose]();
    },
  };
}
