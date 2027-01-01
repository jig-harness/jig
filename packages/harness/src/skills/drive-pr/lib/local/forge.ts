/**
 * What the level-1 loop reads from and writes to the forge, as ports: the
 * loop's tests drive it against a recorded forge, and `gh-forge.ts` is the
 * implementation over `gh` and `git` with the person's own credentials.
 */
import type { FindingFacts } from "../state/decline-ruling.ts";
import type { Ledger } from "../state/ledger.ts";

export interface ThreadComment {
  author: string;
  body: string;
  createdAtMs: number;
  severity?: FindingFacts["severity"];
  lastEditedAt?: string | null;
  editor?: string | null;
}

/** One unresolved review thread; its revision is its comment count, so a new comment is a new revision. */
export interface ReviewThread {
  threadId: string;
  threadRevision: number;
  path?: string;
  line?: number | null;
  comments: ThreadComment[];
}

export interface FailedCheck {
  checkName: string;
  provider: "github-actions" | "custom";
  runId: string;
  runAttempt: number;
}

export type Mergeable = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

/** The pull request as one read sees it. */
export interface PrView {
  state: "OPEN" | "CLOSED" | "MERGED";
  /** `owner/name`, lower case. */
  repo: string;
  number: number;
  branch: string;
  headSha: string;
  /** The base branch's name, which a conflict round fetches before it merges `baseSha`. */
  baseBranch?: string;
  baseSha: string;
  mergeable: Mergeable;
  failedChecks: FailedCheck[];
  pendingChecks: string[];
  /** The unresolved review threads. */
  threads: ReviewThread[];
  title?: string;
}

export type ForgeRead =
  | { ok: true; view: PrView }
  | { ok: false; reason: string };
export type ForgeWrite = { ok: true } | { ok: false; reason: string };

/** What a round's publication did; `held` names the severe threads it left to a person. */
export type Publication =
  | { ok: true; held: string[] }
  | Extract<ForgeWrite, { ok: false }>;

export type LedgerGeneration =
  | { ok: true; generation: number }
  | { ok: false; reason: string };

export interface ForgeReader {
  read(pr: number): Promise<ForgeRead>;
  /** The generation of the drive ledger already on the pull request; 0 when none. */
  ledgerGeneration(pr: number): Promise<LedgerGeneration>;
}

export interface ForgeWriter {
  /** Push the workspace's `HEAD` to `branch`, only while the branch is still at `expectedHeadSha`. */
  push(
    workspace: string,
    branch: string,
    expectedHeadSha: string,
  ): Promise<ForgeWrite>;
  replyToThread(threadId: string, body: string): Promise<ForgeWrite>;
  resolveThread(threadId: string): Promise<ForgeWrite>;
  /** Write `ledger` as the pull request's drive ledger comment, one generation past the highest already there. */
  writeLedger(pr: number, ledger: Ledger): Promise<ForgeWrite>;
}

export type Forge = ForgeReader & ForgeWriter;
