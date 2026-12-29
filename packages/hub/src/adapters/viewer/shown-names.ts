// Scope: the work as somebody reads it who sees only the machines of a team.
// The accounts and runners of a machine have names only for people who see
// every machine, so such a reader learns that something waits or was refused,
// and never on which account or runner.
import { fleetScopeOn } from "../../core/viewer/access.ts";
import type { ViewerAccess } from "../../core/viewer/ports.ts";
import type { WorkItem } from "../../storage/index.ts";

type Attempt = NonNullable<WorkItem["attempt"]>;
type Offered = NonNullable<WorkItem["offeredTo"]>;

const HIDDEN = "[name not shown]";
/** The contract's limit on a text that a host gave of an attempt. */
const MAX_TEXT = 512;
const NO_AGENT = "None of its agents takes this work now.";
/** How a host begins to say that no runner fits, before it names any. */
const NOBODY_FITS =
  /^No agent is available for (?:(?:simple|standard|complex) )?(?:pickup|repair|review|followup)(?=\.$| because )/;

/** What a host says of an attempt, without the names its launches had. */
function nameless(text: string, launchNames: readonly string[]): string {
  const names = launchNames
    // An account's name may end in a space, which a host's text can lose.
    .map((name) => name.trim())
    .filter(Boolean)
    .toSorted((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!names.length) return text;
  const whole = new RegExp(
    `(?<![\\p{L}\\p{N}_-])(?:${names.join("|")})(?![\\p{L}\\p{N}_-])`,
    "giu",
  );
  return text
    .replace(whole, HIDDEN)
    .slice(0, Math.max(MAX_TEXT, text.length))
    .replace(/[\ud800-\udbff]$/, "");
}

function attemptWithoutNames(attempt: Attempt): Attempt {
  const {
    runnerChoice: _choice,
    launchNames = [],
    agentRun,
    ...rest
  } = attempt;
  const { account: _account, ...run } = agentRun ?? {};
  const { refusal, publicationRefusal, attemptDecline, followupSummary } = rest;
  return {
    ...rest,
    ...(agentRun ? { agentRun: run as typeof agentRun } : {}),
    // The Hub's own words name nobody.
    ...(refusal && refusal !== publicationRefusal
      ? { refusal: nameless(refusal, launchNames) }
      : {}),
    ...(attemptDecline
      ? { attemptDecline: nameless(attemptDecline, launchNames) }
      : {}),
    ...(followupSummary
      ? { followupSummary: nameless(followupSummary, launchNames) }
      : {}),
  };
}

/** A host may name any of its runners when it says why none fits, and the Hub
 * does not know them all. So only words known to name nobody are repeated. */
function offeredWithoutNames({ skipped, unplaced, ...rest }: Offered): Offered {
  const waits = new Map(
    skipped.map((one) => [
      "payerRefusal" in one ? "payer" : one.untilMs,
      { ...one, name: "an agent" },
    ]),
  );
  const nobodyFits = unplaced && NOBODY_FITS.exec(unplaced)?.[0];
  return {
    ...rest,
    skipped: [...waits.values()],
    ...(unplaced ? { unplaced: nobodyFits ? `${nobodyFits}.` : NO_AGENT } : {}),
  };
}

/** The work for this reader. Whoever is in no team gets it as it was read. */
export function withoutNames(
  work: WorkItem,
  access: ViewerAccess,
  repoId: string,
): WorkItem {
  if (fleetScopeOn(access, repoId) !== "team-scoped") return work;
  const { attempt, offeredTo } = work;
  return {
    ...work,
    ...(attempt ? { attempt: attemptWithoutNames(attempt) } : {}),
    ...(offeredTo ? { offeredTo: offeredWithoutNames(offeredTo) } : {}),
  };
}
