/**
 * A merged pull request's follow-up held back only by run tabs Jig itself
 * left open. A drive armed in a tab that parked for a person keeps its tab,
 * and a run killed before its end leaves its tab behind; once the pull
 * request is merged nothing is left in such a tab for anyone, but the
 * runtime counts its idle shell as a terminal whose agent it cannot report,
 * which holds the follow-up back (`holding.ts`).
 *
 * So before a follow-up starts or replays, `--apply` closes, in each joined
 * workspace whose terminals the runtime cannot report, the run tabs Jig
 * recorded there for that pull request (subject `pr:<n>`: its drive, a
 * dispatched run on it) and for the items that workspace is joined to
 * (`item:<key>`: its pickup), by the run-tab idle checks
 * (`shared/orca-tabs.ts`): only the recorded terminal, only while its
 * recorded shell is alive with no child process, nothing when the process
 * table does not read. Unlike `jig gc`'s collection, it waits for no idle
 * hours: the pull request is merged, so the run the tab belonged to is over.
 * It then reads the runtime again, and the follow-up starts only when that
 * read finds no terminal the runtime cannot report and no agent working. A
 * terminal Jig did not record, a recorded tab whose shell runs a command,
 * and an agent the runtime reports working hold the follow-up back, and the
 * person's need stays the answer for those, naming the tabs looked at and
 * what the fresh read found. The plan, which reads no process table, still
 * plans the need; `--apply` starts the follow-up in its place, and says
 * which tabs it closed in the follow-up's evidence and its launch's detail.
 */
import { prSubject } from "../../shared/orca-tabs.ts";
import { type Holding, holding, holdingAgain, liveAgents } from "./holding.ts";
import type { SessionsReport, TabsClosed, Workspace } from "./runtime/port.ts";
import { failureText } from "../../shared/failure-text.ts";
import type { Action, RepoReport } from "./types.ts";

/** The runtime's `closeIdleTabs`, bound to the time the tick has left. */
export type CloseTabs = (
  subjects: readonly string[],
  path: string,
) => Promise<TabsClosed>;

/** The holding of a pull request, and one line per run tab looked at on the way. */
export interface HoldingAfterTabs {
  sessions: SessionsReport | null;
  held: Holding;
  lines: string[];
  /** Whether the runtime was read again after a tab closed. */
  reread: boolean;
}

/**
 * Whether a running session holds `pr`, after closing the idle run tabs
 * recorded for it and its items in each joined workspace whose terminals the
 * runtime cannot report; read again only when a tab was closed. `observed`
 * is a listing already in hand, read in its place before any tab closes.
 */
export async function holdingAfterTabs(
  read: () => Promise<SessionsReport>,
  pr: number,
  close: CloseTabs | undefined,
  observed?: SessionsReport,
  settled?: (w: Workspace) => boolean,
): Promise<HoldingAfterTabs> {
  const joined = (w: Workspace): boolean => w.prs.includes(pr);
  const first =
    observed === undefined
      ? await holdingAgain(read, joined, settled)
      : { sessions: observed, held: holding(observed, joined, settled) };
  const { sessions, held } = first;
  if (
    close === undefined ||
    held.kind !== "unknown" ||
    held.workspace === undefined ||
    sessions === null ||
    !sessions.ok
  )
    return { ...first, lines: [], reread: false };
  let closed = 0;
  const lines: string[] = [];
  for (const w of sessions.workspaces.filter(
    (w) => joined(w) && w.unverifiableTerminals > 0 && settled?.(w) !== true,
  )) {
    // A workspace joined to other pull requests too holds items that need
    // not be this pull request's pickup: only a workspace joined to this
    // one alone ties its items' tabs to it.
    const subjects = [
      prSubject(pr),
      ...(w.prs.length === 1 ? w.items.map((key) => `item:${key}`) : []),
    ];
    try {
      const done = await close(subjects, w.path);
      closed += done.closed;
      lines.push(...done.lines.map((line) => `${line} in ${w.path}`));
    } catch (error) {
      lines.push(
        `the run tabs in ${w.path} were not closed: ${failureText(error)}`,
      );
    }
  }
  if (closed === 0) return { ...first, lines, reread: false };
  return {
    ...(await holdingAgain(read, joined, settled)),
    lines,
    reread: true,
  };
}

/** What a fresh read that still holds the follow-up back found. */
function heldNow(held: Holding): string {
  if (held.kind === "unknown") return held.reason;
  return held.kind === "running"
    ? `a session runs for it: ${liveAgents(held.workspaces)}`
    : "free";
}

/** What the follow-up's own context decides once a read finds it still held. */
export interface Release {
  /** Why the follow-up must stand down now (a hold label, a claim); `null` when nothing does. Read before any tab closes. */
  standsDown(pr: number): Promise<string | null>;
  /** The workspaces of `pr` whose unreportable terminals a person waived; absent when none is. */
  waived?(pr: number): ((w: Workspace) => boolean) | undefined;
  /** The need for the workspace a fresh read found holding the follow-up, built from that read. */
  need(launch: Action, workspace: string, reason: string): Action;
}

/**
 * Start in its need's place each follow-up the plan held back on a
 * workspace's unreportable terminals, once closing the idle run tabs its
 * pull request's earlier runs left leaves its workspaces free; a need still
 * held keeps its place, names the tabs looked at and what the read after
 * closing found, which also rebuilds the need's message. The runtime and the
 * follow-up's hold and claims are read afresh before a tab closes, never from
 * the plan's snapshot. Nothing is closed once `late` names why the tick has
 * no time left.
 */
export async function releaseHeldFollowups(
  report: RepoReport,
  read: () => Promise<SessionsReport>,
  close: CloseTabs | undefined,
  late: () => string | null,
  release: Release,
): Promise<void> {
  if (close === undefined) return;
  for (const [index, need] of report.actions.entries()) {
    const launch = need.heldLaunch;
    if (launch?.stage !== "followup") continue;
    if (late() !== null) return;
    const pr = Number(launch.target.replace(/\D/g, ""));
    if ((await release.standsDown(pr)) !== null) continue;
    const after = await holdingAfterTabs(
      read,
      pr,
      close,
      undefined,
      release.waived?.(pr),
    );
    if (
      after.lines.length === 0 &&
      after.held.kind !== "free" &&
      !rebuilds(after)
    )
      continue;
    report.actions[index] = settled(need, launch, after, release);
  }
}

/** Whether the fresh read names a workspace the plan's need may not have named. */
function rebuilds(after: HoldingAfterTabs): boolean {
  return after.held.kind === "unknown" && after.held.workspace !== undefined;
}

/** The need, or the follow-up in its place once the read after closing found its workspaces free. */
function settled(
  need: Action,
  launch: Action,
  after: HoldingAfterTabs,
  release: Release,
): Action {
  const runTabs = after.lines.join("; ");
  if (after.held.kind === "free")
    return { ...launch, evidence: { ...launch.evidence, runTabs } };
  const { heldLaunch: _started, ...kept } = need;
  const now = heldNow(after.held);
  // The fresh read, not the plan's, says what holds the follow-up now.
  const rebuilt =
    after.held.kind === "unknown" && after.held.workspace !== undefined
      ? release.need(launch, after.held.workspace, now)
      : null;
  if (!after.reread && rebuilt === null)
    return { ...kept, evidence: { ...need.evidence, runTabs } };
  if (rebuilt !== null)
    return {
      ...rebuilt,
      evidence: { ...rebuilt.evidence, runTabs, heldAfterTabs: now },
    };
  const { notice: _stale, ...bare } = kept;
  return {
    ...bare,
    reason: `${launch.reason}; but ${now}, so nothing is started now`,
    evidence: { ...need.evidence, runTabs, heldAfterTabs: now },
  };
}

/** A launch's detail with the run tabs looked at before it, when there were any. */
export function withRunTabs(detail: string, runTabs: unknown): string {
  return typeof runTabs === "string" && runTabs !== ""
    ? `${detail}; the run tabs its earlier runs left, before it: ${runTabs}`
    : detail;
}
