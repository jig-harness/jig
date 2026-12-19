/**
 * What the dispatcher does with a provider account's refused credential: the
 * wall it writes, the startup need it records and the refusal a launch
 * answers with. Resolving the credential is shared code
 * (`shared/machine-file/provider-credential.ts`).
 */
import { swallow } from "../../shared/errors.ts";
import type { Failure } from "../../shared/outcome.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { stateRoot } from "../../shared/machine-file/state-root.ts";
import {
  recordAccountSignInSuccess,
  recordAccountStartupProblem,
} from "./account-startup.ts";
import type { MachineAccount } from "../../shared/machine-file/config.ts";
import { clearCredentialWalls, writeWall } from "./walls.ts";

export {
  type CredentialCode,
  learnPrinted,
  MOST_VALUES_PER_COMMAND,
  resolveCredential,
} from "../../shared/machine-file/provider-credential.ts";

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
