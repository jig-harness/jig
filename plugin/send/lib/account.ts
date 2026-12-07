/** A person asks the local tick to re-test or clear a provider account's credential need. */
import { userInfo } from "node:os";
import { machineFile } from "../../ask/lib/local.ts";
import { queueCredentialRequest } from "../../dispatch/lib/credential-state.ts";
import { statePath } from "../../dispatch/lib/state.ts";
import { swallow } from "../../shared/errors.ts";
import { ok } from "../../shared/outcome.ts";
import { NEXT_TICK, type Planned, refused } from "./plan.ts";

export function planAccountRequest(
  name: string,
  action: "retest" | "clear",
  as: string | undefined,
): Planned {
  const machine = machineFile();
  if (!machine.ok) return refused(machine.failure.reason);
  const account = machine.value?.accounts.find(
    (entry) => entry.name === name && entry.provider !== undefined,
  );
  if (account === undefined)
    return refused(
      `no provider account named ${name} in the local dispatch file`,
    );
  const login = userInfo().username;
  if (as !== undefined && as !== login)
    return refused(`--as ${as}: the local operating system user is ${login}`);
  const where = statePath();
  return ok({
    address: `account@host#${name}`,
    repo: "host",
    verb: action,
    writesAs: `${login}, the local operating system user`,
    record:
      action === "retest"
        ? "a request to re-test the provider account's credential"
        : "a request to clear the provider account's credential need and wall",
    where,
    reader: NEXT_TICK,
    tick: null,
    undo: "a later request for the same account replaces this one until the tick reads it",
    notice: null,
    write: async () => {
      try {
        queueCredentialRequest(account, action);
        return ok(where);
      } catch (error) {
        swallow(error, "the account credential request could not be saved");
        return refused(
          "the credential request could not be saved in the dispatcher's state",
        );
      }
    },
  });
}
