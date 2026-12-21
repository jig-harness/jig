/**
 * Base-commit pull-request templates and `pull_requests.instructions` reader
 * for `do-item pr-plan`. Reads exclusively from the base commit tree via git,
 * never from the pull request's own branch or working tree, refuses symbolic
 * links and paths outside the repository, and bounds file sizes.
 */
import {
  isMapping,
  OVERLAY_RELPATH,
} from "../../../../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import {
  discoverPrTemplates,
  parsePrInstructionsPath,
  PR_GUIDANCE_MAX_BYTES,
  PR_TEMPLATE_DIRS,
  type TemplateDirEntry,
} from "../../../../../../plugin/shared/drive/pr-templates.ts";
import { git } from "../../../../../../plugin/shared/drive/proc.ts";
import { load } from "../../../../../../plugin/shared/yaml.ts";

export interface PlannedPrInstructions {
  readonly path: string;
  readonly content: string;
}

interface GitTreeEntry extends TemplateDirEntry {
  readonly sha: string;
}

type BaseFileResult =
  | { readonly status: "ok"; readonly content: string }
  | { readonly status: "missing" }
  | { readonly status: "refused"; readonly reason: string };

const REGULAR_MODES = new Set(["100644", "100755"]);

/** Parses one NUL-delimited `git ls-tree -z` record. */
function parseLsTreeRecord(record: string): GitTreeEntry | null {
  if (record === "") return null;
  const tab = record.indexOf("\t");
  if (tab < 0) return null;
  const header = record.slice(0, tab).split(" ");
  const mode = header[0] ?? "";
  const sha = header[2] ?? "";
  const name = record.slice(tab + 1);
  if (!name || !/^[0-9a-f]{40}$/.test(sha)) return null;
  const kind = REGULAR_MODES.has(mode)
    ? "file"
    : mode === "040000"
      ? "dir"
      : "other";
  return { name, kind, sha };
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
  const r = await git(["-C", root, "ls-tree", "-z", treeRef], {
    stderr: "pipe",
  });
  return r.code === 0 ? parseLsTreeZ(r.stdout) : null;
}

/** Walks `dir` segment-by-segment from `baseRef`, refusing any symbolic link along the way. */
async function resolveTree(
  root: string,
  baseRef: string,
  dir: string,
): Promise<GitTreeEntry[] | null> {
  let entries = await listTree(root, baseRef);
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

/** Discovers pull-request templates at `baseRef` using the shared discovery rule. */
async function findBasePrTemplates(
  root: string,
  baseRef: string,
): Promise<string[]> {
  const cache = new Map<string, GitTreeEntry[]>();
  for (const dir of PR_TEMPLATE_DIRS) {
    const entries = await resolveTree(root, baseRef, dir);
    if (entries === null) continue;
    cache.set(dir, entries);
    await cacheTemplateSubdirs(root, dir, entries, cache);
  }
  return discoverPrTemplates((dir) => cache.get(dir) ?? null);
}

async function resolveLeafEntry(
  root: string,
  baseRef: string,
  parts: readonly string[],
): Promise<
  { readonly ok: true; readonly leaf: GitTreeEntry } | BaseFileResult
> {
  let entries = await listTree(root, baseRef);
  if (entries === null)
    return { status: "refused", reason: `could not read tree at ${baseRef}` };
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
  const sized = await git(["-C", root, "cat-file", "-s", sha], {
    stderr: "pipe",
  });
  if (sized.code !== 0)
    return {
      status: "refused",
      reason: sized.stderrTail.trim() || "could not read file size",
    };
  const bytes = Number.parseInt(sized.stdout.trim(), 10);
  if (!Number.isSafeInteger(bytes) || bytes > maxBytes)
    return { status: "refused", reason: `exceeds ${maxBytes} bytes` };
  const blob = await git(["-C", root, "cat-file", "blob", sha], {
    stderr: "pipe",
  });
  if (blob.code !== 0)
    return {
      status: "refused",
      reason: blob.stderrTail.trim() || "could not read file content",
    };
  return Buffer.byteLength(blob.stdout, "utf8") > maxBytes
    ? { status: "refused", reason: `exceeds ${maxBytes} bytes` }
    : { status: "ok", content: blob.stdout };
}

/** Reads a regular file from `baseRef` within `maxBytes`, refusing symlinks and oversized blobs. */
async function readBaseFile(
  root: string,
  baseRef: string,
  relPath: string,
  maxBytes: number,
): Promise<BaseFileResult> {
  const parts = relPath.split("/");
  if (
    parts.length === 0 ||
    parts.some((part) => part === "" || part === "." || part === "..")
  )
    return { status: "refused", reason: "path is outside the repository" };
  const located = await resolveLeafEntry(root, baseRef, parts);
  if (!("ok" in located)) return located;
  if (located.leaf.kind !== "file")
    return {
      status: "refused",
      reason: "not a regular file (symbolic links and directories are refused)",
    };
  return readBlobBounded(root, located.leaf.sha, maxBytes);
}

/** Reads base-commit PR templates and `pull_requests.instructions` for `do-item pr-plan`. */
export async function readBasePrBodyGuidance(
  root: string,
  baseRef: string,
  warnings: string[],
): Promise<{
  templates: string[];
  instructions: PlannedPrInstructions | null;
}> {
  const templates = await findBasePrTemplates(root, baseRef);
  const overlay = await readBaseFile(
    root,
    baseRef,
    OVERLAY_RELPATH,
    PR_GUIDANCE_MAX_BYTES,
  );
  if (overlay.status !== "ok") return { templates, instructions: null };
  let parsed: unknown;
  try {
    parsed = load(overlay.content);
  } catch (err) {
    swallow(err, "ignoring unparseable .config/jig.yaml at baseRef");
    return { templates, instructions: null };
  }
  if (!isMapping(parsed) || !isMapping(parsed.pull_requests))
    return { templates, instructions: null };
  const rawPath = parsed.pull_requests.instructions;
  if (rawPath === undefined || rawPath === null)
    return { templates, instructions: null };
  const checked = parsePrInstructionsPath(rawPath);
  if (!checked.ok || checked.value === null) {
    if (!checked.ok) warnings.push(checked.failure.reason);
    return { templates, instructions: null };
  }
  const file = await readBaseFile(
    root,
    baseRef,
    checked.value,
    PR_GUIDANCE_MAX_BYTES,
  );
  if (file.status === "ok")
    return {
      templates,
      instructions: { path: checked.value, content: file.content },
    };
  warnings.push(
    file.status === "refused"
      ? `pull_requests.instructions (${checked.value}) at ${baseRef} was refused: ${file.reason}`
      : `pull_requests.instructions (${checked.value}) was not found at ${baseRef}`,
  );
  return { templates, instructions: null };
}

export interface PlannedPrBody {
  readonly templates: string[];
  readonly instructions: PlannedPrInstructions | null;
  readonly issueLink: string | null;
}

/** Human-readable plan lines for pull-request body guidance. */
export function formatPrBodyLines(body: PlannedPrBody): string[] {
  const lines = [
    `template:    ${body.templates.length === 0 ? "none" : body.templates.join(", ")}`,
  ];
  if (body.instructions !== null) {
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
