/**
 * A merged pull request's follow-up held back only by run tabs Jig itself
 * left open. A drive armed in a tab that parked for a person keeps its tab,
 * and a run killed before its end leaves its tab behind; once the pull
 * request is merged nothing is left in such a tab for anyone, but the
 * runtime counts its idle shell as a terminal whose agent it cannot report,
 * which holds the follow-up back (`holding.ts`).
 *
 * So before a follow-up starts or replays, `--apply` closes the run tabs
 * Jig recorded for that pull request (subject `pr:<n>`) in each joined
 * workspace whose terminals the runtime cannot report, by the run-tab idle
 * checks (`shared/orca-tabs.ts`): only the recorded terminal, only while its
 * recorded shell is alive with no child process, nothing when the process
 * table does not read. It then reads the runtime again, and the follow-up
 * starts only when that read finds no terminal the runtime cannot report
 * and no agent working. A terminal Jig did not record, a recorded tab whose
 * shell runs a command, and an agent the runtime reports working hold the
 * follow-up exactly as before: the person's need stays the answer for
 * those. The plan, which reads no process table, still plans the need;
 * `--apply` starts the follow-up in its place, and says which tabs it closed
 * in the follow-up's evidence and its launch's detail.
 */
import { prSubject } from "../../shared/orca-tabs.ts";
import { type Holding, holdingAgain } from "./holding.ts";
import type { SessionsReport, TabsClosed, Workspace } from "./runtime/port.ts";
import { failureText } from "./text.ts";
import type { RepoReport } from "./types.ts";

/** The runtime's `closeIdleTabs`, bound to the time the tick has left. */
export type CloseTabs = (subject: string, path: string) => Promise<TabsClosed>;

/** The holding of a pull request read afresh, and one line per run tab looked at on the way. */
export interface HoldingAfterTabs {
  sessions: SessionsReport | null;
  held: Holding;
  lines: string[];
}

/**
 * Whether a running session holds `pr`, read afresh, after closing the idle
 * run tabs recorded for it in each joined workspace whose terminals the
 * runtime cannot report; read once more only when a tab was closed.
 */
export async function holdingAfterTabs(
  read: () => Promise<SessionsReport>,
  pr: number,
  close: CloseTabs | undefined,
): Promise<HoldingAfterTabs> {
  const joined = (w: Workspace): boolean => w.prs.includes(pr);
  const first = await holdingAgain(read, joined);
  const { sessions, held } = first;
  if (
    close === undefined ||
    held.kind !== "unknown" ||
    held.workspace === undefined ||
    sessions === null ||
    !sessions.ok
  )
    return { ...first, lines: [] };
  const paths = sessions.workspaces
    .filter((w) => joined(w) && w.unverifiableTerminals > 0)
    .map((w) => w.path);
  let closed = 0;
  const lines: string[] = [];
  for (const path of paths) {
    try {
      const done = await close(prSubject(pr), path);
      closed += done.closed;
      lines.push(...done.lines.map((line) => `${line} in ${path}`));
    } catch (error) {
      lines.push(
        `the run tabs in ${path} were not closed: ${failureText(error)}`,
      );
    }
  }
  if (closed === 0) return { ...first, lines };
  return { ...(await holdingAgain(read, joined)), lines };
}

/**
 * Start in its need's place each follow-up the plan held back on a
 * workspace's unreportable terminals, once closing the pull request's idle
 * run tabs leaves its workspaces free; a need still held keeps its place
 * and names the tabs looked at. Nothing is closed once `late` names why the
 * tick has no time left.
 */
export async function releaseHeldFollowups(
  report: RepoReport,
  read: () => Promise<SessionsReport>,
  close: CloseTabs | undefined,
  late: () => string | null,
): Promise<void> {
  if (close === undefined) return;
  for (const [index, need] of report.actions.entries()) {
    const launch = need.heldLaunch;
    if (launch?.stage !== "followup") continue;
    if (late() !== null) return;
    const pr = Number(launch.target.replace(/\D/g, ""));
    const after = await holdingAfterTabs(read, pr, close);
    if (after.lines.length === 0) continue;
    const runTabs = after.lines.join("; ");
    report.actions[index] =
      after.held.kind === "free"
        ? { ...launch, evidence: { ...launch.evidence, runTabs } }
        : { ...need, evidence: { ...need.evidence, runTabs } };
  }
}

/** A launch's detail with the run tabs looked at before it, when there were any. */
export function withRunTabs(detail: string, runTabs: unknown): string {
  return typeof runTabs === "string" && runTabs !== ""
    ? `${detail}; the run tabs its earlier runs left, before it: ${runTabs}`
    : detail;
}
