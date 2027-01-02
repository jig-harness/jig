// Scope: what `jig doctor` says of Jig's keys and withdrawals: whether the
// release in force still counts, and when this machine last heard of
// withdrawn releases. It asks the channel first, unless it is offline.
import type { DoctorCheck } from "../gc/last-run.ts";
import type { Installed } from "../installed.ts";
import type { Refusal } from "../refusal.ts";
import { now } from "../time.ts";
import type { Caller } from "../trusted-file.ts";
import { keyIdOf } from "./believe.ts";
import { checkWithdrawals } from "./check.ts";
import {
  contactWarning,
  countsProblem,
  type Known,
  readKnown,
} from "./seen.ts";

const COUNTS = "trust:release";
const CONTACT = "trust:channel";

/** Whether the release in force still counts, as far as this machine knows. */
function countsCheck(
  { record, manifest }: Installed,
  known: Known,
): DoctorCheck {
  const keyId = keyIdOf(record.trustedKey);
  const problem = keyId.ok
    ? countsProblem(known, {
        sequence: manifest.sequence,
        digest: record.manifest.digest,
        keyId: keyId.value,
      })
    : keyId;
  return problem === undefined
    ? {
        id: COUNTS,
        status: "pass",
        detail: `release ${manifest.sequence} is not withdrawn, and its key counts`,
      }
    : {
        id: COUNTS,
        status: "fail",
        detail: `${problem.reason.replace(/\.$/, "")}. It keeps working until it is replaced`,
        fix: "jig upgrade, or jig rollback when no newer release is there",
      };
}

/** Whether the channel answered now, or else how long ago it last did. */
function contactCheck(
  known: Known,
  failure: Refusal | undefined,
  offline: boolean,
): DoctorCheck {
  const { channel } = known.seen;
  const why = offline
    ? "not asked (--offline)"
    : failure === undefined
      ? undefined
      : `it did not answer as it should: ${failure.reason}`;
  const old = contactWarning(known, now());
  if (why === undefined)
    return {
      id: CONTACT,
      status: "pass",
      detail: `the channel ${channel} was read now: ${known.trust.changes.length} key changes, ${known.withdrawals.length} withdrawals`,
    };
  return {
    id: CONTACT,
    // An answer that is not believed may be an attack; no answer is none. A
    // short time without a network, asked for, is nothing to say.
    status:
      failure?.isOfAnother === true
        ? "fail"
        : old === undefined && offline
          ? "pass"
          : "warn",
    detail: `the channel ${channel}: ${why}${old === undefined ? "" : `; ${old}`}`,
  };
}

/** Both checks, or that this installation follows no channel. */
export async function trustChecks(
  installed: Installed,
  at: { readonly home: string; readonly caller: Caller },
  offline: boolean,
): Promise<readonly DoctorCheck[]> {
  const { record } = installed;
  const stored = readKnown(at.home, at.caller, record);
  if (!stored.ok)
    return [{ id: COUNTS, status: "fail", detail: stored.reason }];
  if (stored.value === undefined)
    return [
      {
        id: COUNTS,
        status: "skip",
        detail:
          "this installation follows no channel: it trusts the one key it was made with",
      },
    ];
  const asked = offline
    ? undefined
    : await checkWithdrawals(stored.value.seen.channel, { ...at, record });
  // Something may have been learnt although the channel was refused.
  const latest = asked?.ok ? asked : readKnown(at.home, at.caller, record);
  const known = (latest.ok ? latest.value : undefined) ?? stored.value;
  return [
    countsCheck(installed, known),
    contactCheck(
      known,
      asked === undefined || asked.ok ? undefined : asked,
      offline,
    ),
  ];
}
