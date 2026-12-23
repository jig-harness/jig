import {
  WORK_DIFF_FILES,
  WORK_DIFF_LINES,
  WORK_DIFF_PATH_LENGTH,
  type WorkDiffPreview,
} from "@jig/protocol/work-diff";

export interface PullDiffTarget {
  readonly repositoryId: string;
  readonly prNumber: number;
}
export type PullDiffReader = (
  pull: PullDiffTarget,
  signal: AbortSignal,
) => Promise<WorkDiffPreview | undefined>;

type File = NonNullable<WorkDiffPreview["files"]>[number];

const HEADER = "diff --git ";
const ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

/** Git quotes a path containing tabs, line breaks or non-ASCII bytes. */
function gitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const chunks = raw.slice(1, -1).match(/\\(?:[0-7]{3}|.)|[^\\]+/g) ?? [];
  return Buffer.concat(
    chunks.map((chunk) => {
      if (!chunk.startsWith("\\")) return Buffer.from(chunk);
      const code = chunk.slice(1);
      return code.length === 3
        ? Buffer.from([Number.parseInt(code, 8)])
        : Buffer.from(ESCAPES[code] ?? code);
    }),
  ).toString("utf8");
}

function samePath(header: string): string {
  // Without a rename or copy, both halves name the same path, even if it
  // contains spaces and strings like " b/". Git quotes both sides alike.
  const length = (header.length - 1) / 2;
  const old = gitPath(header.slice(0, length));
  const next = gitPath(header.slice(length + 1));
  return old.startsWith("a/") &&
    next.startsWith("b/") &&
    old.slice(2) === next.slice(2)
    ? next.slice(2)
    : "";
}

function movedPaths(metadata: readonly string[], header: string) {
  const prior = metadata.find((line) => /^(rename|copy) from /.test(line));
  const next = metadata.find((line) => /^(rename|copy) to /.test(line));
  return {
    path: next
      ? gitPath(next.replace(/^(rename|copy) to /, ""))
      : samePath(header),
    oldPath: prior ? gitPath(prior.replace(/^(rename|copy) from /, "")) : "",
  };
}

function previewFile(part: string, remaining: number) {
  const [header = "", ...lines] = part.slice(HEADER.length).split("\n");
  if (lines.at(-1) === "") lines.pop();
  const hunkAt = lines.findIndex((line) => line.startsWith("@@ "));
  const metadata = hunkAt < 0 ? lines : lines.slice(0, hunkAt);
  const { path, oldPath } = movedPaths(metadata, header);
  if (!path || Math.max(path.length, oldPath.length) > WORK_DIFF_PATH_LENGTH)
    return undefined;
  const binary = metadata.some(
    (line) =>
      line === "GIT binary patch" || /^Binary files .+ differ$/.test(line),
  );
  const hunkLines = hunkAt < 0 ? [] : lines.slice(hunkAt);
  const used = Math.min(remaining, hunkLines.length);
  const hunk = hunkLines.slice(0, used).join("\n");
  return {
    file: {
      path,
      binary,
      ...(oldPath ? { oldPath } : {}),
      ...(hunk ? { hunk } : {}),
    },
    used,
    truncated: used < hunkLines.length,
  };
}

/** Consume only whole lines from the prefix. Git marks binary changes in
 * metadata and puts the unescaped signs on every text hunk line. */
export function parsePullDiff({
  text,
  truncated,
}: {
  readonly text: string;
  readonly truncated: boolean;
}): WorkDiffPreview | undefined {
  const whole = truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
  if (whole && !whole.startsWith(HEADER)) return undefined;
  // Git ends records with LF. Other line separators can occur inside hunks.
  const parts = whole.split(/(?<=\n)(?=diff --git )/).filter(Boolean);
  const files: File[] = [];
  let remaining = WORK_DIFF_LINES;
  for (const part of parts.slice(0, WORK_DIFF_FILES)) {
    const preview = previewFile(part, remaining);
    if (!preview) {
      truncated = true;
      continue;
    }
    remaining -= preview.used;
    truncated ||= preview.truncated;
    files.push(preview.file);
  }
  return { files, truncated: truncated || parts.length > WORK_DIFF_FILES };
}
