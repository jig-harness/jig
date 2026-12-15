/** Run a repository tick in the user manager so systemd applies its file-backed credentials. */
import { randomBytes } from "node:crypto";
import { accessSync, constants, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FileCredential } from "../../runtime/systemd-dropins.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { ChildFailure, run } from "../../shared/proc.ts";

interface SystemdWake {
  argv: string[];
  env: Record<string, string>;
  timeoutSec: number;
  credentials: FileCredential[];
  /** Private wake directory where the credential guard records that the tick started. */
  markerDir: string;
}

// Check what the manager supplied before handing control to the wrapper.
// The script receives a private marker path and credential IDs, and never
// reads credential contents. Writing the marker right before exec lets the
// waiter distinguish a started tick's own exit code from a systemd-run or
// credential setup failure.
const CHECK_CREDENTIALS = `
started="$1"
shift
while [ "$1" != -- ]; do
  [ -n "$CREDENTIALS_DIRECTORY" ] &&
    [ -f "$CREDENTIALS_DIRECTORY/$1" ] &&
    [ -r "$CREDENTIALS_DIRECTORY/$1" ] || exit 125
  shift
done
shift
[ -n "$1" ] && command -v -- "$1" >/dev/null 2>&1 || exit 127
: > "$started" || exit 125
exec "$@"
`;

/** The client must be able to pass already-decoded arguments literally. */
export async function systemdWakeSupport(
  credentials: FileCredential[],
): Promise<Outcome<void, "unsupported">> {
  const sources = credentialSources(credentials);
  if (!sources.ok) return sources;
  const command = ["systemd-run", "--version"];
  const result = await run(command, { timeoutSec: 5 });
  if (result.code !== 0)
    return failed(
      "unsupported",
      `could not check systemd-run's version: ${new ChildFailure(command, result).message}`,
    );
  const version = /^systemd (\d+)\b/.exec(result.stdout)?.[1];
  if (version === undefined)
    return failed(
      "unsupported",
      "systemd-run did not report a readable version",
    );
  if (Number(version) < 254)
    return failed(
      "unsupported",
      "file-backed credentials require systemd-run 254 or later",
    );
  return ok(undefined);
}

/** Socket sources can select credentials by the requesting unit's name. */
function credentialSources(
  credentials: FileCredential[],
): Outcome<void, "unsupported"> {
  for (const { directive, source } of credentials) {
    const file = attempt("unsupported", "credential source metadata", () =>
      statSync(source, { throwIfNoEntry: false })?.isFile(),
    );
    if (!file.ok)
      return failed(
        "unsupported",
        `${directive}= credential source metadata is unavailable for a systemd wake`,
      );
    if (!file.value)
      return failed(
        "unsupported",
        `${directive}= requires a regular file for a systemd wake`,
      );
    const readable = attempt(
      "unsupported",
      "credential source readability",
      () => accessSync(source, constants.R_OK),
    );
    if (!readable.ok)
      return failed(
        "unsupported",
        `${directive}= credential source is unavailable for a systemd wake`,
      );
  }
  return ok(undefined);
}

function systemdWakeCommand(
  program: string,
  call: SystemdWake,
  marker: string,
): string[] {
  return [
    program,
    "--user",
    "--wait",
    "--pipe",
    "--collect",
    "--quiet",
    "--expand-environment=no",
    "--service-type=exec",
    "--property=TimeoutStartSec=30s",
    `--property=RuntimeMaxSec=${Math.max(1, call.timeoutSec - 35)}s`,
    "--property=TimeoutStopSec=5s",
    ...call.credentials.map(
      ({ directive, id, source }) => `--property=${directive}=${id}:${source}`,
    ),
    // Ask systemd-run to copy the value from its environment, keeping timer
    // environment values out of the systemd-run argument list.
    ...Object.keys(call.env).map((name) => `--setenv=${name}`),
    "--",
    "/bin/sh",
    "-c",
    CHECK_CREDENTIALS,
    "jig-systemd-wake",
    marker,
    ...call.credentials.map(({ id }) => id),
    "--",
    ...call.argv,
  ];
}

export async function runSystemdWake(
  call: SystemdWake,
): Promise<Outcome<number, "unstarted">> {
  const sources = credentialSources(call.credentials);
  if (!sources.ok)
    return failed(
      "unstarted",
      `${sources.failure.reason}; the request is left for the timer's next tick`,
    );
  const program = Bun.which("systemd-run");
  if (!program)
    return failed(
      "unstarted",
      "systemd-run is unavailable for the timer's credentials; the request is left for the timer's next tick",
    );
  const marker = join(
    call.markerDir,
    `started-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    const result = await run(systemdWakeCommand(program, call, marker), {
      env: { ...process.env, ...call.env },
      cwd: homedir(),
      timeoutSec: call.timeoutSec,
    });
    const started =
      statSync(marker, { throwIfNoEntry: false })?.isFile() === true;
    if (
      !result.timedOut &&
      !result.spawnFailed &&
      !result.bufferExceeded &&
      started
    )
      return ok(result.code);
    // Keep the request when systemd-run, credential loading, or the wrapper
    // lookup failed before the tick started, or when the call timed out; omit
    // raw output.
    return failed(
      "unstarted",
      `systemd did not complete the credential-backed tick: ${new ChildFailure(["systemd-run"], result).message}; the request is left for the timer's next tick`,
    );
  } finally {
    rmSync(marker, { force: true });
  }
}
