/** A workspace row of the fake Orca's `worktree ps` listing, as a test describes it (`World.setWorkspaces`), and its agents. */
interface OrcaAgent {
  state: string;
  paneKey?: string;
  /** When it entered its state, in milliseconds (`stateStartedAt`). */
  since?: number;
}

export interface OrcaRow {
  branch: string;
  /**
   * A real directory, for a workspace a launch runs in; `/ws/<i>` when
   * absent. One under the world's root is made a checkout of the clone on
   * `branch` (`checkoutOn`), keeping what it holds, unless `checkout` is
   * `false`.
   */
  path?: string;
  /** `false` keeps `path` as it is: a directory that is no checkout of the clone. */
  checkout?: false;
  linkedPR?: number;
  agents?: OrcaAgent[];
  unverifiableTerminalCount?: number;
  comment?: string;
  unread?: boolean;
  /** The name Orca shows for it; its branch when absent. */
  name?: string;
}
