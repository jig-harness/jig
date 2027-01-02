/**
 * The start of the dispatcher of the installed release. `jig install` and
 * `jig upgrade` write `~/.jig/harness/dispatcher.js`, which only loads this
 * file from the private copy of the launcher. So the service that starts the
 * dispatcher names one path for good, and an upgrade or a way back changes
 * neither the service nor the dispatcher's configuration.
 *
 * Before the dispatcher starts, a change that was cut off is settled, and the
 * dispatcher's files are held to the installation record and to the signed
 * list, as the launcher does with `jig` itself. Anything that does not match
 * ends this start with an error, and the service tries again. Then this process
 * becomes the dispatcher: its number stays, so the service sees no change.
 */
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { failed, ok } from "../shared/outcome.ts";
import { trustedDigest } from "./standalone-harness-files.ts";
import {
  type Checked,
  installedRelease,
} from "./standalone-harness-release.ts";
import { harnessEnvironment } from "./standalone-harness-session.ts";
import { settleUpgrade } from "./standalone-harness-upgrade.ts";

/** What a dispatcher consists of, in the order its digest covers them. */
const FILES = ["main.js", "package.json"] as const;

/** The program of the installed dispatcher, when its files are the signed ones. */
export function verifiedDispatcher(recordFile: string): Checked<string> {
  const installed = installedRelease(recordFile, null);
  if (!installed.ok) return installed;
  const { path, digest } = installed.value.record.dispatcher;
  const tree = createHash("sha256");
  for (const name of FILES) {
    const file = trustedDigest("the dispatcher", join(path, name), null);
    if (!file.ok)
      return failed(
        "version-incompatible",
        file.failure.reason,
        file.failure.cause,
      );
    tree.update(`${name}\0${file.value.slice("sha256:".length)}\n`);
  }
  return `sha256:${tree.digest("hex")}` === digest
    ? ok(join(path, FILES[0]))
    : failed(
        "version-incompatible",
        `the dispatcher at ${path} was changed after the install`,
      );
}

/** Settles a change that was cut off and gives this process to the installed dispatcher. `entry` is the file that the service starts, beside the installation record. */
export function startDispatcher(entry: string): void {
  const recordFile = join(dirname(entry), "installation.json");
  const env = harnessEnvironment(process.env);
  const settled = settleUpgrade(recordFile, env, null);
  // A service may be the only one that ever starts anything here, so it also
  // has the last steps of a checked change done. The set is whole without them.
  const ended = settled.ok
    ? settleUpgrade(recordFile, env, null, true)
    : settled;
  if (settled.ok && !ended.ok)
    console.error(`the dispatcher starts although ${ended.failure.reason}`);
  const program = settled.ok ? verifiedDispatcher(recordFile) : settled;
  if (program.ok)
    process.execve?.(
      process.execPath,
      [
        process.execPath,
        "--no-install",
        "--no-env-file",
        // Nothing in the working folder says what is loaded first.
        "--config=/dev/null",
        program.value,
        ...process.argv.slice(2),
      ],
      process.env as Record<string, string>,
    );
  const { code, reason } = program.ok
    ? { code: "unsupported", reason: "this system cannot replace a process" }
    : program.failure;
  console.error(`${code}: ${reason}`);
  process.exitCode = 1;
}
