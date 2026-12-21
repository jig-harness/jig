// Scope: check whether the installation's forge token may push changes under
// `.github/workflows` without spending an extra GitHub API request per run.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import {
  parseToken,
  parseTokenPermissions,
  permissionsFile,
} from "@jig/protocol/token-file";
import type { PublicationClaim } from "./proposal.ts";
import {
  type PublisherSettings,
  readSettings,
  SettingsProblem,
  tokenFileOf,
} from "./settings.ts";

export type WorkflowPushRight =
  | { readonly state: "granted" | "unknown" }
  | { readonly state: "missing"; readonly kind: "app" | "oauth" };

const MAX_CACHED_SCOPES = 256;
const MAX_NAMED_FILES = 5;
const oauthScopesByDigest = new Map<string, readonly string[]>();

const tokenDigest = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/** Record OAuth scopes observed on an existing GitHub REST response header. */
export function rememberOAuthScopes(
  token: string,
  header: string | null,
): void {
  if (header === null) return;
  const scopes = header
    .split(",")
    .map((scope) => scope.trim().toLowerCase())
    .filter(Boolean);
  const key = tokenDigest(token);
  if (oauthScopesByDigest.size >= MAX_CACHED_SCOPES) {
    const oldest = oauthScopesByDigest.keys().next().value;
    if (oldest !== undefined) oauthScopesByDigest.delete(oldest);
  }
  oauthScopesByDigest.set(key, scopes);
}

const UNREADABLE_FS = new Set([
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EACCES",
  "EPERM",
  "EISDIR",
]);

function readPrivateOptional(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (UNREADABLE_FS.has(String((error as NodeJS.ErrnoException)?.code)))
      return undefined;
    throw error;
  }
  try {
    const { mode, uid } = fstatSync(fd);
    if ((mode & 0o077) !== 0 || uid !== process.getuid?.()) return undefined;
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Whether the token in `tokenFile` may push `.github/workflows` changes. */
export function workflowPushRightForFile(tokenFile: string): WorkflowPushRight {
  const raw = readPrivateOptional(tokenFile);
  if (raw === undefined) return { state: "unknown" };
  const stored = parseToken(raw);
  if (!stored) return { state: "unknown" };

  const metaRaw = readPrivateOptional(permissionsFile(tokenFile));
  const meta =
    metaRaw === undefined ? undefined : parseTokenPermissions(metaRaw);
  if (meta && stored.endsAt && meta.endsAt.equals(stored.endsAt)) {
    return meta.permissions.workflows === "write"
      ? { state: "granted" }
      : { state: "missing", kind: "app" };
  }
  if (stored.endsAt !== undefined || stored.token.startsWith("ghs_"))
    return { state: "missing", kind: "app" };

  const scopes = oauthScopesByDigest.get(tokenDigest(stored.token));
  if (scopes !== undefined) {
    return scopes.includes("workflow")
      ? { state: "granted" }
      : { state: "missing", kind: "oauth" };
  }
  return { state: "unknown" };
}

/** Whether `settings`'s token for `repo` may push `.github/workflows` changes. */
export function workflowPushRight(
  settings: Pick<PublisherSettings, "repositories" | "tokenFiles">,
  repo: string,
): WorkflowPushRight {
  try {
    return workflowPushRightForFile(
      tokenFileOf(settings as PublisherSettings, repo),
    );
  } catch (error) {
    if (error instanceof SettingsProblem) return { state: "unknown" };
    throw error;
  }
}

/** Safe local check used before launching a harness for `repo` (0 network requests). */
export function workflowPushMissingFromFile(
  publisherFile: string,
  repo: string,
): boolean {
  try {
    return (
      workflowPushRight(readSettings(publisherFile), repo).state === "missing"
    );
  } catch (error) {
    if (
      error instanceof SettingsProblem ||
      UNREADABLE_FS.has(String((error as NodeJS.ErrnoException)?.code))
    )
      return false;
    throw error;
  }
}

/** Operator-facing refusal when a patch touches `.github/workflows` without the right. */
export function workflowPushRefusal(
  files: readonly string[],
  kind: "app" | "oauth",
  claim: Pick<PublicationClaim, "leaseId" | "baseSha">,
  branch: string,
): string {
  const shown = files.slice(0, MAX_NAMED_FILES).join(", ");
  const extra =
    files.length > MAX_NAMED_FILES
      ? ` (+${files.length - MAX_NAMED_FILES} more)`
      : "";
  const right =
    kind === "app"
      ? "GitHub App `workflows` write permission"
      : "token `workflow` OAuth scope";
  return `Cannot push workflow file(s) (${shown}${extra}): this installation lacks the ${right}. No push was tried. Take the patch from \`unpublished/${claim.leaseId}\` in the dispatcher's state directory, apply it on ${claim.baseSha} (\`git apply\`), commit, and push \`${branch}\` by hand.`;
}
