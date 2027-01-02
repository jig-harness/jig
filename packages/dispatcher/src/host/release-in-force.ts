// Scope: which harness this host starts. A configuration that names the
// installation record gives the word to the record: at each start the program,
// its signed list and the signature are checked as the plugin's launcher checks
// them, with the launcher's own code. So an upgrade or a way back needs no
// change here, and a file that nobody signed is not started. Without the record
// the digests of the configuration are the only ones that count.
//
// Nothing starts from a set that was switched to and not checked yet. The kept
// set's program is asked to finish that change, and the start waits for it.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HostClock } from "@jig/protocol/hub-client";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import {
  installedProgram,
  installedRelease,
} from "../../../../plugin/runtime/standalone-harness-release.ts";
import { harnessEnvironment } from "../../../../plugin/runtime/standalone-harness-session.ts";
import {
  type Repair,
  repaired,
  repairOf,
} from "../../../../plugin/runtime/standalone-harness-upgrade.ts";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { HostConfig } from "./config.ts";
import type { HarnessRelease } from "./harness.ts";
import { holdAlone, ProgramFailed, StillRunning } from "./process.ts";

/** What the launcher's code says, or the failure of a program that cannot start. */
function held<T>(
  said:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly failure: { readonly reason: string } },
): T {
  if (said.ok) return said.value;
  throw new ProgramFailed(said.failure.reason);
}

async function make({ program, args, env, timeoutMs }: Repair) {
  const child = spawn(program, args, {
    cwd: "/",
    env,
    // Standard output is this host's log.
    stdio: ["ignore", 2, 2],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const [status, why] = (await Promise.race([
    once(child, "exit"),
    once(child, "error").then(([error]) => [null, String(error)]),
  ])) as [number | null, string | null];
  held(repaired(status, why ?? `exit ${status}`));
}

const repairs = new Map<string, Promise<void>>();

/** Settles a change that is not checked yet. All starts at that moment wait for the same repair. */
async function settle(record: string): Promise<void> {
  const repair = held(repairOf(record, harnessEnvironment(process.env), null));
  if (repair === null) return;
  const making =
    repairs.get(record) ??
    make(repair).finally(() => {
      repairs.delete(record);
    });
  repairs.set(record, making);
  await making;
}

/** The harness to start now. It is looked up for each start and never kept. */
export async function harnessInForce({
  harness,
  installation,
}: Pick<HostConfig, "harness" | "installation">): Promise<HarnessRelease> {
  if (installation === undefined) {
    if (harness) return harness;
    throw new ProgramFailed("The configuration names no harness");
  }
  await settle(installation);
  const installed = held(installedRelease(installation, null));
  const { path, digest, manifestDigest } = held(
    installedProgram(installed, null),
  );
  const home = dirname(dirname(installation));
  return { program: path, packageDigest: digest, manifestDigest, home };
}

/** The same, for whoever starts it later. */
export const harnessOf =
  (source: Pick<HostConfig, "harness" | "installation">) =>
  (): Promise<HarnessRelease> =>
    harnessInForce(source);

/** Says that the digests of a configuration which names the record as well say nothing any more. */
export function reportUnusedPins(
  { harness, installation }: Pick<HostConfig, "harness" | "installation">,
  log: (event: string, details: object) => void,
): void {
  if (harness !== undefined && installation !== undefined)
    log("harness-pins-unused", {
      reason:
        "The configuration names `installation`, so the installation record says which jig starts, and the program and digests under `harness` are not used. To keep them, leave out `installation`",
    });
}

/** Which release is in force, to notice that it changed. Nothing is trusted for it, and it is empty when it cannot be told. */
export function releaseName({
  harness,
  installation,
}: Pick<HostConfig, "harness" | "installation">): string {
  if (installation === undefined) return harness?.manifestDigest ?? "";
  try {
    const record = JSON.parse(readFileSync(installation, "utf8"));
    return String(record?.manifest?.digest ?? "");
  } catch (error) {
    swallow(error, "a start that needs the record says what is wrong with it");
    return "";
  }
}

/** The one path that starts the dispatcher of whichever release is in force. */
export const stableEntry = (installation: string): string =>
  join(dirname(installation), "dispatcher.js");

/**
 * Gives this process to the installed dispatcher, when it was started from a
 * release's own folder: that release may not be the one in force, and its
 * folder goes away one day. The number of the process stays, so its unit sees
 * no change. Returns when `started` is the installed dispatcher's own program,
 * which is what that entry starts.
 */
export function handOver(
  { installation }: Pick<HostConfig, "installation">,
  started: string,
): void {
  if (installation === undefined) return;
  const entry = stableEntry(installation);
  if (!existsSync(entry))
    throw new EnrollmentFailure(
      "invalid-arguments",
      `${entry} is missing, which starts the installed dispatcher. Write it again with \`jig upgrade --release <folder of the installed release>\``,
    );
  const installed = installedRelease(installation, null);
  // The entry says what is wrong with a record that cannot be used.
  if (
    installed.ok &&
    realpathSync(started) ===
      join(realpathSync(installed.value.record.dispatcher.path), "main.js")
  )
    return;
  process.execve?.(
    process.execPath,
    [
      process.execPath,
      "--no-install",
      "--no-env-file",
      "--config=/dev/null",
      entry,
      ...process.argv.slice(2),
    ],
    process.env as Record<string, string>,
  );
}

/** Ends this start when the record names another dispatcher than this one. It is asked once the locks are held that a switch takes too, so nothing changes afterwards. */
export function checkOwn(
  { installation }: Pick<HostConfig, "installation">,
  digest: string,
): void {
  if (installation === undefined) return;
  const installed = installedRelease(installation, null);
  if (!installed.ok)
    throw new EnrollmentFailure("invalid-arguments", installed.failure.reason);
  if (installed.value.record.dispatcher.digest !== `sha256:${digest}`)
    throw new EnrollmentFailure(
      "invalid-arguments",
      "Another release's dispatcher is in force, and its next start runs it",
    );
}

/** How long a switch to another dispatcher keeps this one waiting. */
const SWITCH_MS = 2 * 60_000;

/** The start lock that a switch holds while it looks for dispatchers (packages/harness/src/switch/lock.ts). */
async function holdStart(path: string, clock: HostClock): Promise<Disposable> {
  for (let leftMs = SWITCH_MS; ; leftMs -= 100)
    try {
      return holdAlone(path);
    } catch (error) {
      if (!(error instanceof StillRunning)) throw error;
      if (leftMs <= 0)
        throw new StillRunning(
          "A switch to another release keeps this dispatcher from starting",
        );
      await clock.sleep(100);
    }
}

/**
 * Takes this host's own lock, when its dispatcher is the one in force, and
 * says where its state is. A switch to another dispatcher comes before all of
 * it or after: then it finds this one, also when it never ran here before.
 */
export async function admitted(
  config: Pick<HostConfig, "installation" | "state" | "instance">,
  digest: string,
  clock: HostClock,
): Promise<Disposable> {
  const { installation, state, instance } = config;
  using _start =
    installation === undefined
      ? undefined
      : await holdStart(join(dirname(installation), "start.lock"), clock);
  const alone = holdAlone(join(state, `${instance}.lock`));
  try {
    checkOwn(config, digest);
    register(config, state);
    return alone;
  } catch (error) {
    alone[Symbol.dispose]();
    throw error;
  }
}

/** Tells `jig` where this host's state is, so that an upgrade asks what waits in it. */
export function register(
  { installation }: Pick<HostConfig, "installation">,
  state: string,
): void {
  if (installation === undefined) return;
  const name = createHash("sha256").update(state).digest("hex").slice(0, 16);
  const path = join(dirname(installation), "dispatchers", `${name}.json`);
  const text = `${JSON.stringify({ schema: "jig-dispatcher-registration/v1", state })}\n`;
  if (readPrivate(path) !== text) writePrivate(path, text);
}
