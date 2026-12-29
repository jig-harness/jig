import type { holderOf } from "../../gc/kinds/worktree-git.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import type { boundedGit } from "./bounded-git.ts";
import { holding } from "./holding.ts";
import type { ReadRecord } from "./launches.ts";
import type { readPickupTree } from "./pickup-tree.ts";
import type { SessionsReport } from "./runtime/port.ts";
import { heldTo, type TickBound } from "./sources/bounded.ts";

export interface SettlementTreeReaders {
  tree: typeof readPickupTree;
  branch: typeof boundedGit;
  holder: typeof holderOf;
}

type Checked<T> = Outcome<T, "refused" | "unreadable">;
const refuse = (why: string) => failed("refused", why);

function cleanTrees(
  paths: Set<string>,
  bound: TickBound,
  read: SettlementTreeReaders,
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
function checkClaimBranch(
  paths: ReadonlySet<string>,
  branch: string,
  bound: TickBound,
  read: SettlementTreeReaders,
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
export async function safeTrees(
  sessions: Extract<SessionsReport, { ok: true }>,
  launches: ReadRecord[],
  key: string,
  branch: string | null,
  bound: TickBound,
  read: SettlementTreeReaders,
): Promise<Checked<null>> {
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
  for (const path of paths) {
    const seconds = Math.max(
      1,
      Math.ceil((bound.deadline - currentMs()) / 1000),
    );
    const holder = await heldTo(() => read.holder(path, seconds), bound);
    if (holder.held === null)
      return failed(
        "unreadable",
        `process holders did not read: ${holder.unknown}`,
      );
    if (holder.held)
      return refuse("a process has the claim's working tree open");
  }
  if (branch !== null) {
    const checked = checkClaimBranch(paths, branch, bound, read);
    if (!checked.ok) return checked;
  }
  const treeFault = cleanTrees(paths, bound, read);
  if (treeFault !== null) return refuse(treeFault);
  return ok(null);
}
