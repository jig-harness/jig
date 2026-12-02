/** The steward proposes a settlement. The tick checks ownership and reads the evidence it acts on. */
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import {
  readClaimMarker,
  readClaimOutcome,
} from "../../skills/do-item/scripts/lib/claim-marker.ts";
import { claimSettingsOf } from "../../skills/do-item/scripts/lib/claim-settings.ts";
import {
  bodyLinker,
  hasPullAssociation,
} from "../../skills/do-item/scripts/lib/linked-pr.ts";
import type {
  CanonicalState,
  CommentFact,
  Issue,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { parseTrackerLabels } from "../../shared/tracker-labels.ts";
import { timeLeftMs, type ApplyState } from "./actions/launch.ts";
import { pickupClaimed } from "./actions/pickup-hold.ts";
import { boundedGit } from "./bounded-git.ts";
import { ghJson } from "./forge.ts";
import { holding } from "./holding.ts";
import { holdsItem, pickupItems } from "./launch-pickups.ts";
import type { ReadRecord } from "./launches.ts";
import { hasEnded } from "./log.ts";
import { personPickupHolds } from "./person-pickup-holds.ts";
import { readPickupTree } from "./pickup-tree.ts";
import { readFailureOf } from "./read-failures.ts";
import type { SessionsReport } from "./runtime/port.ts";
import { heldTo, type TickBound } from "./sources/bounded.ts";
import { releaseRecord, startState } from "./station-ports.ts";
import { needFacts } from "./steward-backlog.ts";
import {
  takeStewardRecord,
  stewardRecords,
  replaceStewardEffect,
  type KeptStewardRecord,
  type StewardDigest,
  type StewardRecord,
} from "./steward.ts";
import { failureText } from "./text.ts";
import { readSessions, type RepoObservation } from "./tick-observe.ts";
import { lowBudget } from "./tick-reads.ts";
import type { Action } from "./types.ts";
import { workLinks } from "./work-links.ts";
type Settle = Extract<StewardRecord, { kind: "settle" }>;
type Rejected = "refused" | "merged" | "unreadable";
type Checked<T> = Outcome<T, Rejected>;
const refuse = (why: string) => failed("refused", why);
const NEED = "settle-need:";
const PENDING = "settle-comment:";
const MOVING = "settle-moving:";
const WORKFLOW_CONFLICT =
  "the tracker item carries conflicting workflow labels";
export function replaySettle(kept: KeptStewardRecord): boolean {
  return (
    kept.value.kind === "settle" &&
    (kept.effect?.startsWith(NEED) === true ||
      kept.effect?.startsWith(PENDING) === true ||
      kept.effect?.startsWith(MOVING) === true)
  );
}
const normalize = (value: string | null | undefined) =>
  value?.trim().toLowerCase();
interface Move {
  to: CanonicalState;
  checks: string;
  association?: string;
  release?: string[];
}
interface SettleReaders {
  forge: typeof ghJson;
  tree: typeof readPickupTree;
  sessions: typeof readSessions;
  branch: typeof boundedGit;
}
const readers: SettleReaders = {
  forge: ghJson,
  tree: readPickupTree,
  sessions: readSessions,
  branch: boundedGit,
};
function repoOf(p: unknown): string | undefined {
  return isRecord(p) && isRecord(p.repo) && typeof p.repo.full_name === "string"
    ? normalize(p.repo.full_name)
    : undefined;
}
type Link = Extract<Settle, { action: "link" }>;
function readForge(o: RepoObservation, bound: TickBound, read: SettleReaders) {
  const { repo } = o.opened;
  return (path: string, what: string) =>
    heldTo(
      () =>
        read.forge(
          ["api", `repos/${repo.slug}/${path}`],
          what,
          repo.path,
          Math.max(1, Math.ceil((bound.deadline - currentMs()) / 1000)),
          repo.slug,
        ),
      bound,
    );
}
function checkedPull(
  pr: unknown,
  number: number,
  slug: string,
  url: string,
): Checked<Record<string, unknown>> {
  if (!isRecord(pr) || pr.number !== number || repoOf(pr.base) !== slug)
    return refuse(`PR #${number} did not read in the settlement's repository`);
  if (pr.merged === true)
    return failed("merged", `PR #${number} (${url}) has already merged`);
  if (pr.merged !== false || pr.state !== "open" || repoOf(pr.head) !== slug)
    return refuse(`PR #${number} is not open from the same repository`);
  return ok(pr);
}
function hasIssueLink(
  o: RepoObservation,
  record: Link,
  body: unknown,
): boolean {
  const { keys, issueRepository } = o.tracked;
  if (keys === null || typeof body !== "string") return false;
  const policy = o.opened.values.pull_requests;
  const verb = (isRecord(policy) ? policy.issue_link : undefined) ?? "closes";
  if (verb !== "closes" && verb !== "refs") return false;
  return bodyLinker(record.target, {
    repository: o.opened.repo.slug,
    keySource: keys.source,
    trackerRepository: issueRepository ?? undefined,
    verb,
  })(body);
}
async function trustedAuthor(
  user: unknown,
  pr: string,
  authors: readonly string[],
  forge: ReturnType<typeof readForge>,
): Promise<Checked<null>> {
  if (!isRecord(user) || typeof user.login !== "string" || user.login === "")
    return refuse(`${pr}'s author could not be read`);
  const author = user.login;
  if (authors.some((login) => normalize(login) === normalize(author)))
    return ok(null);
  const permission = await forge(
    `collaborators/${encodeURIComponent(author)}/permission`,
    "the settlement pull request author's permission",
  );
  if (!permission.ok) {
    return readFailureOf(permission.failure)?.class === "not-found"
      ? refuse(`${pr}'s author could not be verified as a repository writer`)
      : failed(
          "unreadable",
          `${pr}'s author could not be verified as trusted: ${permission.failure.reason}`,
        );
  }
  const value = isRecord(permission.value) ? permission.value.permission : null;
  return typeof value === "string" &&
    ["admin", "maintain", "write"].includes(value)
    ? ok(null)
    : refuse(`${pr}'s author is not trusted to write to the repository`);
}
async function link(
  o: RepoObservation,
  record: Link,
  bound: TickBound,
  read: SettleReaders,
): Promise<Checked<Move>> {
  if (o.forgeBudget !== undefined && lowBudget(o.forgeBudget))
    return failed(
      "unreadable",
      "the forge budget is too low to check the pull request",
    );
  const number = Number(record.pr.slice("PR #".length));
  if (!Number.isSafeInteger(number) || number < 1)
    return refuse("the pull request number is outside the forge's range");
  if (o.held.has(number)) return refuse(`${record.pr} is held by a person`);
  const forge = readForge(o, bound, read);
  const answer = await forge(`pulls/${number}`, "the settlement pull request");
  if (!answer.ok) return answer;
  const slug = o.opened.repo.slug;
  const url = `https://github.com/${slug}/pull/${number}`;
  const pr = checkedPull(answer.value, number, slug.toLowerCase(), url);
  if (!pr.ok) return pr;
  if (!hasIssueLink(o, record, pr.value.body))
    return refuse(
      `${record.pr} does not link ${record.target} in the configured issue-link form`,
    );
  const trusted = await trustedAuthor(
    pr.value.user,
    record.pr,
    o.opened.section.adopt.authors ?? [],
    forge,
  );
  if (!trusted.ok) return trusted;
  return ok({
    to: "pr_open",
    checks: `${record.pr} (${url}) was open from the same repository, was opened by a trusted author and carried the configured issue link.`,
    association: url,
  });
}
function releaseLinkFault(o: RepoObservation, key: string): string | null {
  const { linkTexts, openReadable } = o.forge;
  const { keys, branchPattern } = o.join;
  if (!openReadable || linkTexts === undefined || keys === null)
    return "the open pull requests and their issue links did not read in full";
  const links = workLinks(linkTexts, {
    keys,
    branchPattern,
    repository: o.opened.repo.slug,
    issueRepository: o.tracked.issueRepository,
  });
  const prs = links.prsOf(key);
  if (prs === null)
    return `whether an open pull request carries ${key} is unknown`;
  const referenced = linkTexts.find((pr) =>
    bodyLinker(key, {
      repository: o.opened.repo.slug,
      keySource: keys.source,
      trackerRepository: o.tracked.issueRepository ?? undefined,
    })(pr.body),
  );
  const number = prs[0]?.number ?? referenced?.number;
  return number === undefined
    ? null
    : `open pull request #${number} carries ${key}`;
}
function latestClaimMarker(comments: readonly CommentFact[], issue: Issue) {
  const author = normalize(issue.assignee);
  if (!author) return null;
  const ownHost = localWriter("tracker").host;
  const eligible = comments.filter(
    (c) => c.trusted && normalize(c.author?.name) === author,
  );
  for (const comment of eligible.toReversed()) {
    const marker = readClaimMarker(comment.body);
    if (marker?.attempt === undefined || normalize(marker.claimant) !== author)
      continue;
    const outcome = eligible
      .map((c) => readClaimOutcome(c.body))
      .findLast((o) => o?.attempt === marker.attempt);
    if (outcome?.outcome !== "claimed") continue;
    const local =
      readClaimMarker(comment.body, ownHost) !== null &&
      eligible.some((c) => {
        const kept = readClaimOutcome(c.body, ownHost);
        return (
          kept !== null &&
          kept.attempt === marker.attempt &&
          kept.outcome === "claimed"
        );
      });
    return {
      local,
      branch: marker.branch === "HEAD" ? null : marker.branch,
      at: parseMs(comment.createdAt),
      endedAt: parseMs(outcome.at),
    };
  }
  return null;
}
function claimLaunches(
  state: ApplyState,
  o: RepoObservation,
  key: string,
): ReadRecord[] {
  return state.records.filter(
    ({ record }) =>
      record.repo === o.opened.repo.slug &&
      record.action === "pickup" &&
      pickupItems(record).includes(key) &&
      holdsItem(record, key),
  );
}
function cleanTrees(
  paths: Set<string>,
  bound: TickBound,
  read: SettleReaders,
): string | null {
  if (paths.size === 0) return "the claim's working tree could not be found";
  for (const path of paths) {
    // A settlement releases a claim, so unlike ordinary relaunch recovery it
    // must account for untracked work too.
    const tree = read.tree(path, bound.deadline, true);
    if (tree.kind === "unread")
      return `the claim's tree did not read: ${tree.why}`;
    if (tree.unpushed > 0) return "the claim's tree has unpushed commits";
    if (tree.uncommitted > 0) return "the claim's tree has uncommitted changes";
  }
  return null;
}
function releaseDestination(
  o: RepoObservation,
  tracker: Tracker,
  issue: Issue,
): CanonicalState | null {
  const to = startState(o.opened.section);
  const allowed = claimSettingsOf(o.opened.values).claimFrom;
  return to !== null &&
    ["todo", "backlog", "triage"].includes(to) &&
    tracker.stateName(to, issue.nativeType) &&
    (allowed === null || allowed.includes(to))
    ? to
    : null;
}
function launchAttests(
  latest: ReadRecord | undefined,
  issue: Issue,
  identity: string | null,
  updatedAt: number,
): boolean {
  const assignee = normalize(issue.assignee);
  return (
    latest?.state.kind === "ended" &&
    assignee !== undefined &&
    pickupClaimed(latest.record, issue.identifier) &&
    normalize(latest.record.servedPerson ?? identity) === assignee &&
    updatedAt >= parseMs(latest.record.createdAt) &&
    updatedAt <= parseMs(latest.state.exit.at)
  );
}
function claimBranch(
  o: RepoObservation,
  issue: Issue,
  launches: ReadRecord[],
  comments: CommentFact[],
): Checked<string | null> {
  const latest = launches.toSorted((a, b) =>
    b.record.createdAt.localeCompare(a.record.createdAt),
  )[0];
  const marker = latestClaimMarker(comments, issue);
  const updatedAt =
    issue.updatedAt === undefined ? Number.NaN : parseMs(issue.updatedAt);
  if (
    marker !== null &&
    !marker.local &&
    (latest === undefined || marker.at >= parseMs(latest.record.createdAt))
  )
    return refuse("a more recent claim marker names another host");
  if (
    latest !== undefined &&
    launchAttests(latest, issue, o.opened.section.identity, updatedAt)
  )
    return ok(latest.record.workspace?.branch ?? null);
  if (
    marker?.local === true &&
    marker.branch !== null &&
    updatedAt >= marker.at &&
    updatedAt <= marker.endedAt
  )
    return ok(marker.branch);
  return refuse(
    "the current claim could not be tied to a launch or marker from this host",
  );
}
function checkClaimBranch(
  paths: ReadonlySet<string>,
  branch: string,
  bound: TickBound,
  read: SettleReaders,
): Checked<null> {
  let failure: string | undefined;
  for (const path of paths) {
    const current = read.branch(
      path,
      ["branch", "--show-current"],
      bound.deadline,
    );
    if (!current.ok) failure ??= current.why;
    else if (current.stdout.trim() === branch) return ok(null);
  }
  return failure === undefined
    ? refuse("the recorded claim branch is not checked out")
    : failed("unreadable", `the claim branch did not read: ${failure}`);
}
function safeTrees(
  sessions: Extract<SessionsReport, { ok: true }>,
  launches: ReadRecord[],
  key: string,
  branch: string | null,
  bound: TickBound,
  read: SettleReaders,
): Checked<null> {
  const paths = new Set(
    launches.flatMap(({ record }) =>
      record.workspace === null ? [] : [record.workspace.path],
    ),
  );
  for (const workspace of sessions.workspaces) {
    if (workspace.items.includes(key) || workspace.branch === branch)
      paths.add(workspace.path);
  }
  const held = holding(sessions, (workspace) => paths.has(workspace.path));
  if (held.kind !== "free")
    return refuse("a session holds the claim's work or could not be ruled out");
  if (branch !== null) {
    const checked = checkClaimBranch(paths, branch, bound, read);
    if (!checked.ok) return checked;
  }
  const treeFault = cleanTrees(paths, bound, read);
  if (treeFault !== null) return refuse(treeFault);
  return ok(null);
}
async function release(
  state: ApplyState,
  o: RepoObservation,
  digest: StewardDigest,
  tracker: Tracker,
  issue: Issue,
  sessions: Extract<SessionsReport, { ok: true }>,
  bound: TickBound,
  read: SettleReaders,
): Promise<Checked<Move>> {
  const to = releaseDestination(o, tracker, issue);
  if (to === null)
    return refuse("the repository does not name a usable pickup start state");
  const noPr = releaseLinkFault(o, issue.identifier);
  if (noPr !== null) return refuse(noPr);
  // The digest retains a target-specific forge search. The ordinary open-PR
  // listing cannot see a handoff PR that was not linked by its body.
  const retained = digest.targets?.find(
    (target) => target.target === issue.identifier,
  )?.pullRequests;
  if (retained === undefined || !retained.ok)
    return refuse("the item's retained pull-request evidence did not read");
  const retainedOpen = retained.value.find((pr) => pr.state === "OPEN");
  if (retainedOpen !== undefined)
    return refuse(
      `open pull request #${retainedOpen.number} carries ${issue.identifier}`,
    );
  const launches = claimLaunches(state, o, issue.identifier);
  if (launches.some((launch) => !hasEnded(launch)))
    return refuse("a pickup launch still holds the claim");
  const { comments } = await heldTo(
    (signal) => tracker.issueComments(issue.identifier, signal),
    bound,
  );
  const associated = o.forge.linkTexts?.find((pr) =>
    comments.some(
      (c) =>
        (c.trusted || c.self === true) &&
        hasPullAssociation(c.body, o.opened.repo.slug, pr.number),
    ),
  );
  if (associated !== undefined)
    return refuse(
      `open pull request #${associated.number} carries ${issue.identifier}`,
    );
  const branch = claimBranch(o, issue, launches, comments);
  if (!branch.ok) return branch;
  const clean = safeTrees(
    sessions,
    launches,
    issue.identifier,
    branch.value,
    bound,
    read,
  );
  if (!clean.ok) return clean;
  return ok({
    to,
    checks:
      "The claim came from this host. No session held its work, no open pull request carried it, and its tree held no unpushed commit or uncommitted changes.",
    release: launches
      .filter(({ state }) => state.kind === "ended")
      .map(({ record }) => record.id),
  });
}
function stall(actions: readonly Action[], target: string): Action | undefined {
  return actions.find(
    (a) => a.stage === "notify" && a.cause === "stalled" && a.target === target,
  );
}
function projectNeed(action: Action, reason: string): void {
  action.evidence.settleNeed = reason;
  if (!action.reason.includes(reason))
    action.reason += ` Settlement needs a person. ${reason}`;
}
function matchesStall(
  o: RepoObservation,
  digest: StewardDigest,
  key: string,
): Action | undefined {
  const current = stall(o.opened.report.actions, key);
  return current !== undefined &&
    digest.backlog?.some(
      (member) =>
        member.kind === "stalled" &&
        member.target === key &&
        member.facts === needFacts(current),
    )
    ? current
    : undefined;
}
function report(o: RepoObservation, record: Settle, reason: string): void {
  o.opened.report.unplaced.push({
    record: "tracker",
    target: record.target,
    reason: `Steward settle ${record.action}: ${reason}`,
  });
}
function policyFault(
  state: ApplyState,
  o: RepoObservation,
  record: Settle,
): string | null {
  const action =
    record.action === "link"
      ? `Linking it to ${record.pr}`
      : "Releasing its claim";
  if (state.machine.steward?.remit?.includes("settle") !== true)
    return `${action} needs a person because settlement is outside the host's steward remit.`;
  const autonomy = o.opened.values.autonomy;
  const ceiling = isRecord(autonomy) ? autonomy.max_level : undefined;
  return ceiling === "unattended" || ceiling === "wide"
    ? null
    : `${action} requires a person under the repository's autonomy ceiling.`;
}
function comment(
  move: Move,
  record: Settle,
  from: string,
  to: string,
  marker: string,
): string {
  return [
    `The dispatcher applied the steward's settle ${record.action} record and moved this item to ${to}. ${move.checks}`,
    move.association === undefined
      ? `To reverse the state change, move this item back to ${from}.`
      : `To reverse the settlement, delete this comment and move the item back to ${from}.`,
    "",
    marker,
    ...(move.association === undefined
      ? []
      : [`<!-- do-item-pr: ${move.association} -->`]),
  ].join("\n");
}
function itemHold(
  state: ApplyState,
  o: RepoObservation,
  issue: Issue,
  target: string,
): Checked<null> {
  const holds = personPickupHolds(o.opened.repo.slug, state.root);
  if (!holds.ok) return failed("unreadable", holds.failure.reason);
  if (
    holds.value.some((hold) =>
      [target, issue.parent?.identifier].includes(hold.item),
    )
  )
    return refuse("a person placed a hold on the item or its parent");
  const labels = parseTrackerLabels(o.opened.values);
  if (
    issue.labels.some((label) =>
      [labels.hitl, labels.manualOps].some(
        (hold) => normalize(hold) === normalize(label),
      ),
    )
  )
    return refuse("the item is held for a person");
  return ok(null);
}
function validClaim(
  o: RepoObservation,
  tracker: Tracker,
  issue: Issue | null,
  target: string,
): issue is Issue {
  const observed = o.tracked.claimed?.find((i) => i.key === target);
  return (
    observed !== undefined &&
    issue !== null &&
    issue.state.type === "started" &&
    normalize(issue.state.name) ===
      normalize(tracker.stateName("in_progress", issue.nativeType)) &&
    normalize(issue.state.name) === normalize(observed.state) &&
    (observed.updatedAt === undefined || issue.updatedAt === observed.updatedAt)
  );
}
function sameIssue(issue: Issue, fresh: Issue | null): boolean {
  return (
    fresh !== null &&
    fresh.state.name === issue.state.name &&
    fresh.state.type === issue.state.type &&
    fresh.assignee === issue.assignee &&
    fresh.nativeType === issue.nativeType &&
    fresh.updatedAt === issue.updatedAt &&
    JSON.stringify([...fresh.labels].sort()) ===
      JSON.stringify([...issue.labels].sort())
  );
}
interface CheckedMove {
  move: Move;
  issue: Issue;
  to: string;
}
type ReadableSessions = Extract<SessionsReport, { ok: true }>;
async function checkedClaim(
  state: ApplyState,
  o: RepoObservation,
  tracker: Tracker,
  target: string,
  bound: TickBound,
): Promise<Checked<Issue>> {
  const issue = await heldTo(() => tracker.getIssue(target), bound);
  if (issue?.conflictingWorkflowLabels) return refuse(WORKFLOW_CONFLICT);
  if (!validClaim(o, tracker, issue, target))
    return refuse("the item's claimed state changed or could not be verified");
  const held = itemHold(state, o, issue, target);
  return held.ok ? ok(issue) : held;
}
async function freeSessions(
  state: ApplyState,
  o: RepoObservation,
  target: string,
  bound: TickBound,
  read: SettleReaders,
  reason: string,
): Promise<Checked<ReadableSessions>> {
  const sessions = await read.sessions(
    state.runtime,
    o.opened.repo,
    o.join,
    undefined,
    bound,
  );
  if (!sessions.ok)
    return failed("unreadable", sessions.reason, sessions.failure);
  return holding(sessions, (w) => w.items.includes(target)).kind === "free"
    ? ok(sessions)
    : refuse(reason);
}
async function checkedMove(
  state: ApplyState,
  o: RepoObservation,
  digest: StewardDigest,
  record: Settle,
  tracker: Tracker,
  bound: TickBound,
  read: SettleReaders,
): Promise<Checked<CheckedMove>> {
  const issue = await checkedClaim(state, o, tracker, record.target, bound);
  if (!issue.ok) return issue;
  const sessions = await freeSessions(
    state,
    o,
    record.target,
    bound,
    read,
    "a session holds the work or could not be ruled out",
  );
  if (!sessions.ok) return sessions;
  const move =
    record.action === "link"
      ? await link(o, record, bound, read)
      : await release(
          state,
          o,
          digest,
          tracker,
          { ...issue.value, identifier: record.target },
          sessions.value,
          bound,
          read,
        );
  if (!move.ok) return move;
  const to = tracker.stateName(move.value.to, issue.value.nativeType);
  if (
    !to ||
    normalize(to) === normalize(issue.value.state.name) ||
    normalize(to) ===
      normalize(tracker.stateName("done", issue.value.nativeType))
  )
    return refuse(
      "the workflow does not name a distinct destination for the settlement",
    );
  // The forge and tree checks may have taken time. Check the item again
  // before the write, including the assignee and update that identify its claim.
  const fresh = await checkedClaim(state, o, tracker, record.target, bound);
  if (!fresh.ok) return fresh;
  if (!sameIssue(issue.value, fresh.value))
    return refuse("the item changed while the tick checked the settlement");
  const freshSessions = await freeSessions(
    state,
    o,
    record.target,
    bound,
    read,
    "a session started while the tick checked the settlement",
  );
  if (!freshSessions.ok) return freshSessions;
  return ok({ move: move.value, issue: issue.value, to });
}
interface Settlement {
  state: ApplyState;
  observation: RepoObservation;
  kept: KeptStewardRecord;
  record: Settle;
  tracker: Tracker;
  bound: TickBound;
}
function competingMove({
  state,
  observation,
  kept,
  record,
}: Settlement): boolean {
  const { slug } = observation.opened.repo;
  return stewardRecords(slug, state.root).some(
    (other) =>
      other.id !== kept.id &&
      other.value.kind === "settle" &&
      other.value.target === record.target &&
      (other.effect?.startsWith(MOVING) || other.effect?.startsWith(PENDING)),
  );
}
async function applyMove(
  context: Settlement,
  action: Action,
  digest: StewardDigest,
  read: SettleReaders,
): Promise<void> {
  const { state, observation: o, kept, record, tracker, bound } = context;
  if (competingMove(context)) return;
  const { actions, prOpenMoves } = o.opened.report;
  if (
    actions.some((a) => a.target === record.target && a.stage === "pickup") ||
    prOpenMoves?.some((move) => move.target === record.target)
  ) {
    report(
      o,
      record,
      "another pickup or tracker move is already planned for the item",
    );
    return;
  }
  let checked: Awaited<ReturnType<typeof checkedMove>>;
  try {
    checked = await checkedMove(state, o, digest, record, tracker, bound, read);
  } catch (error) {
    checked = failed("unreadable", failureText(error));
  }
  if (!checked.ok) {
    const { code, reason } = checked.failure;
    if (code === "merged") {
      if (takeStewardRecord(kept.id, NEED + reason, state.root))
        projectNeed(action, reason);
    } else if (code === "refused") {
      takeStewardRecord(kept.id, "refused", state.root);
    }
    report(o, record, reason);
    return;
  }
  await sendMove(context, action, checked.value);
}
async function sendMove(
  { state, observation: o, kept, record, tracker, bound }: Settlement,
  action: Action,
  { move, issue, to }: CheckedMove,
): Promise<void> {
  const { actions } = o.opened.report;
  const pending =
    PENDING +
    JSON.stringify({
      text: comment(move, record, issue.state.name, to, settleMarker(kept)),
      releases: move.release ?? [],
    });
  const moving =
    MOVING +
    JSON.stringify({
      from: issue.state.name,
      to,
      assignee: issue.assignee,
      updatedAt: issue.updatedAt ?? null,
      pending,
    });
  if (bound.signal.aborted || !takeStewardRecord(kept.id, moving, state.root))
    return;
  try {
    await tracker.transition(record.target, move.to, bound.signal);
  } catch (error) {
    report(
      o,
      record,
      `the state move's outcome is pending: ${failureText(error)}`,
    );
    return;
  }
  replaceStewardEffect(kept.id, moving, pending, state.root);
  actions.splice(actions.indexOf(action), 1);
  await finishPending(state, o, tracker, kept, record, pending, bound, false);
}
function policyNeedsPerson(
  state: ApplyState,
  o: RepoObservation,
  kept: KeptStewardRecord,
  record: Settle,
  action: Action,
): boolean {
  if (kept.effect?.startsWith(NEED)) {
    projectNeed(action, kept.effect.slice(NEED.length));
    return true;
  }
  const policy = policyFault(state, o, record);
  if (policy === null) return false;
  if (takeStewardRecord(kept.id, NEED + policy, state.root))
    projectNeed(action, policy);
  return true;
}
async function reconcile({
  state,
  observation: o,
  kept,
  record,
  tracker,
  bound,
}: Settlement): Promise<boolean> {
  const effect = kept.effect ?? "";
  if (effect.startsWith(PENDING)) {
    await finishPending(state, o, tracker, kept, record, effect, bound, true);
    return false;
  }
  if (effect.startsWith(MOVING))
    return reconcileMove(state, o, tracker, kept, record, effect, bound);
  return true;
}
/** Apply a prior proposal once. Re-project the tick's own framing while that stall stands. */
export async function applyStewardSettle(
  state: ApplyState,
  o: RepoObservation,
  kept: KeptStewardRecord,
  record: Settle,
  digest: StewardDigest,
  read: SettleReaders = readers,
): Promise<void> {
  const tracker = o.tracked.tracker;
  const left = Math.min(60_000, timeLeftMs(state) ?? 60_000);
  const bound: TickBound = {
    deadline: currentMs() + left,
    signal: AbortSignal.timeout(Math.max(0, left)),
  };
  const context =
    tracker === null || left < 1
      ? null
      : {
          state,
          observation: o,
          kept,
          record,
          tracker,
          bound,
        };
  if (context !== null && !(await reconcile(context))) return;
  const action = matchesStall(o, digest, record.target);
  if (action === undefined || policyNeedsPerson(state, o, kept, record, action))
    return;
  if (context !== null) await applyMove(context, action, digest, read);
}
/** A move attempted before the tick stopped. Retry only from the same
 * unchanged claim, with the full guards. If the tracker confirms the
 * destination, finish the previous move's audit and local bookkeeping. */
async function reconcileMove(
  state: ApplyState,
  o: RepoObservation,
  tracker: Tracker,
  kept: KeptStewardRecord,
  record: Settle,
  effect: string,
  bound: TickBound,
): Promise<boolean> {
  try {
    const move: unknown = JSON.parse(effect.slice(MOVING.length));
    if (
      !isRecord(move) ||
      typeof move.from !== "string" ||
      typeof move.to !== "string" ||
      typeof move.pending !== "string" ||
      !move.pending.startsWith(PENDING)
    ) {
      report(o, record, "the pending settlement did not read");
      return false;
    }
    const issue = await heldTo(() => tracker.getIssue(record.target), bound);
    if (issue === null) {
      report(
        o,
        record,
        "the tracker item did not read while confirming its pending move",
      );
      return false;
    }
    if (issue.conflictingWorkflowLabels) {
      report(
        o,
        record,
        `${WORKFLOW_CONFLICT}; the settlement's move is still pending`,
      );
      return false;
    }
    if (
      issue.state.name === move.from &&
      issue.assignee === move.assignee &&
      (issue.updatedAt ?? null) === move.updatedAt
    )
      return replaceStewardEffect(kept.id, effect, null, state.root);
    if (issue.state.name === move.to && issue.assignee === move.assignee) {
      report(
        o,
        record,
        "the item reached the destination but the tick cannot prove its pending move caused it",
      );
      return false;
    }
    replaceStewardEffect(kept.id, effect, "refused", state.root);
    report(
      o,
      record,
      "the item changed during the pending move; the tick could not confirm the settlement",
    );
  } catch (error) {
    report(
      o,
      record,
      `the state move's outcome is pending: ${failureText(error)}`,
    );
  }
  return false;
}
function settleMarker(kept: KeptStewardRecord): string {
  return `<!-- jig-steward-settle: ${kept.run}/${kept.id} -->`;
}
async function finishPending(
  state: ApplyState,
  o: RepoObservation,
  tracker: Tracker,
  kept: KeptStewardRecord,
  record: Settle,
  effect: string,
  bound: TickBound,
  replay: boolean,
): Promise<void> {
  try {
    const pending: unknown = JSON.parse(effect.slice(PENDING.length));
    if (
      !isRecord(pending) ||
      typeof pending.text !== "string" ||
      !pending.text.includes(settleMarker(kept)) ||
      !Array.isArray(pending.releases) ||
      !pending.releases.every((id) => typeof id === "string")
    ) {
      report(o, record, "the pending settlement audit did not read");
      return;
    }
    const already = replay
      ? (
          await heldTo(
            (signal) => tracker.issueComments(record.target, signal),
            bound,
          )
        ).comments.some(
          (c) => (c.self === true || c.trusted) && c.body === pending.text,
        )
      : false;
    if (!already)
      await tracker.postComment(record.target, pending.text, bound.signal);
    for (const id of pending.releases) {
      const fault = releaseRecord(
        {
          repo: o.opened.repo,
          ...(state.root === undefined ? {} : { root: state.root }),
        },
        record.target,
        id,
        false,
        false,
      );
      if (fault !== null) {
        report(o, record, fault);
        return;
      }
    }
    replaceStewardEffect(
      kept.id,
      effect,
      `settled:${record.action}`,
      state.root,
    );
  } catch (error) {
    report(
      o,
      record,
      `the state changed but its audit is pending: ${failureText(error)}`,
    );
  }
}
