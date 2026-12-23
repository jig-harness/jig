/**
 * Read one branch's merged changes from the local git history alone. A
 * change is one merged unit on the branch, mapped to its pull request from
 * the commit shape and the commit message: a merge commit, a squash commit
 * or a rebase merge (consecutive commits carrying one pull request number).
 *
 * Only `git log` and reading local files under the repository happen here;
 * nothing calls the network or writes a file.
 */
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isoFromMs } from "../../plugin/shared/time.ts";
import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  spawn,
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import {
  type Change,
  type ChangeEdit,
  type History,
  lineKey,
} from "./model.ts";

const FORMAT = "%x1e%H%x1f%P%x1f%ct%x1f%an%x1f%s%x1f%b%x1f";

interface CommitRecord {
  sha: string;
  parents: string[];
  atMs: number;
  author: string;
  subject: string;
  body: string;
  edits: ChangeEdit[];
}

function runGitSync(
  repo: string,
  args: readonly string[],
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", repo, ...args], {
    env: withoutLeakyGitEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function resolveBranch(repo: string, branch: string | undefined): string {
  if (branch !== undefined) return branch;
  for (const name of ["main", "master", "HEAD"]) {
    const probe = runGitSync(repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${name}^{commit}`,
    ]);
    if (probe.status === 0) return name;
  }
  throw new ExitError(
    USAGE_EXIT,
    `${repo} is not a git repository with a commit`,
  );
}

function parseAttributes(repo: string): string[] {
  let text: string;
  try {
    text = readFileSync(join(repo, ".gitattributes"), "utf8");
  } catch (error) {
    swallow(error, "no .gitattributes to declare left-out paths");
    return [];
  }
  const patterns: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    const pattern = parts[0] as string;
    if (
      parts
        .slice(1)
        .some(
          (attr) =>
            attr === "linguist-generated" || attr === "linguist-vendored",
        )
    )
      patterns.push(pattern);
  }
  return patterns;
}

function pathFromDiffLine(raw: string): string | null {
  const text = raw.trim();
  if (text === "/dev/null") return null;
  const unquoted =
    text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
  if (unquoted.startsWith("a/") || unquoted.startsWith("b/"))
    return unquoted.slice(2);
  return unquoted;
}

/** Parse a unified diff at `--unified=0`, hashing non-blank line text. */
export function parsePatch(patch: string): ChangeEdit[] {
  const byPath = new Map<string, { added: bigint[]; removed: bigint[] }>();
  let oldPath: string | null = null;
  let newPath: string | null = null;
  let inHunk = false;
  let currentPath: string | null = null;
  const bucket = (path: string) => {
    let entry = byPath.get(path);
    if (!entry) {
      entry = { added: [], removed: [] };
      byPath.set(path, entry);
    }
    return entry;
  };
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      oldPath = null;
      newPath = null;
      inHunk = false;
      currentPath = null;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("--- ")) {
        oldPath = pathFromDiffLine(line.slice(4));
        continue;
      }
      if (line.startsWith("+++ ")) {
        newPath = pathFromDiffLine(line.slice(4));
        continue;
      }
      if (line.startsWith("@@ ")) {
        inHunk = true;
        currentPath = newPath ?? oldPath;
      }
      continue;
    }
    if (line.startsWith("@@ ")) continue;
    if (line.startsWith("\\")) continue;
    if (line.startsWith("+") || line.startsWith("-")) {
      if (currentPath === null) continue;
      const key = lineKey(line.slice(1));
      if (key === null) continue;
      const entry = bucket(currentPath);
      if (line.startsWith("+")) entry.added.push(key);
      else entry.removed.push(key);
    }
  }
  return [...byPath.entries()].map(([path, lines]) => ({
    path,
    added: lines.added,
    removed: lines.removed,
  }));
}

/** Compose the net line changes of consecutive commits (a rebase merge). */
function combineEdits(commits: readonly ChangeEdit[][]): ChangeEdit[] {
  const net = new Map<
    string,
    { added: Map<bigint, number>; removed: Map<bigint, number> }
  >();
  const bump = (map: Map<bigint, number>, key: bigint, delta: number) => {
    const next = (map.get(key) ?? 0) + delta;
    if (next === 0) map.delete(key);
    else map.set(key, next);
  };
  for (const edits of commits)
    for (const edit of edits) {
      let entry = net.get(edit.path);
      if (!entry) {
        entry = { added: new Map(), removed: new Map() };
        net.set(edit.path, entry);
      }
      for (const key of edit.removed) {
        if ((entry.added.get(key) ?? 0) > 0) bump(entry.added, key, -1);
        else bump(entry.removed, key, 1);
      }
      for (const key of edit.added) {
        if ((entry.removed.get(key) ?? 0) > 0) bump(entry.removed, key, -1);
        else bump(entry.added, key, 1);
      }
    }
  const expanded = (map: Map<bigint, number>) =>
    [...map.entries()].flatMap(([key, count]) =>
      Array.from({ length: count }, () => key),
    );
  return [...net.entries()]
    .map(([path, entry]) => ({
      path,
      added: expanded(entry.added),
      removed: expanded(entry.removed),
    }))
    .filter((e) => e.added.length > 0 || e.removed.length > 0);
}

function prNumberOf(subject: string): string | null {
  const trailing = /\(#(\d+)\)\s*$/.exec(subject);
  if (trailing) return trailing[1] as string;
  const merged = /Merge pull request #(\d+)/.exec(subject);
  if (merged) return merged[1] as string;
  return null;
}

function commitTypeOf(subject: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9-]*)(?:\([^)]*\))?!?:\s/.exec(subject);
  return match ? (match[1] as string).toLowerCase() : undefined;
}

function revertTarget(subject: string, body: string): string | undefined {
  const text = `${subject}\n${body}`;
  const commit = /This reverts commit ([0-9a-fA-F]{7,64})/.exec(text);
  if (commit) return (commit[1] as string).toLowerCase();
  const line = /(?:^|\n)\s*Reverts?:?\s*(?:pr)?#(\d+)/i.exec(text);
  if (line) return `pr#${line[1]}`;
  return undefined;
}

function repairTarget(subject: string, body: string): string | undefined {
  const text = `${subject}\n${body}`;
  const line = /(?:^|\n)\s*(?:Repairs|Repair-For):\s*(.+)$/im.exec(text);
  if (!line) return undefined;
  const value = (line[1] as string).trim().split(/\s+/)[0] ?? "";
  return value === "" ? undefined : value;
}

function readRecord(segment: string): CommitRecord | null {
  const fields: string[] = [];
  let at = 0;
  for (let i = 0; i < 6; i++) {
    const end = segment.indexOf("\x1f", at);
    if (end === -1) return null;
    fields.push(segment.slice(at, end));
    at = end + 1;
  }
  const [sha, parentsRaw, ct, author, subject, body] = fields as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const seconds = Number(ct);
  if (!Number.isFinite(seconds)) return null;
  const patch = segment.slice(at);
  return {
    sha: sha.trim(),
    parents: parentsRaw.trim() === "" ? [] : parentsRaw.trim().split(/\s+/),
    atMs: seconds * 1000,
    author,
    subject,
    body,
    edits: parsePatch(patch),
  };
}

function unitize(records: readonly CommitRecord[]): Change[] {
  const changes: Change[] = [];
  let i = 0;
  while (i < records.length) {
    const first = records[i] as CommitRecord;
    if (first.parents.length > 1) {
      const n = prNumberOf(first.subject);
      const type = commitTypeOf(first.subject);
      const reverts = revertTarget(first.subject, first.body);
      const repairs = repairTarget(first.subject, first.body);
      changes.push({
        id: n ? `pr#${n}` : `commit:${first.sha.slice(0, 12)}`,
        mergeCommit: first.sha,
        commits: [first.sha],
        mergedAt: first.atMs,
        author: first.author,
        mapping: "merge",
        subject: first.subject,
        edits: first.edits,
        ...(type ? { commitType: type } : {}),
        ...(reverts ? { reverts } : {}),
        ...(repairs ? { repairs } : {}),
      });
      i++;
      continue;
    }
    const n = prNumberOf(first.subject);
    if (n !== null) {
      const group: CommitRecord[] = [first];
      let j = i + 1;
      while (
        j < records.length &&
        (records[j] as CommitRecord).parents.length <= 1 &&
        prNumberOf((records[j] as CommitRecord).subject) === n
      ) {
        group.push(records[j] as CommitRecord);
        j++;
      }
      const last = group[group.length - 1] as CommitRecord;
      const type = commitTypeOf(first.subject);
      const bodies = [...group]
        .reverse()
        .map((c) => `${c.subject}\n${c.body}`)
        .join("\n");
      const reverts = revertTarget("", bodies);
      const repairs = repairTarget("", bodies);
      changes.push({
        id: `pr#${n}`,
        mergeCommit: last.sha,
        commits: group.map((c) => c.sha),
        mergedAt: last.atMs,
        author: last.author,
        mapping: group.length >= 2 ? "rebase" : "squash",
        subject: first.subject,
        edits: combineEdits(group.map((c) => c.edits)),
        ...(type ? { commitType: type } : {}),
        ...(reverts ? { reverts } : {}),
        ...(repairs ? { repairs } : {}),
      });
      i = j;
      continue;
    }
    const type = commitTypeOf(first.subject);
    const reverts = revertTarget(first.subject, first.body);
    const repairs = repairTarget(first.subject, first.body);
    changes.push({
      id: `commit:${first.sha.slice(0, 12)}`,
      mergeCommit: first.sha,
      commits: [first.sha],
      mergedAt: first.atMs,
      author: first.author,
      mapping: "squash",
      subject: first.subject,
      edits: first.edits,
      ...(type ? { commitType: type } : {}),
      ...(reverts ? { reverts } : {}),
      ...(repairs ? { repairs } : {}),
    });
    i++;
  }
  return changes;
}

/** Split the `git log` stream into records and process each complete one. */
function recordsFromText(text: string): CommitRecord[] {
  const records: CommitRecord[] = [];
  for (const segment of text.split("\x1e")) {
    if (segment.trim() === "") continue;
    const record = readRecord(segment);
    if (record) records.push(record);
  }
  return records;
}

export interface GitOptions {
  repo: string;
  branch?: string;
  until: number;
  since?: number;
  repository?: string;
}

async function streamGitLog(
  repo: string,
  args: readonly string[],
  onRecord: (record: CommitRecord) => void,
): Promise<void> {
  const child = spawn("git", args, {
    cwd: repo,
    env: withoutLeakyGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr: Buffer[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  const decoder = new TextDecoder();
  const state: { current: string | null } = { current: null };
  const feed = (text: string) => {
    let at = 0;
    for (;;) {
      const next = text.indexOf("\x1e", at);
      if (next === -1) {
        if (state.current !== null) state.current += text.slice(at);
        break;
      }
      if (state.current !== null) {
        state.current += text.slice(at, next);
        if (state.current.trim() !== "") {
          const record = readRecord(state.current);
          if (record) onRecord(record);
        }
      }
      state.current = "";
      at = next + 1;
    }
  };
  for await (const chunk of child.stdout ?? []) {
    feed(decoder.decode(chunk as Buffer, { stream: true }));
  }
  feed(decoder.decode());
  if (state.current !== null && state.current.trim() !== "") {
    const record = readRecord(state.current);
    if (record) onRecord(record);
  }
  const code = await new Promise<number>((resolveExit) => {
    child.on("close", (value) => resolveExit(value ?? 1));
  });
  if (code !== 0) {
    const message = Buffer.concat(stderr).toString("utf8").trim();
    throw new ExitError(USAGE_EXIT, message || `git log exited with ${code}`);
  }
}

export async function readGitHistory(options: GitOptions): Promise<History> {
  const repo = resolve(options.repo);
  const branch = resolveBranch(repo, options.branch);
  const declaredLeftOutPaths = parseAttributes(repo);
  const args = [
    "-C",
    repo,
    "-c",
    "core.quotepath=false",
    "log",
    "--first-parent",
    "--reverse",
    "--date=unix",
    `--format=${FORMAT}`,
    "--diff-merges=first-parent",
    "--unified=0",
    "-M",
    "--no-color",
    "--no-ext-diff",
    "-p",
    `--until=${isoFromMs(options.until)}`,
    ...(options.since === undefined
      ? []
      : [`--since=${isoFromMs(options.since)}`]),
    branch,
  ];
  const records: CommitRecord[] = [];
  await streamGitLog(repo, args, (record) => records.push(record));
  const changes = unitize(records).filter((c) => c.mergedAt <= options.until);
  return {
    repository: options.repository ?? basename(repo),
    branch,
    cut: options.until,
    changes,
    declaredLeftOutPaths,
  };
}

/** Parse a captured `git log` stream (used by tests of the parser). */
export function parseGitLog(text: string): Change[] {
  return unitize(recordsFromText(text));
}
