/** A person or outside consumer sends a local account request (`retest`, `clear`, `quota-failure`). */
import { userInfo } from "node:os";
import { join } from "node:path";
import { machineFile } from "../../ask/lib/local.ts";
import { queueCredentialRequest } from "../../dispatch/lib/credential-state.ts";
import { writeOutsideQuotaReport } from "../../dispatch/lib/outside-quota.ts";
import { stateRoot } from "../../dispatch/receipts.ts";
import { statePath } from "../../dispatch/lib/state.ts";
import { swallow } from "../../shared/errors.ts";
import { ok } from "../../shared/outcome.ts";
import { currentIso, isoFromMs, parseMs } from "../../shared/time.ts";
import { NEXT_TICK, type Planned, refused } from "./plan.ts";

function localAccountContext(
  name: string,
  as: string | undefined,
  providerOnly: boolean,
): import("../../shared/outcome.ts").Outcome<
  {
    account: import("../../dispatch/lib/machine-config.ts").MachineAccount;
    login: string;
  },
  "refused"
> {
  const machine = machineFile();
  if (!machine.ok) return refused(machine.failure.reason);
  const account = machine.value?.accounts.find(
    (entry) =>
      entry.name === name && (!providerOnly || entry.provider !== undefined),
  );
  if (account === undefined)
    return refused(
      providerOnly
        ? `no provider account named ${name} in the local dispatch file`
        : `no account named ${name} in the local dispatch file`,
    );
  const login = userInfo().username;
  if (as !== undefined && as !== login)
    return refused(`--as ${as}: the local operating system user is ${login}`);
  return ok({ account, login });
}

export function planAccountRequest(
  name: string,
  action: "retest" | "clear",
  as: string | undefined,
): Planned {
  const ctx = localAccountContext(name, as, true);
  if (!ctx.ok) return ctx;
  const { account, login } = ctx.value;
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

export interface QuotaFailureInput {
  consumer: string;
  window: string | null;
  resetAt: string | null;
  reason: string;
}

/** Plan an outside consumer's quota-failure report for any locally configured account. */
export function planAccountQuotaFailure(
  name: string,
  input: QuotaFailureInput,
  as: string | undefined,
): Planned {
  const ctx = localAccountContext(name, as, false);
  if (!ctx.ok) return ctx;
  const { account, login } = ctx.value;
  const resetAt =
    input.resetAt === null ? null : isoFromMs(parseMs(input.resetAt));
  const where = join(stateRoot(), "outside-quota", account.name);
  return ok({
    address: `account@host#${name}`,
    repo: "host",
    verb: "quota-failure",
    writesAs: `${login}, the local operating system user`,
    record: `an outside-consumer quota-failure report from ${input.consumer}${input.window === null ? "" : ` (${input.window})`}${resetAt === null ? " (using wall_backoff)" : `, resets ${resetAt}`}`,
    where,
    reader: NEXT_TICK,
    tick: null,
    undo: "remove the report file under outside-quota/ or wait until the reset time passes",
    notice: null,
    write: async () => {
      try {
        const path = writeOutsideQuotaReport({
          account: account.name,
          vendor: account.vendor,
          configDir: account.configDir,
          consumer: input.consumer,
          window: input.window,
          resetAt,
          reportedAt: currentIso(),
          reason: input.reason,
        });
        return ok(path);
      } catch (error) {
        swallow(error, "the outside-consumer quota report could not be saved");
        return refused(
          "the outside-consumer quota report could not be saved in the dispatcher's state",
        );
      }
    },
  });
}
