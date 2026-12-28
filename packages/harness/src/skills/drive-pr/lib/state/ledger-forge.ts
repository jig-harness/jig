/**
 * The drive ledger's forge side: reading the pull request's comments into a
 * `LedgerSnapshot`, writing the ledger by read-modify-write, posting a
 * takeover claim.
 * Every call goes through `ghCall`, under its deadline.
 *
 * The forge has no compare-and-set on a comment, so the write is a
 * read-modify-write against the canonical comment's `updated_at`: the
 * comments are read, the new body built from them, and read again just
 * before the write; a ledger that moved in between is rebuilt from the newer
 * read, up to `WRITE_ATTEMPTS` times. That makes a silent overwrite of
 * another writer's ledger a race inside one request's latency rather than
 * inside a round. Two creations that race leave two comments: the lower id
 * is canonical, and each writer deletes its own higher-id copy on its next
 * write.
 */
import { ghRepoEnvFor } from "../../../../../../../plugin/shared/gh-repo-env.ts";
import { abortReason, exitWhy, forge } from "../../../../shared/drive/forge.ts";
import {
  readLogin,
  resolveLogin,
} from "../../../../shared/drive/forge-login.ts";

export { forge, readLogin, resolveLogin };
import {
  type RepositoryAuthorTrust,
  repositoryAuthorTrust,
  verifyGitHubComments,
} from "../../../../shared/trusted-authors.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { localWriter } from "../../../../../../../plugin/shared/records/writer.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import { ghObservedSlurp } from "../gh-conditional.ts";
import {
  CLAIM_MARKER,
  FORGE_BODY_LIMIT,
  type ForgeComment,
  type Ledger,
  type LedgerSnapshot,
  LEDGER_MARKER,
  opensWith,
  renderClaim,
  renderLedger,
  snapshotFrom,
  type TakeoverClaim,
} from "./ledger.ts";

const WRITE_ATTEMPTS = 3;

/**
 * Every page of the pull request's comment listing, read as a guarding read
 * (`../paged-read.ts`): never an evaluation's shared reading, each page asked
 * with the ETag kept from its last reading, so a listing nobody changed costs
 * `304`s and what it decides rests on what GitHub says now.
 */
async function commentListing(
  pr: string,
  repo = "{owner}/{repo}",
  signal?: AbortSignal,
): Promise<{ ok: true; stdout: string } | { ok: false; why: string }> {
  const before = abortReason(signal);
  if (before !== null) return { ok: false, why: before };
  const r = await ghObservedSlurp(
    `repos/${repo}/issues/${pr}/comments?per_page=100`,
    {
      stderr: "pipe",
      guarding: true,
      ...(signal ? { signal } : {}),
      ...(repo === "{owner}/{repo}" ? {} : { env: ghRepoEnvFor(repo) }),
    },
  );
  const after = abortReason(signal);
  if (after !== null) return { ok: false, why: after };
  return r.code === 0
    ? { ok: true, stdout: r.stdout }
    : { ok: false, why: exitWhy(r) };
}

/** `text` as JSON, or `undefined` when it is not. */
function json(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    swallow(err, `${what} printed no JSON`);
    return undefined;
  }
}

function forgeComment(c: unknown): ForgeComment | null {
  if (!isRecord(c) || typeof c.id !== "number") return null;
  const user = isRecord(c.user) ? c.user : {};
  return {
    id: c.id,
    login: typeof user.login === "string" ? user.login : "",
    association:
      typeof c.author_association === "string" ? c.author_association : "",
    // Keep an unreadable permission lookup distinct from a known non-writer:
    // ledger readers must fail closed when it decides coordination.
    authorRepositoryWriter:
      c.authorRepositoryWriter === null
        ? null
        : c.authorRepositoryWriter === true,
    createdAt: typeof c.created_at === "string" ? c.created_at : "",
    updatedAt: typeof c.updated_at === "string" ? c.updated_at : "",
    body: typeof c.body === "string" ? c.body : "",
  };
}

function isCompleteComment(c: unknown): boolean {
  if (!isRecord(c) || !isPositiveId(c.id)) return false;
  if (!hasCommentText(c)) return false;
  return c.user === null || hasLogin(c.user);
}

function isPositiveId(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasCommentText(comment: Record<string, unknown>): boolean {
  return (
    typeof comment.body === "string" &&
    typeof comment.updated_at === "string" &&
    typeof comment.author_association === "string"
  );
}

function hasLogin(value: unknown): boolean {
  return isRecord(value) && typeof value.login === "string";
}

function commentPages(pages: unknown): unknown[][] | string {
  const out = Array.isArray(pages) ? pages : [pages];
  if (out.some((page) => !Array.isArray(page)))
    return "the comment listing is not a list";
  return out;
}

function completePages(pages: readonly unknown[][]): string | null {
  if (pages.length === 0) return "the comment listing has no pages";
  for (const page of pages)
    if (page.some((comment) => !isCompleteComment(comment)))
      return "the comment listing has an incomplete comment";
  return null;
}

async function forgeComments(
  pages: readonly (readonly unknown[])[],
  repo: string,
  self: string | null,
  signal?: AbortSignal,
  trust: RepositoryAuthorTrust = repositoryAuthorTrust(
    repo,
    signal === undefined ? {} : { signal },
  ),
): Promise<ForgeComment[]> {
  const comments = await verifyGitHubComments(
    pages.flat(),
    trust,
    (c) =>
      isRecord(c) &&
      typeof c.body === "string" &&
      (opensWith(c.body, LEDGER_MARKER) || opensWith(c.body, CLAIM_MARKER)),
    self,
  );
  return comments
    .map(forgeComment)
    .filter((comment): comment is ForgeComment => comment !== null);
}

/**
 * Every comment on the pull request, or why they could not be read. `repo`
 * (`owner/name`) names the repository; without it, the current directory's.
 * A guarding read (`commentListing`): it decides whether a ledger comment is
 * written or which one is edited.
 */
async function listComments(
  pr: string,
  repo = "{owner}/{repo}",
  signal?: AbortSignal,
  self: string | null = null,
  trust?: RepositoryAuthorTrust,
): Promise<ForgeComment[] | string> {
  const r = await commentListing(pr, repo, signal);
  if (!r.ok) return r.why;
  const pages = commentPages(json(r.stdout, "the comment listing"));
  return typeof pages === "string"
    ? pages
    : forgeComments(pages, repo, self, signal, trust);
}

/**
 * What a listing of the pull request's comments already read (the forge's
 * issue-comment objects) says about its drive, for a reader that shares one
 * listing between the ledger and other records.
 */
export function snapshotFromListing(
  listing: readonly unknown[],
  selfLogin: string | null,
): LedgerSnapshot {
  const comments = listing
    .map(forgeComment)
    .filter((c): c is ForgeComment => c !== null);
  return snapshotFrom(comments, selfLogin);
}

/** What the pull request's comments say about its drive, or why they could not be read. */
export async function readLedgerSnapshot(
  pr: string,
  selfLogin: string | null,
  repo?: string,
  signal?: AbortSignal,
  trust?: RepositoryAuthorTrust,
): Promise<LedgerSnapshot | string> {
  const aborted = abortReason(signal);
  if (aborted !== null) return aborted;
  const comments = await listComments(pr, repo, signal, selfLogin, trust);
  return snapshotFromComments(comments, selfLogin);
}

/**
 * The snapshot of a comment `listing` already read (the hub's copy), checked
 * as a forge listing is: only a comment opening with the ledger or claim
 * marker has its author's repository permission asked, through `trust`.
 */
export async function heldLedgerSnapshot(
  listing: readonly unknown[],
  selfLogin: string | null,
  repo: string,
  trust: RepositoryAuthorTrust,
  signal?: AbortSignal,
): Promise<LedgerSnapshot | string> {
  const aborted = abortReason(signal);
  if (aborted !== null) return aborted;
  const comments = await forgeComments(
    [listing],
    repo,
    selfLogin,
    signal,
    trust,
  );
  return snapshotFromComments(comments, selfLogin);
}

/** A listing complete enough to defer the next round-boundary takeover check. */
export async function readCompleteLedgerSnapshot(
  pr: string,
  selfLogin: string | null,
): Promise<LedgerSnapshot | string> {
  const r = await commentListing(pr);
  if (!r.ok) return snapshotFromComments(r.why, selfLogin);
  const pages = commentPages(json(r.stdout, "the comment listing"));
  if (typeof pages === "string") return snapshotFromComments(pages, selfLogin);
  const complete = completePages(pages);
  const comments =
    complete === null
      ? await forgeComments(pages, "{owner}/{repo}", selfLogin)
      : complete;
  return snapshotFromComments(comments, selfLogin);
}

/** How a snapshot read begins its reason when a ledger or claim author's repository permission could not be read. */
export const AUTHOR_PERMISSION_UNREAD =
  "a ledger author permission could not be read";

/** How a snapshot read begins its reason when a claim's forge creation time could not be read. */
export const CLAIM_TIME_UNREAD =
  "a takeover claim's comment creation time could not be read";

function snapshotFromComments(
  comments: ForgeComment[] | string,
  selfLogin: string | null,
): LedgerSnapshot | string {
  if (typeof comments === "string")
    return `the comments could not be read (${comments})`;
  const snapshot = snapshotFrom(comments, selfLogin);
  if (snapshot.unreadable.length > 0)
    return `${AUTHOR_PERMISSION_UNREAD} (comment ids ${snapshot.unreadable.map((comment) => comment.id).join(", ")})`;
  if (snapshot.unreadableClaims.length > 0)
    return `${CLAIM_TIME_UNREAD} (comment ids ${snapshot.unreadableClaims.map((comment) => comment.id).join(", ")})`;
  return snapshot;
}

/** The id and forge creation time of a comment just posted, or why the post failed. */
async function postComment(
  pr: string,
  body: string,
): Promise<{ id: number; createdAt: string } | string> {
  const r = await forge(
    ["api", `repos/{owner}/{repo}/issues/${pr}/comments`, "--input", "-"],
    JSON.stringify({ body }),
  );
  if (!r.ok) return r.why;
  const posted = json(r.stdout, "the posted comment");
  if (!isRecord(posted) || typeof posted.id !== "number")
    return "the forge answered the post without a comment id";
  if (
    typeof posted.created_at !== "string" ||
    posted.created_at === "" ||
    !Number.isFinite(parseMs(posted.created_at))
  )
    return "the forge answered the post without a usable comment creation time";
  return { id: posted.id, createdAt: posted.created_at };
}

async function patchComment(id: number, body: string): Promise<string> {
  const r = await forge(
    [
      "api",
      "-X",
      "PATCH",
      `repos/{owner}/{repo}/issues/comments/${id}`,
      "--input",
      "-",
    ],
    JSON.stringify({ body }),
  );
  return r.ok ? "" : r.why;
}

async function deleteComment(id: number): Promise<boolean> {
  const r = await forge([
    "api",
    "-X",
    "DELETE",
    `repos/{owner}/{repo}/issues/comments/${id}`,
  ]);
  return r.ok;
}

export type LedgerWrite =
  | {
      kind: "written";
      id: number;
      generation: number;
      cut: string[];
      deleted: number[];
    }
  | { kind: "skipped"; reason: string }
  | { kind: "failed"; reason: string };

/** Whether the canonical ledger changed since `canonical` was read. */
function moved(reread: LedgerSnapshot, canonical: ForgeComment): boolean {
  const now = reread.canonical?.comment;
  // `updated_at` has one-second precision: a write in the same second moves
  // the body and not the stamp.
  return (
    now?.id !== canonical.id ||
    now.updatedAt !== canonical.updatedAt ||
    now.body !== canonical.body
  );
}

/**
 * Read the ledger back after a write: `''` when the canonical comment holds
 * this write's body, else what replaced it. The body, not its generation
 * and heartbeat: two writers building from one generation in the same
 * millisecond carry the same pair and different state. A read that fails is
 * no evidence either way, and the write stands.
 */
async function replacedBy(
  pr: string,
  selfLogin: string | null,
  id: number,
  body: string,
): Promise<string> {
  const back = await readLedgerSnapshot(pr, selfLogin);
  if (typeof back === "string") return "";
  if (back.canonical?.comment.id === id && back.canonical.comment.body === body)
    return "";
  const parsed = back.canonical?.parsed;
  const theirs = parsed?.kind === "ledger" ? parsed.ledger : null;
  return theirs === null
    ? "a comment this version does not read"
    : `generation ${theirs.generation}, written at ${theirs.driver.heartbeat}`;
}

/** Delete the duplicates of the canonical ledger this login created. */
async function deleteOwnDuplicates(
  snapshot: LedgerSnapshot,
  selfLogin: string | null,
): Promise<number[]> {
  const deleted: number[] = [];
  const own = snapshot.duplicates.filter(
    (dup) => selfLogin !== null && dup.login === selfLogin,
  );
  for (const dup of own) if (await deleteComment(dup.id)) deleted.push(dup.id);
  return deleted;
}

/** The body this snapshot gets, or why there is none to write. */
function bodyFor(
  snapshot: LedgerSnapshot,
  build: (snapshot: LedgerSnapshot) => Ledger | string,
  selfLogin: string | null,
): { body: string; ledger: Ledger } | LedgerWrite {
  const parsed = snapshot.canonical?.parsed;
  if (parsed?.kind === "unknown-version")
    return {
      kind: "failed",
      reason: `the ledger on the pull request is ledgerVersion ${String(parsed.version)}, which this version does not read; not overwriting it`,
    };
  const ledger = build(snapshot);
  if (typeof ledger === "string") return { kind: "skipped", reason: ledger };
  const rendered = renderLedger(
    ledger,
    FORGE_BODY_LIMIT,
    localWriter("forge", selfLogin),
  );
  return "error" in rendered
    ? { kind: "failed", reason: rendered.error }
    : rendered;
}

function written(
  id: number,
  ledger: Ledger,
  deleted: number[] = [],
): LedgerWrite {
  return {
    kind: "written",
    id,
    generation: ledger.generation,
    cut: ledger.cut,
    deleted,
  };
}

/**
 * Update the canonical ledger, read it back, and delete this login's own
 * duplicates once the write stands.
 */
async function patchAndVerify(
  pr: string,
  selfLogin: string | null,
  snapshot: LedgerSnapshot,
  canonical: ForgeComment,
  next: { body: string; ledger: Ledger },
): Promise<LedgerWrite> {
  const patched = await patchComment(canonical.id, next.body);
  if (patched !== "")
    return {
      kind: "failed",
      reason: `the ledger comment was not updated (${patched})`,
    };
  const replaced = await replacedBy(pr, selfLogin, canonical.id, next.body);
  if (replaced !== "")
    return {
      kind: "failed",
      reason: `another writer replaced this write at once (${replaced}); that one stands`,
    };
  return written(
    canonical.id,
    next.ledger,
    await deleteOwnDuplicates(snapshot, selfLogin),
  );
}

/**
 * Write the ledger `build` makes from the current comments; `build` returns
 * a reason string to skip the write. A canonical ledger in a version this
 * code does not read is never overwritten.
 */
export async function writeLedger(
  pr: string,
  selfLogin: string | null,
  build: (snapshot: LedgerSnapshot) => Ledger | string,
): Promise<LedgerWrite> {
  let snapshot = await readLedgerSnapshot(pr, selfLogin);
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    if (typeof snapshot === "string")
      return { kind: "failed", reason: snapshot };
    const done = await writeOnce(pr, selfLogin, snapshot, build);
    if ("kind" in done) return done;
    snapshot = done.moved;
  }
  return {
    kind: "failed",
    reason: `the ledger changed under each of ${WRITE_ATTEMPTS} writes`,
  };
}

/**
 * One write attempt from `snapshot`: its outcome, or the newer read to
 * rebuild from when the ledger moved (or became unreadable) under it.
 */
async function writeOnce(
  pr: string,
  selfLogin: string | null,
  snapshot: LedgerSnapshot,
  build: (snapshot: LedgerSnapshot) => Ledger | string,
): Promise<LedgerWrite | { moved: LedgerSnapshot | string }> {
  const next = bodyFor(snapshot, build, selfLogin);
  if ("kind" in next) return next;
  const canonical = snapshot.canonical?.comment ?? null;
  if (canonical === null) {
    const posted = await postComment(pr, next.body);
    return typeof posted === "string"
      ? {
          kind: "failed",
          reason: `the ledger comment was not created (${posted})`,
        }
      : written(posted.id, next.ledger);
  }
  const reread = await readLedgerSnapshot(pr, selfLogin);
  if (typeof reread === "string" || moved(reread, canonical))
    return { moved: reread };
  // The ledger stood still, but a claim may have arrived beside it: the body
  // written is the one the newest read allows.
  const final = bodyFor(reread, build, selfLogin);
  if ("kind" in final) return final;
  return patchAndVerify(pr, selfLogin, reread, canonical, final);
}

/** Post a takeover claim: its comment id and forge creation time, or why the post failed. */
export function postClaim(
  pr: string,
  claim: TakeoverClaim,
): Promise<{ id: number; createdAt: string } | string> {
  return postComment(pr, renderClaim(claim));
}
