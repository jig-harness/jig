/**
 * A person's waiver of the terminals the runtime cannot report in one
 * workspace joined to a merged pull request (`followup_terminal_waivers`):
 * the follow-up of that pull request then reads the workspace's unreportable
 * terminals as settled, and starts under its usual claim, account and hold
 * checks. A waiver covers one workspace of one pull request only, and never
 * an agent the runtime reports working there.
 */
import { swallow } from "../../shared/errors.ts";
import { attempt, type Outcome } from "../../shared/outcome.ts";
import { currentIso } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { stateDb } from "./state.ts";
import type { Workspace } from "./runtime/port.ts";

/** The waivers of a repository, each as `"<pr> <workspace path>"`. */
export type TerminalWaivers = ReadonlySet<string>;

const keyOf = (pr: number, workspace: string) => `${pr} ${workspace}`;

/** Record that `by` waived the unreportable terminals of `workspace` for the follow-up of `pr`; a later waiver of the same three keeps the first. */
export function recordTerminalWaiver(
  repo: string,
  pr: number,
  workspace: string,
  by: string,
  root = stateRoot(),
): Outcome<void, "unwritten"> {
  return attempt("unwritten", "the waiver could not be recorded", () => {
    stateDb(root)
      .query(
        "INSERT OR IGNORE INTO followup_terminal_waivers (repo, pr, workspace, answered_by, at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(repo, pr, workspace, by, currentIso());
  });
}

/** The waivers of `repo`; none when the database cannot be read, so a follow-up never starts on a waiver it could not check. */
export function readTerminalWaivers(
  repo: string,
  root = stateRoot(),
): TerminalWaivers {
  const read = attempt("unread", "the waivers could not be read", () =>
    (
      stateDb(root)
        .query(
          "SELECT pr, workspace FROM followup_terminal_waivers WHERE repo = ?",
        )
        .all(repo) as { pr: number; workspace: string }[]
    ).map((row) => keyOf(row.pr, row.workspace)),
  );
  if (!read.ok)
    swallow(
      read.failure,
      `${read.failure.reason}: no waiver applies, and the follow-ups they would start stay held`,
    );
  return new Set(read.ok ? read.value : []);
}

/** The workspaces of `pr` whose unreportable terminals a person waived. */
export function waivedFor(
  waivers: TerminalWaivers | undefined,
  pr: number,
): ((w: Workspace) => boolean) | undefined {
  if (waivers === undefined || waivers.size === 0) return undefined;
  return (w) => waivers.has(keyOf(pr, w.path));
}
