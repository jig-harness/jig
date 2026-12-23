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
} from "../../../../../../plugin/shared/drive/pr-templates.ts";
import { load } from "../../../../../../plugin/shared/yaml.ts";
import {
  type GitTreeEntry,
  listTree,
  OVERLAY_MAX_BYTES,
  readBaseFile,
  resolvePinnedBase,
  resolveTree,
} from "../../../shared/base-file.ts";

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

const MAX_TEMPLATE_CANDIDATES = PR_TEMPLATES_MAX_COUNT * 2;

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
