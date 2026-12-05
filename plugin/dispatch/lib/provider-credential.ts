/**
 * A provider account's credential, resolved from its reference through the
 * machine file's `credential_command` at each launch.
 *
 * The command is an argument list run without a shell, the reference
 * appended as one last argument, with the environment of the process that
 * resolves it (the host's, where a vault's session lives), within
 * `credential_timeout`. Its standard output is the value, one trailing
 * newline (LF or CRLF) removed; an empty value, one with a line break inside
 * it, one under 8 characters or one over 4 KiB is refused, and so is output,
 * whatever the command's exit, that holds more distinct values than
 * `MOST_VALUES_PER_COMMAND`. It runs with the base and the
 * `credential_env` variables of the resolving process's environment
 * (`credential-env.ts`), the same in the tick and in the wrapper, in the home
 * directory and with a `PATH` of absolute entries only
 * (`credential-command.ts`).
 *
 * A failed command or unusable output is `credential-command`. A diagnosed
 * rate limit is `credential-rate-limited`, and a deadline is `unreachable`.
 * The provider's own refusal is the only source of an `unauthorized` hold.
 *
 * The value stays in the resolving process's memory, remembered so every
 * mask there replaces it (`shared/credentials.ts`); no reason, wall or need
 * carries it, and the command's error output is remembered for masking but
 * never quoted in a reason.
 */
import { isMaskable, rememberSecret } from "../../shared/credentials.ts";
import { swallow } from "../../shared/errors.ts";
import {
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../../shared/outcome.ts";
import { run } from "../../shared/proc.ts";
import { credentialLaunch } from "./credential-command.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { OMITTED_LINE_TEXT } from "./provider-held.ts";
import { TRUNCATED_LINE } from "./runtime/process-spool.ts";
import {
  recordAccountSignInSuccess,
  recordAccountStartupProblem,
} from "./account-startup.ts";
import type { MachineAccount } from "./machine-config.ts";
import type { CredentialSettings } from "./provider-account.ts";
import { clearCredentialWalls, writeWall } from "./walls.ts";

/** How resolving a credential fails. */
export type CredentialCode =
  | "credential-command"
  | "credential-rate-limited"
  | "unreachable";

/** The longest value a credential command may print. */
const LONGEST_VALUE = 4096;

/**
 * The most distinct exact values one credential command's output may teach
 * this process. Every value learned stays remembered, and is searched for in
 * every masked record, until the launch closes, so a command that prints
 * more is refused (`credential-command`) and none of its output is remembered: the
 * launch fails rather than run with output only partly masked. A credential
 * is one line and a vault's error output a few, so 256 is far above any
 * honest command while bounding what one launch holds.
 */
export const MOST_VALUES_PER_COMMAND = 256;

/**
 * What captured command output would teach this process, added to `into`:
 * every line it printed and the opaque fragments around a sink's marker, so
 * once remembered no later record carries them. Only a maskable value is
 * kept. Its error output is never quoted, since an opaque secret printed only
 * there could not be recognised.
 *
 * The output is read one line, and one fragment, at a time, and reading stops
 * at the first value that would take `into` past `MOST_VALUES_PER_COMMAND`:
 * `false` then, and `into` holds one value over the limit. Output of any size
 * is never split whole, so what reading it holds stays bounded by the limit.
 */
export function learnPrinted(text: string, into: Set<string>): boolean {
  const keep = (value: string): boolean => {
    if (isMaskable(value)) into.add(value);
    return into.size <= MOST_VALUES_PER_COMMAND;
  };
  for (const line of linesOf(text)) {
    const trimmed = line.trim();
    // Keep the full failed line as an exact mask too. Splitting alone loses a
    // credential whose pieces either side of a replacement marker are too
    // short to be maskable on their own.
    for (const part of trimmed === line ? [line] : [line, trimmed]) {
      if (part !== "" && canRememberWholeFailedLine(part) && !keep(part))
        return false;
    }
    // Keep the marker emitted by a sink recognizable, but remember every
    // maskable opaque fragment around it. A failed command can print a real
    // credential beside a replacement marker on the same line.
    for (const fragment of opaqueFragments(line)) {
      if (fragment !== "" && !collidesWithMarker(fragment) && !keep(fragment))
        return false;
    }
  }
  return true;
}

/** Each line of `text`, split at LF or CRLF, read one at a time. */
function* linesOf(text: string): Generator<string> {
  let start = 0;
  for (;;) {
    const end = text.indexOf("\n", start);
    if (end === -1) {
      yield text.slice(start);
      return;
    }
    yield text.slice(start, text[end - 1] === "\r" ? end - 1 : end);
    start = end + 1;
  }
}

/** The trimmed text between a sink's markers in `line`, read one piece at a time. */
function* opaqueFragments(line: string): Generator<string> {
  let start = 0;
  for (const marker of line.matchAll(MARKER_PATTERN)) {
    yield line.slice(start, marker.index).trim();
    start = marker.index + marker[0].length;
  }
  yield line.slice(start).trim();
}

/**
 * Remember captured output without exposing it in a recorded failure reason;
 * the refusal when it holds more distinct values than `MOST_VALUES_PER_COMMAND`,
 * in which case nothing is remembered.
 */
function learnCommandOutput(
  stdout: string,
  stderrTail: string,
): Outcome<string, CredentialCode> | null {
  const values = new Set<string>();
  if (!learnPrinted(stdout, values) || !learnPrinted(stderrTail, values))
    return failed(
      "credential-command",
      `the credential command printed more than ${MOST_VALUES_PER_COMMAND} distinct values, more than can be kept out of what is recorded`,
    );
  for (const value of values) rememberSecret(value);
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The replacement texts the sinks emit, in lowercase and matched exactly. */
const MARKERS = [
  "<redacted>",
  "[redacted]",
  "[launch token]",
  TRUNCATED_LINE,
  OMITTED_LINE_TEXT,
];

/** Any of the sink markers, for walking the fragments of a line between them. */
const MARKER_PATTERN = new RegExp(MARKERS.map(escapeRegExp).join("|"), "g");

/** Whether a value is itself a sink replacement rather than opaque output. */
function isReplacementMarker(value: string): boolean {
  return MARKERS.includes(value);
}

/** Whether a failed-output line can be remembered as one exact opaque value. */
function canRememberWholeFailedLine(value: string): boolean {
  return (
    !isReplacementMarker(value) &&
    (!collidesWithMarker(value) ||
      MARKERS.some((marker) => value.includes(marker)))
  );
}

/**
 * Whether `value` is part of a sink's replacement text, or contains one:
 * remembering it would make masking treat the marker's own text as secret.
 * Both directions are compared case-sensitively, as the sinks match.
 */
function collidesWithMarker(value: string): boolean {
  return MARKERS.some(
    (marker) => marker.includes(value) || value.includes(marker),
  );
}

/** Classify a child that exited unsuccessfully, without copying its diagnostics. */
function failedCommandExit(
  done: Awaited<ReturnType<typeof run>>,
): Outcome<string, CredentialCode> {
  const flood = learnCommandOutput(done.stdout, done.stderrTail);
  if (flood !== null) return flood;
  const limited = done.stderrTail.split(/\r?\n/).some((line) => {
    if (
      /\b(?:not|no)\s+(?:rate[ _-]+limited|too many requests)\b|\b(?:rate[ _-]+limit|request cap)\s+(?:was |is )?not\b/i.test(
        line,
      )
    )
      return false;
    return /\brate[ _-]+limited\b|\btoo many requests\b|\b(?:http(?: status)?|status(?: code)?)[ :]+429\b|\b(?:rate[ _-]+limit|daily (?:request )?(?:limit|cap)) (?:was |has been )?(?:exceeded|reached|exhausted)\b|\b(?:hit|reached|exceeded|exhausted) (?:the |a )?(?:daily )?(?:rate[ _-]+limit|request cap)\b/i.test(
      line,
    );
  });
  const status =
    done.spawnFailed === true
      ? "could not start"
      : done.signal !== undefined
        ? `ended with signal ${done.signal}`
        : `exited ${done.code}`;
  return failed(
    limited ? "credential-rate-limited" : "credential-command",
    `the credential command ${status}${limited ? " and reported a rate limit" : ""}; its error output is not recorded`,
  );
}

/** Process-level failure of a credential command run, learning captured output first; `null` on clean exit. */
function commandFailure(
  done: Awaited<ReturnType<typeof run>>,
  timeoutSec: number,
): Outcome<string, CredentialCode> | null {
  if (done.bufferExceeded) {
    // Only the bounded head is kept: the overflow chunk is never retained.
    return (
      learnCommandOutput(
        done.stdout.slice(0, LONGEST_VALUE + 3),
        done.stderrTail,
      ) ??
      failed(
        "credential-command",
        "the credential command printed a value over 4 KiB",
      )
    );
  }
  if (done.timedOut) {
    learnCommandOutput(done.stdout, done.stderrTail);
    return failed(
      "unreachable",
      `the credential command did not answer within ${timeoutSec}s; a later tick tries again`,
    );
  }
  if (done.code !== 0) return failedCommandExit(done);
  if (done.groupSurvived === true) {
    return (
      learnCommandOutput(done.stdout, done.stderrTail) ??
      failed(
        "credential-command",
        "the credential command left a background process running; it was stopped, and its value is not used",
      )
    );
  }
  return null;
}

/** Content-level refusal for a remembered credential value; `null` when valid. */
function rememberedValueRefusal(value: string): string | null {
  // The output was decoded as UTF-8 before it reached here: a malformed byte became U+FFFD, so the value is not what the command printed.
  if (value.includes("\uFFFD"))
    return "the credential command printed a value that is not valid UTF-8";
  if (value.includes("\0"))
    return "the credential command printed a value with a NUL character in it";
  if (/[\r\n]/.test(value))
    return "the credential command printed a value with a line break inside it";
  if (Buffer.byteLength(value) > LONGEST_VALUE)
    return "the credential command printed a value over 4 KiB";
  if (!isMaskable(value))
    return "the credential command printed a value under 8 characters, too short to keep out of what is recorded";
  return null;
}

/** Validate the printed credential after a clean exit, remembering non-marker values before refusing them. */
function validateCredentialValue(
  stdout: string,
): Outcome<string, CredentialCode> {
  const value = stdout.replace(/\r?\n$/, "");
  if (value === "")
    return failed(
      "credential-command",
      "the credential command printed no value",
    );
  // A value that is part of, or contains, a sink's replacement text is refused before it is remembered. The sinks emit these markers in lowercase and match exactly.
  if (collidesWithMarker(value))
    return failed(
      "credential-command",
      "the credential command printed a value that contains a redaction marker",
    );
  // A refused value is still remembered, so nothing this process records later can carry it.
  rememberSecret(value);
  const refusal = rememberedValueRefusal(value);
  return refusal === null ? ok(value) : failed("credential-command", refusal);
}

/**
 * Resolve `reference` through the host's credential command; the value, or
 * why not. `env` is the environment the command runs with
 * (`credentialEnvOf`).
 */
export async function resolveCredential(
  settings: CredentialSettings | undefined,
  reference: string,
  env: Record<string, string | undefined>,
  untrustedDirectories?: string | readonly string[],
): Promise<Outcome<string, CredentialCode>> {
  const command = settings?.credentialCommand ?? null;
  if (settings === undefined || command === null)
    return failed(
      "credential-command",
      "the machine file names no credential_command to resolve the credential reference",
    );
  const timeoutSec = Math.max(
    1,
    Math.ceil(settings.credentialTimeoutMs / 1000),
  );
  const [program, ...args] = command;
  const launch = credentialLaunch(
    program ?? "",
    env,
    undefined,
    untrustedDirectories,
  );
  if (!launch.ok) return launch;
  const done = await run([launch.value.program, ...args, reference], {
    timeoutSec,
    cwd: launch.value.cwd,
    env: launch.value.env,
    // Keep only the bounded failure tail to teach the process what to mask;
    // error output never appears in the outcome reason.
    stderr: "pipe",
    reapGroup: true,
  });
  const failure = commandFailure(done, timeoutSec);
  if (failure !== null) return failure;
  // Learn captured output before refusing marker-shaped values too: a failed
  // value can contain a marker beside opaque material that must stay masked.
  const flood = learnCommandOutput(done.stdout, done.stderrTail);
  if (flood !== null) return flood;
  return validateCredentialValue(done.stdout);
}

/**
 * Hold `account` after its credential was refused: a wall for
 * `wallBackoffMs` with the reason, and the account's one startup problem,
 * which the line shows as one host need until the provider accepts the key
 * on a later launch or a person clears the need.
 * Whether the wall was written.
 */
export function holdForCredential(
  account: Pick<MachineAccount, "name" | "vendor" | "configDir">,
  reason: string,
  wallBackoffMs: number,
  root = stateRoot(),
  now = currentMs(),
): boolean {
  let written = true;
  try {
    writeWall(
      {
        account: account.name,
        vendor: account.vendor,
        configDir: account.configDir,
        source: `the credential was refused (unauthorized): ${reason}`,
        resetAt: isoFromMs(now + wallBackoffMs),
        refusal: "unauthorized",
        since: isoFromMs(now),
      },
      root,
    );
  } catch (error) {
    swallow(error, "the refused credential's hold could not be recorded");
    written = false;
  }
  try {
    recordAccountStartupProblem(account, "sign-in", isoFromMs(now), root);
  } catch (error) {
    swallow(
      error,
      "the refused credential's sign-in need could not be recorded",
    );
  }
  return written;
}

/** A refusal of a launch that parks or holds its account, with `wallUnrecorded` when its wall could not be written. */
export type HeldFailure<Code extends string> = Failure<Code> & {
  wallUnrecorded?: true;
};

/** A refusal under `code`, its wall written (`recorded`) or not. */
export function heldRefusal<Code extends string>(
  code: Code,
  reason: string,
  recorded: boolean,
): { ok: false; failure: HeldFailure<Code> } {
  return {
    ok: false,
    failure: recorded
      ? { code, reason }
      : { code, reason, wallUnrecorded: true },
  };
}

/** Lift a provider refusal after a launch proved its credential was accepted. */
export function credentialResolved(
  account: Pick<MachineAccount, "name" | "vendor" | "configDir">,
  root = stateRoot(),
  verifiedAt = currentMs(),
): void {
  try {
    clearCredentialWalls(account, verifiedAt, root);
    recordAccountSignInSuccess(account, isoFromMs(verifiedAt), root);
  } catch (error) {
    swallow(error, "the resolved credential could not be recorded");
  }
}
