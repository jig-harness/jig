// Scope: one installed dispatcher in a systemd unit of its own, as a host's
// owner runs and watches it: its unit, its log, the proposals that wait on this
// host and the patches it kept.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
/** How often to ask a dispatcher that has said nothing new. */
const ASK_MS = 500;

/** Where a host unit counts its owner's approvals, beside its programs. The
 * preload of the dispatcher reads it, see `afterApproval`. */
export const approvalsIn = (cwd: string) => join(cwd, "approvals");

/** For a preload of the dispatcher: a `setTimeout`. A publication looks for its
 * approval every five seconds. Here an approval ends the pause between two of
 * those looks, so the dispatcher looks at once. Whoever waits for the approval
 * of other work looks once more too, finds none and waits on: such a look costs
 * nothing and counts for nothing (`steady` in the publisher's `work.ts`). The
 * other pauses of five seconds, such as the one before it asks an unreachable
 * Hub again, last as long as ever: only `approved` in
 * `packages/dispatcher/src/publisher/publish.ts` waits for an approval, and
 * under another name the walkthroughs would only be slower. */
export const afterApproval = (cwd: string) => `((wait) => {
  const { statSync } = require("node:fs");
  const count = () =>
    statSync(${JSON.stringify(approvalsIn(cwd))}, { throwIfNoEntry: false })?.size ?? 0;
  const awaitsApproval = () =>
    /\\bapproved\\d* \\(/.test(new Error("who waits").stack ?? "");
  return (run, ms, ...rest) => {
    if (ms !== 5_000 || run.name !== "done" || !awaitsApproval())
      return wait(run, ms, ...rest);
    const before = count();
    const until = performance.now() + ms;
    const approved = setInterval(() => {
      const isApproved = count() > before;
      if (isApproved || performance.now() > until) clearInterval(approved);
      if (isApproved) run();
    }, 50);
    approved.unref();
    return wait(run, ms);
  };
})(globalThis.setTimeout)`;

/** For a preload of the dispatcher: a `setTimeout`. `diskWaits().until` in
 * `packages/dispatcher/src/host/disk-waits.ts` waits 5 s, 10 s, 20 s, 30 s
 * between tries while the disk refuses writes. Here only `until`'s own direct
 * `pause(waitMs, signal)` runs at 1/25 (200 ms to 1.2 s), so the full-disk
 * walkthrough still retries across multiple real full-disk pauses while fitting
 * within its shard half. Every other wait in the dispatcher (including timers
 * set inside `until`'s `write` callback), the Hub, and the database client
 * keeps its real delay. Under another name the walkthrough would only be
 * slower. */
const DISK_RETRY_SCALE = 25;
export const soonerDiskRetry = () => `((wait) => {
  const delays = new Set([5_000, 10_000, 20_000, 30_000]);
  const isDiskRetry =
    /^Error: who waits\\n[^\\n]+\\n\\s*at (?:async )?pause\\d* \\([^\\n]*\\n\\s*at (?:async )?until\\d* \\(/;
  return Object.assign(
    (run, ms, ...rest) =>
      run?.name === "done" &&
      delays.has(ms) &&
      isDiskRetry.test(new Error("who waits").stack ?? "")
        ? wait(run, Math.round(ms / ${DISK_RETRY_SCALE}), ...rest)
        : wait(run, ms, ...rest),
    wait,
  );
})(globalThis.setTimeout)`;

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
    /** The one proposal of an issue, once it waits for `reason`. The
     * dispatcher says when one begins to wait. Each question starts a program
     * and holds up the forge that this process serves, so ask when it said
     * something, and otherwise only now and then. */
    waiting(issue: Item, reason: string) {
      let said = -1;
      let nextAsk = 0;
      return eventually(
        `issue ${issue} waits for ${reason}`,
        () => {
          const size = statSync(output, { throwIfNoEntry: false })?.size ?? 0;
          if (size === said && performance.now() < nextAsk) return false;
          said = size;
          const found = proposals().find(
            ({ workId, waiting }) =>
              workId === workIdOf(issue) && waiting?.for === reason,
          );
          nextAsk = performance.now() + ASK_MS;
          return found;
        },
        WAIT_MS,
      );
    },
    approve({ id }: Proposal, code?: number) {
      const shown = cli(["approve", id, "--state", state], code);
      appendFileSync(approvalsIn(cwd), ".");
      return shown;
    },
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
