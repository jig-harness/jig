/**
 * Base-commit pull-request templates and `pull_requests.instructions` reader
 * for `do-item pr-plan`. Resolves the remote-tracking base ref once with
 * `--no-replace-objects`, reads exclusively from that pinned commit tree with
 * bounded timeouts and sizes, refuses symbolic links and paths outside the
 * repository, and applies the same template caps as the hosted Hub harness.
 */
import {
  isMapping,
  OVERLAY_RELPATH,
} from "../../../../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import {
  boundedReasons,
  discoverPrTemplates,
  parsePrInstructionsPath,
  PR_GUIDANCE_MAX_BYTES,
  PR_TEMPLATE_DIRS,
  PR_TEMPLATES_MAX_COUNT,
  PR_TEMPLATES_TOTAL_MAX_BYTES,
  type TemplateDirEntry,
} from "../../../../../../plugin/shared/drive/pr-templates.ts";
import { git } from "../../../../../../plugin/shared/drive/proc.ts";
import { load } from "../../../../../../plugin/shared/yaml.ts";

export interface PlannedPrInstructions {
  readonly path: string;
  readonly content: string;
}

export interface PlannedPrTemplate {
  readonly path: string;
  readonly content: string;
}

export interface PlannedPrBody {
  readonly templates: string[];
  readonly baseCommit?: string;
  readonly templateContents?: PlannedPrTemplate[];
  readonly instructions?: PlannedPrInstructions;
  readonly issueLink: string | null;
}

interface GitTreeEntry extends TemplateDirEntry {
  readonly sha: string;
}

type BaseFileResult =
  | { readonly status: "ok"; readonly content: string }
  | { readonly status: "missing" }
  | { readonly status: "refused"; readonly reason: string };

const REGULAR_MODES = new Set(["100644", "100755"]);
const GIT_TIMEOUT_SEC = 60;
export const OVERLAY_MAX_BYTES = 256 * 1024;
const MAX_TEMPLATE_CANDIDATES = PR_TEMPLATES_MAX_COUNT * 2;

function gitRead(root: string, args: string[]) {
  return git(["-C", root, "--no-replace-objects", ...args], {
    stderr: "pipe",
    timeoutSec: GIT_TIMEOUT_SEC,
  });
}

/** Resolves `refs/remotes/<remote>/<base>` once to a pinned 40-hex commit SHA. */
export async function resolvePinnedBase(
  root: string,
  remote: string,
  base: string,
): Promise<{ readonly sha: string } | { readonly error: string }> {
  const fullRef = `refs/remotes/${remote}/${base}^{commit}`;
  const r = await gitRead(root, ["rev-parse", "--verify", "--quiet", fullRef]);
  if (r.timedOut)
    return {
      error: `timed out resolving ${remote}/${base} to read base-commit pull-request templates and instructions`,
    };
  if (r.spawnFailed)
    return {
      error: `could not run git to resolve ${remote}/${base} for base-commit pull-request templates and instructions`,
    };
  const sha = r.stdout.trim();
  if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(sha))
    return {
      error: `could not resolve ${remote}/${base} to read base-commit pull-request templates and instructions`,
    };
  return { sha };
}

const entryKind = (mode: string): TemplateDirEntry["kind"] =>
  REGULAR_MODES.has(mode) ? "file" : mode === "040000" ? "dir" : "other";

/** Parses one NUL-delimited `git ls-tree -z` record. */
function parseLsTreeRecord(record: string): GitTreeEntry | null {
  const tab = record.indexOf("\t");
  if (tab < 0) return null;
  const [mode = "", , sha = ""] = record.slice(0, tab).split(" ");
  const name = record.slice(tab + 1);
  if (!name || /\p{Cc}/u.test(name) || !/^[0-9a-f]{40}$/.test(sha)) return null;
  return { name, kind: entryKind(mode), sha };
}

/** Parses `git ls-tree -z` entries; symlinks (`120000`) and submodules (`160000`) become `"other"`. */
function parseLsTreeZ(stdout: string): GitTreeEntry[] {
  const entries: GitTreeEntry[] = [];
  for (const record of stdout.split("\0")) {
    const parsed = parseLsTreeRecord(record);
    if (parsed !== null) entries.push(parsed);
  }
  return entries;
}

async function listTree(
  root: string,
  treeRef: string,
): Promise<GitTreeEntry[] | null> {
  const r = await gitRead(root, ["ls-tree", "-z", treeRef]);
  return r.code === 0 ? parseLsTreeZ(r.stdout) : null;
}

/** Walks `dir` segment-by-segment from `baseCommit`, refusing any symbolic link along the way. */
async function resolveTree(
  root: string,
  baseCommit: string,
  dir: string,
): Promise<GitTreeEntry[] | null> {
  let entries = await listTree(root, baseCommit);
  if (entries === null || dir === "") return entries;
  for (const segment of dir.split("/")) {
    const hit = entries.find((entry) => entry.name === segment);
    if (hit?.kind !== "dir") return null;
    entries = await listTree(root, hit.sha);
    if (entries === null) return null;
  }
  return entries;
}

async function cacheTemplateSubdirs(
  root: string,
  dir: string,
  entries: readonly GitTreeEntry[],
  cache: Map<string, GitTreeEntry[]>,
): Promise<void> {
  for (const entry of entries) {
    if (
      entry.name.toLowerCase() !== "pull_request_template" ||
      entry.kind !== "dir"
    )
      continue;
    const sub = await listTree(root, entry.sha);
    if (sub === null) continue;
    cache.set(dir === "" ? entry.name : `${dir}/${entry.name}`, sub);
  }
}

async function resolveLeafEntry(
  root: string,
  baseCommit: string,
  parts: readonly string[],
): Promise<
  { readonly ok: true; readonly leaf: GitTreeEntry } | BaseFileResult
> {
  let entries = await listTree(root, baseCommit);
  if (entries === null)
    return {
      status: "refused",
      reason: `could not read tree at ${baseCommit}`,
    };
  for (const segment of parts.slice(0, -1)) {
    const hit = entries.find((entry) => entry.name === segment);
    if (hit === undefined) return { status: "missing" };
    if (hit.kind !== "dir")
      return {
        status: "refused",
        reason: `${segment} is not a regular directory`,
      };
    entries = await listTree(root, hit.sha);
    if (entries === null)
      return { status: "refused", reason: `could not read ${segment}` };
  }
  const leaf = entries.find((entry) => entry.name === parts[parts.length - 1]);
  return leaf === undefined ? { status: "missing" } : { ok: true, leaf };
}

async function readBlobBounded(
  root: string,
  sha: string,
  maxBytes: number,
): Promise<BaseFileResult> {
  const sized = await gitRead(root, ["cat-file", "-s", sha]);
  if (sized.code !== 0)
    return {
      status: "refused",
      reason: sized.stderrTail.trim() || "could not read file size",
    };
  const bytes = Number.parseInt(sized.stdout.trim(), 10);
  if (!Number.isSafeInteger(bytes) || bytes > maxBytes)
    return { status: "refused", reason: `exceeds ${maxBytes} bytes` };
  const blob = await gitRead(root, ["cat-file", "blob", sha]);
  if (blob.code !== 0)
    return {
      status: "refused",
      reason: blob.stderrTail.trim() || "could not read file content",
    };
  if (blob.stdout.includes("\0"))
    return { status: "refused", reason: "contains NUL bytes" };
  if (blob.stdout.includes("\uFFFD"))
    return { status: "refused", reason: "not valid UTF-8" };
  return Buffer.byteLength(blob.stdout, "utf8") > maxBytes
    ? { status: "refused", reason: `exceeds ${maxBytes} bytes` }
    : { status: "ok", content: blob.stdout };
}

/** Reads a regular file from `baseCommit` within `maxBytes`, refusing symlinks and oversized blobs. */
export async function readBaseFile(
  root: string,
  baseCommit: string,
  relPath: string,
  maxBytes: number,
): Promise<BaseFileResult> {
  const parts = relPath.split("/");
  if (
    parts.length === 0 ||
    parts.some((part) => part === "" || part === "." || part === "..")
  )
    return { status: "refused", reason: "path is outside the repository" };
  const located = await resolveLeafEntry(root, baseCommit, parts);
  if (!("ok" in located)) return located;
  if (located.leaf.kind !== "file")
    return {
      status: "refused",
      reason: "not a regular file (symbolic links and directories are refused)",
    };
  return readBlobBounded(root, located.leaf.sha, maxBytes);
}

/** Discovers and reads bounded pull-request templates at `baseCommit` using the shared rule. */
async function loadBaseTemplates(
  root: string,
  baseCommit: string,
  warnings: string[],
): Promise<PlannedPrTemplate[]> {
  const cache = new Map<string, GitTreeEntry[]>();
  for (const dir of PR_TEMPLATE_DIRS) {
    const entries = await resolveTree(root, baseCommit, dir);
    if (entries === null) continue;
    cache.set(dir, entries);
    await cacheTemplateSubdirs(root, dir, entries, cache);
  }
  const paths = discoverPrTemplates(
    (dir) => cache.get(dir) ?? null,
    (reason) => warnings.push(`pull-request template ${reason}`),
  );
  const templates: PlannedPrTemplate[] = [];
  let totalBytes = 0;
  let scanned = 0;
  for (const path of paths) {
    if (
      templates.length >= PR_TEMPLATES_MAX_COUNT ||
      scanned >= MAX_TEMPLATE_CANDIDATES
    ) {
      warnings.push(
        `pull-request template ${path} was skipped after the template limit`,
      );
      continue;
    }
    scanned += 1;
    const read = await readBaseFile(
      root,
      baseCommit,
      path,
      PR_GUIDANCE_MAX_BYTES,
    );
    if (read.status === "refused") {
      warnings.push(
        `pull-request template ${path} was refused: ${read.reason}`,
      );
      continue;
    }
    if (read.status !== "ok") continue;
    const bytes = Buffer.byteLength(read.content, "utf8");
    if (totalBytes + bytes > PR_TEMPLATES_TOTAL_MAX_BYTES) {
      warnings.push(
        `pull-request template ${path} was skipped: exceeds ${PR_TEMPLATES_TOTAL_MAX_BYTES} total template bytes`,
      );
      continue;
    }
    totalBytes += bytes;
    templates.push({ path, content: read.content });
  }
  return templates;
}

async function readBasePrSection(
  root: string,
  baseCommit: string,
  baseLabel: string,
  warnings: string[],
): Promise<Record<string, unknown> | undefined> {
  const overlay = await readBaseFile(
    root,
    baseCommit,
    OVERLAY_RELPATH,
    OVERLAY_MAX_BYTES,
  );
  if (overlay.status === "refused") {
    warnings.push(
      `${OVERLAY_RELPATH} at ${baseLabel} could not be read for pull_requests.instructions: ${overlay.reason}`,
    );
    return undefined;
  }
  if (overlay.status !== "ok") return undefined;
  try {
    const parsed = load(overlay.content);
    return isMapping(parsed) && isMapping(parsed.pull_requests)
      ? parsed.pull_requests
      : undefined;
  } catch (err) {
    swallow(err, "ignoring unparseable .config/jig.yaml at baseCommit");
    warnings.push(
      `${OVERLAY_RELPATH} at ${baseLabel} is not valid YAML; pull_requests.instructions was skipped`,
    );
    return undefined;
  }
}

/** Reads `pull_requests.instructions` from the pinned base commit's `.config/jig.yaml`. */
async function loadBaseInstructions(
  root: string,
  baseCommit: string,
  baseLabel: string,
  warnings: string[],
): Promise<PlannedPrInstructions | undefined> {
  const section = await readBasePrSection(
    root,
    baseCommit,
    baseLabel,
    warnings,
  );
  const rawPath = section?.instructions;
  if (rawPath === undefined || rawPath === null) return undefined;
  const checked = parsePrInstructionsPath(rawPath);
  if (!checked.ok) {
    warnings.push(checked.failure.reason);
    return undefined;
  }
  if (checked.value === null) return undefined;
  const file = await readBaseFile(
    root,
    baseCommit,
    checked.value,
    PR_GUIDANCE_MAX_BYTES,
  );
  if (file.status === "ok")
    return { path: checked.value, content: file.content };
  warnings.push(
    file.status === "refused"
      ? `pull_requests.instructions (${checked.value}) at ${baseLabel} was refused: ${file.reason}`
      : `pull_requests.instructions (${checked.value}) was not found at ${baseLabel}`,
  );
  return undefined;
}

/** Reads base-commit PR templates and `pull_requests.instructions` for `do-item pr-plan`. */
export async function readBasePrBodyGuidance(
  root: string,
  remote: string,
  base: string,
  warnings: string[],
): Promise<Omit<PlannedPrBody, "issueLink">> {
  const baseLabel = `${remote}/${base}`;
  const resolved = await resolvePinnedBase(root, remote, base);
  if ("error" in resolved) {
    warnings.push(resolved.error);
    return { templates: [] };
  }
  const baseCommit = resolved.sha;
  const refused: string[] = [];
  const loaded = await loadBaseTemplates(root, baseCommit, refused);
  const instructions = await loadBaseInstructions(
    root,
    baseCommit,
    baseLabel,
    refused,
  );
  warnings.push(...boundedReasons(refused));
  return {
    templates: loaded.map((template) => template.path),
    ...(loaded.length === 0 ? {} : { baseCommit, templateContents: loaded }),
    ...(instructions === undefined ? {} : { instructions }),
  };
}

/** Human-readable plan lines for pull-request body guidance. */
export function formatPrBodyLines(body: PlannedPrBody): string[] {
  const lines = [
    `template:    ${body.templates.length === 0 ? "none" : body.templates.join(", ")}`,
  ];
  if (body.baseCommit !== undefined)
    lines.push(
      `base commit: ${body.baseCommit} (read templates from this commit with git --no-replace-objects show <commit>:<path>)`,
    );
  if (body.instructions !== undefined) {
    lines.push(`instructions: ${body.instructions.path}`);
    lines.push(
      ...body.instructions.content
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `  ${line}`),
    );
  }
  if (body.issueLink !== null) lines.push(`issue link:  ${body.issueLink}`);
  return lines;
}
