// Scope: what the harness answers when it does not do something: a refusal
// with the protocol's code, and the exit code a caller reads. A reason names
// the rule and the thing it was applied to; it never carries a credential or
// the contents of a private file.

/** Why the harness refused, in the protocol's words. */
export type RefusalCode =
  | "invalid-request"
  | "version-incompatible"
  | "authority-unverified"
  | "effect-forbidden"
  | "stale-revision"
  | "deadline-passed"
  | "dependency-unavailable"
  | "outside-scope"
  /** What the agent left is not what its order takes. */
  | "proposal-mismatch"
  /** The model account's limit was reached before the agent started, or while it ran. */
  | "rate-limited"
  | "budget-exhausted"
  /** The model account's sign-in does not serve: seen before the agent started, or while it ran. */
  | "credential-revoked"
  | "unauthorized"
  | "internal-defect";

export interface Refusal {
  readonly ok: false;
  readonly code: RefusalCode;
  readonly reason: string;
  /** The installed tool was unavailable and no agent ran for this order. */
  readonly toolUnavailable?: true;
  /** A tool whose failure blocks the tested installation as a whole. */
  readonly installationTool?: string;
  readonly malformedHandIn?: true;
  /** Of an upgrade or a way back that failed after the switch: which set is in force now. */
  readonly afterSwitch?: "new-set" | "kept-set";
  /** Of a change that was cut off: neither of its two sets can be in force, so only a whole release, installed again, ends it. */
  readonly neitherSet?: true;
  /** What a switch to another dispatcher waits for. */
  readonly waiting?: readonly WaitingWork[];
  /** True when the refusal was specifically a patch that did not apply to the starting commit. */
  readonly patchInvalid?: true;
  /** Authority proof found a target managed by a hub. */
  readonly managedTarget?: true;
  /** Of a reached limit: when it starts again, or undefined inside when nobody said. */
  readonly limit?: { readonly resetsAtMs: number | undefined };
  /** A release was turned down and the installed one is as it was, so nothing has to be installed again. */
  readonly isOfAnother?: true;
}

/** One piece of work that only the installed dispatcher is known to read. */
export interface WaitingWork {
  /** What the dispatcher's state folder and instance are. */
  readonly dispatcher: string;
  /** Which kind of record waits: `attempt`, `effect`, `result`, `answer` or `running`. */
  readonly kind: string;
  readonly detail: string;
}

/** What a step that may refuse returns. */
export type Outcome<T> = { readonly ok: true; readonly value: T } | Refusal;

export const ok = <T>(value: T): { readonly ok: true; readonly value: T } => ({
  ok: true,
  value,
});

/** The protocol bounds a reason to 512 characters. */
const REASON_LENGTH = 512;

export const refuse = (code: RefusalCode, reason: string): Refusal => ({
  ok: false,
  code,
  reason: reason.slice(0, REASON_LENGTH),
});

export const unavailableTool = (
  refusal: Refusal,
  installationTool?: string,
): Refusal => ({
  ...refusal,
  toolUnavailable: true,
  ...(installationTool ? { installationTool } : {}),
});

/** Marks an invalid hand-in that can be sent back for one format correction. */
export const malformedHandIn = (
  reason: string,
  patchInvalid?: true,
): Refusal => ({
  ...refuse("proposal-mismatch", reason),
  malformedHandIn: true,
  ...(patchInvalid === true ? { patchInvalid: true as const } : {}),
});

/** A reached limit of the model's account: no failure of the work, and with the time it ends when one is known. */
export const limitReached = (
  code: "rate-limited" | "budget-exhausted",
  reason: string,
  resetsAtMs: number | undefined,
): Refusal => {
  const named = Math.ceil(resetsAtMs ?? Number.NaN);
  return {
    ...refuse(code, reason),
    limit: { resetsAtMs: named >= 0 && named <= 8.64e15 ? named : undefined },
  };
};

/** The harness, its manifest, its record or a plugin is not the tested set. */
export const incompatible = (reason: string): Refusal =>
  refuse("version-incompatible", reason);

/** A release, a key change or a withdrawal is not believed. The installed set has nothing to do with it. */
export const declined = (reason: string): Refusal => ({
  ...incompatible(reason),
  isOfAnother: true,
});

/** The exit codes a caller reads (packages/README.md § The standalone harness). */
export const EXIT = {
  done: 0,
  refused: 1,
  malformed: 2,
  incompatible: 4,
  ended: 10,
  defect: 11,
} as const;

export function exitCodeOf(code: RefusalCode): number {
  switch (code) {
    case "invalid-request":
      return EXIT.malformed;
    case "version-incompatible":
      return EXIT.incompatible;
    case "internal-defect":
      return EXIT.defect;
    default:
      return EXIT.refused;
  }
}

export const REINSTALL =
  "jig: install the tested set again: use the plugin launcher with --release <directory> --trust-key <file> -- install, followed by the installer options for the tested set (see plugin/RECORDS.md)";

/** The lines a person reads on standard error. */
export const guidance = (refusal: Refusal): string =>
  `jig: ${refusal.code}: ${refusal.reason}\n${refusal.code === "version-incompatible" && refusal.isOfAnother !== true ? `${REINSTALL}\n` : ""}`;

/** An operating system error's code (`ENOENT`), or its kind; never its message, which may quote a path's contents. */
export function errorName(error: unknown): string {
  if (!(error instanceof Error)) return "an unknown error";
  const { code } = error as NodeJS.ErrnoException;
  return typeof code === "string" ? code : error.name;
}
