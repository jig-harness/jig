// Scope: one installed dispatcher in a systemd unit of its own, as a host's
// owner runs and watches it: its unit, its log, the proposals that wait on this
// host and the patches it kept.
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

interface Proposal {
  readonly id: string;
  readonly workId: string;
  readonly attempt: number;
  readonly approved: boolean;
  readonly waiting?: { readonly for: string; readonly reason: string };
}

type Event = Record<string, unknown> & { event: string };

/** An issue by its number, or other work by its ID. */
export type Item = number | string;
export const workIdOf = (item: Item) =>
  typeof item === "string" ? item : `issue:github.com:1001:${item}`;

const has =
  <Key extends string>(key: Key) =>
  (value: unknown): value is Record<Key, string> =>
    typeof value === "object" && value !== null && key in value;
const isEvent = (value: unknown): value is Event => has("event")(value);
const isProposal = (value: unknown): value is Proposal => has("id")(value);

/** The JSON lines of a program's output. The program may still be writing the
 * last one, which has no line end yet. */
const parsed = <T>(text: string, isOne: (value: unknown) => value is T) =>
  text
    .split("\n")
    .slice(0, -1)
    .filter((line) => line.startsWith("{"))
    .map((line): unknown => JSON.parse(line))
    .filter(isOne);

function systemctl(...args: string[]) {
  const ran = Bun.spawnSync(["systemctl", "--user", ...args]);
  expectSpawnExit(ran, 0, `systemctl ${args[0]}`);
  return ran.stdout.toString().trim();
}

/** A host tries some things again only after most of a minute. */
const WAIT_MS = 60_000;

export interface HostPlace {
  /** Where the installed programs are. */
  readonly cwd: string;
  /** The host's own state directory and configuration. */
  readonly state: string;
  readonly hostFile: string;
  /** A module the dispatcher loads first. */
  readonly preload: string;
  readonly output: string;
  readonly errors: string;
  /** The environment of the home that the harness is installed in. */
  readonly env: Readonly<Record<string, string>>;
  readonly workingDirectory?: string;
}

export function openHostUnit({
  cwd,
  state,
  hostFile,
  preload,
  output,
  errors,
  env,
  workingDirectory,
}: HostPlace) {
  const unit = `jig-first-run-${crypto.randomUUID()}.service`;
  const units = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "user");

  const unitFile = join(units, unit);
  const dropIn = join(units, `${unit}.d`);
  let owner: Disposable | undefined;

  function cli(args: string[], code = 0) {
    const ran = Bun.spawnSync(
      [process.execPath, "--no-install", "dispatcher/main.js", ...args],
      { cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd } },
    );
    expectSpawnExit(ran, code, args.join(" "));
    return ran.stdout.toString();
  }
  const proposals = () =>
    parsed(cli(["proposals", "--state", state]), isProposal);
  const events = () =>
    existsSync(output) ? parsed(readFileSync(output, "utf8"), isEvent) : [];

  return {
    proposals,
    events,
    /** Install the unit the program prints, and start it. */
    startUnit() {
      owner = startGuardedUnit(
        unit,
        {
          directory: cwd,
          program: join(cwd, "dispatcher", "main.js"),
          installedUnitFiles: [unitFile, dropIn],
        },
        (dependencies) => {
          const content = cli(["unit", "--config", hostFile]);
          mkdirSync(dropIn, { recursive: true });
          const { CLAUDE_CODE_OAUTH_TOKEN: _, PATH: __, ...isolated } = env;
          const variables = Object.entries({
            ...isolated,
            PATH: "/usr/bin:/bin",
            BUN_OPTIONS: `--preload=${preload}`,
          }).map(([name, value]) => `Environment="${name}=${value}"`);
          writeFileSync(
            join(dropIn, "test.conf"),
            [
              // Deliberate dispatcher crashes must still restart while the test runs.
              "[Unit]",
              ...dependencies,
              "StartLimitIntervalSec=0",
              "CollectMode=inactive-or-failed",
              "[Service]",
              ...fixtureUnitLimits,
              ...variables,
              ...(workingDirectory
                ? [`WorkingDirectory=${workingDirectory}`]
                : []),
              "RestartSec=100ms",
              `StandardOutput=append:${output}`,
              `StandardError=append:${errors}`,
              "",
            ].join("\n"),
          );
          // Write the fragment only once its lifetime drop-in is in place.
          writeFileSync(unitFile, content);
          systemctl("daemon-reload");
          systemctl("start", unit);
        },
      );
    },
    restartUnit: () => systemctl("restart", unit),
    /** Stop the dispatcher in order, and start it after `action`. */
    async whileStopped(action: () => unknown) {
      systemctl("stop", unit);
      await action();
      systemctl("start", unit);
    },
    mainPid: () =>
      Number(systemctl("show", "--property=MainPID", "--value", unit)),
    /** The one proposal of an issue, once it waits for `reason`. */
    waiting: (issue: Item, reason: string) =>
      eventually(
        `issue ${issue} waits for ${reason}`,
        () =>
          proposals().find(
            ({ workId, waiting }) =>
              workId === workIdOf(issue) && waiting?.for === reason,
          ),
        WAIT_MS,
      ),
    approve: ({ id }: Proposal, code?: number) =>
      cli(["approve", id, "--state", state], code),
    event: (name: string, issue?: Item, count = 1) =>
      eventually(
        `event ${name} of ${issue ?? "the host"}`,
        () => {
          const found = events().filter(
            ({ event, workId }) =>
              event === name &&
              (issue === undefined || workId === workIdOf(issue)),
          );
          return found.length >= count && found.at(-1);
        },
        WAIT_MS,
      ),
    /** Everything the dispatcher wrote. */
    output: () => readFileSync(output, "utf8") + readFileSync(errors, "utf8"),
    /** The patches of attempts that ended before they were published. */
    unpublished: () =>
      [...new Bun.Glob("unpublished/*/a.patch").scanSync(state)].map((file) =>
        readFileSync(join(state, file), "utf8"),
      ),
    [Symbol.dispose]() {
      owner?.[Symbol.dispose]();
      Bun.spawnSync(["systemctl", "--user", "stop", unit]);
      Bun.spawnSync(["systemctl", "--user", "reset-failed", unit]);
      // With a failed test these say how far the host came.
      if (existsSync(output)) console.error(readFileSync(output, "utf8"));
    },
  };
}
