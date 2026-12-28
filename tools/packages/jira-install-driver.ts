// Scope: `tools/hub-install/jira.ts` in a machine of its own for a test: every
// directory lies below the test's, systemd and the running Hub are files there,
// and the sign-in's commands are the installed Hub's own.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Runner, runCommand } from "../hub-install/commands.ts";
import { installedDoctor } from "../hub-install/doctor.ts";
import { changeAccount, turnOff, turnOn } from "../hub-install/jira.ts";
import { layoutIn } from "./jira-install-layout.ts";

const [root = "", command, ...rest] = process.argv.slice(2);
const preloads = (process.env.JIG_TEST_PRELOADS ?? "").split(",");
// A kill is meant for this program, and not for the ones that it starts.
const childEnv: Record<string, string> = Object.fromEntries(
  Object.entries(process.env).flatMap(([name, value]) =>
    value === undefined || /_(?:KILL_AT|STEPS_FILE)$/.test(name)
      ? []
      : [[name, value]],
  ),
);
const layout = layoutIn(root);
const hubConfig = join(layout.etcDir, "hub.json");

/** What systemd and the Hub keep. */
interface Machine {
  readonly active: readonly string[];
  /** The configuration that the Hub was started with last. */
  readonly running: string;
  readonly bound: readonly string[];
  /** What the Hub says of a source that is bound, `served` unless named. */
  readonly state?: string;
  /** Why the Hub does not end a binding now. */
  readonly keeps?: string;
  readonly isDown?: boolean;
  /** Another run holds the sign-in for as long as a renewal waits. */
  readonly isHeld?: boolean;
}
const file = join(root, "machine.json");
const machine = (): Machine => JSON.parse(readFileSync(file, "utf8"));

/** One place where the machine can stop, before and after each change. */
const moment = () => rmSync(join(root, "none"), { force: true });
function change(changed: Partial<Machine>) {
  moment();
  Bun.spawnSync(["sh", "-c", 'cat > "$0.new" && mv "$0.new" "$0"', file], {
    stdin: new TextEncoder().encode(
      JSON.stringify({ ...machine(), ...changed }),
    ),
  });
  moment();
}

const done = { exitCode: 0, stdout: "", stderr: "" };
const failed = (stderr: string) => ({ exitCode: 1, stdout: "", stderr });

function systemctl(args: readonly string[]) {
  const [verb] = args;
  const unit = args.at(-1) ?? "";
  const { active } = machine();
  const others = active.filter((one) => one !== unit);
  if (verb === "is-active") return active.includes(unit) ? done : failed("");
  if (
    unit.startsWith("jig-renew") &&
    !existsSync(join(layout.systemdDir, unit))
  )
    return failed(`${unit} does not exist`);
  if (verb === "enable") change({ active: [...others, unit] });
  if (verb === "disable") change({ active: others });
  if (verb === "restart") change({ running: readFileSync(hubConfig, "utf8") });
  return done;
}

/** As the running Hub answers: it knows the sources that it started with. */
function bindSource([verb, source = ""]: readonly string[]) {
  const { running, bound, state = "served", keeps, isDown } = machine();
  if (isDown) return failed("hub-unreachable");
  const known = Object.keys(JSON.parse(running).sources.jira?.projects ?? {});
  if (verb === "list")
    return {
      ...done,
      stdout: JSON.stringify(
        known.map((one) => ({
          source: one,
          state: bound.includes(one) ? state : "not-bound",
        })),
      ),
    };
  if (!known.includes(source)) return failed("not-found: no such project");
  if (verb === "remove" && !bound.includes(source))
    return failed(`not-bound: ${source} is not bound here`);
  if (verb === "remove" && keeps) return failed(keeps);
  const others = bound.filter((one) => one !== source);
  change({ bound: verb === "bind" ? [...others, source] : others });
  return done;
}

const withPreloads = ([bun = "", ...args]: readonly string[]) => [
  bun,
  ...preloads.flatMap((one) => ["--preload", one]),
  ...args,
];

const runner: Runner = (given, options) => {
  const at = given.findIndex((one) => one.endsWith("main.js"));
  if (given[0] === "systemctl") return systemctl(given.slice(1));
  if (given[at + 1] === "bind-source") return bindSource(given.slice(at + 3));
  if (given[at + 1] === "renew-tokens" && machine().isHeld)
    return failed("Another renewal of this file does not end");
  // The Hub's own part of doctor has its own tests.
  if (given[at + 1] === "doctor") return { ...done, stdout: "ok   settings\n" };
  return runCommand(withPreloads(given), { ...options, env: childEnv });
};

const options = {
  layout,
  runner,
  converse: async (given: readonly string[]) =>
    await Bun.spawn(withPreloads(given), {
      // Here the test may stop the command that asks the operator.
      env: {
        ...childEnv,
        JIG_TEST_KILL_AT: process.env.JIG_TEST_CONSENT_KILL_AT ?? "",
        JIG_TEST_STEPS_FILE: process.env.JIG_TEST_CONSENT_STEPS_FILE ?? "",
      },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).exited,
};

const [settings, from = ""] = rest;
const installed = join(layout.installRoot, "a".repeat(40));
const COMMANDS: Readonly<Record<string, () => Promise<void>>> = {
  on: async () => await turnOn(options, settings),
  off: async () => await turnOff(options),
  "change-account": async () =>
    await changeAccount(options, settings ?? "", from),
  /** As the timer does. */
  async renew() {
    const ran = runCommand(
      withPreloads([
        process.execPath,
        join(installed, "hub", "main.js"),
        "renew-tokens",
        join(layout.etcDir, "jira-read.json"),
      ]),
      { env: childEnv },
    );
    console.error(ran.stdout + ran.stderr);
    process.exitCode = ran.exitCode ?? 1;
  },
  async doctor() {
    const { lines, failed: isWrong } = installedDoctor({
      ...options,
      installed,
    });
    console.log(lines.join("\n"));
    if (isWrong) process.exitCode = 1;
  },
};

try {
  await COMMANDS[command ?? ""]?.();
} catch (error) {
  console.error(error instanceof Error ? error.message : "defect");
  process.exitCode = 2;
}
