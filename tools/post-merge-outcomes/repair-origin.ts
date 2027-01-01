import { parseRemote } from "../../plugin/shared/changelog/remote.ts";
import {
  parseRepairOrigin,
  type RepairOriginResult,
} from "../../plugin/shared/repair-origin.ts";

const PULL_LINK =
  /^https:\/\/([a-z0-9.-]+(?::[0-9]+)?)\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/i;
const REPOSITORY_PATH = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;

export function repairOriginPullLink(value: string) {
  const match = PULL_LINK.exec(value);
  const path = match?.[2];
  const number = match?.[3];
  if (!path || !number) return undefined;
  const url = URL.parse(value);
  return url
    ? { repository: `${url.host}/${path.toLowerCase()}`, number }
    : undefined;
}

export function repairRepositoryOf(remoteUrl: string): string | undefined {
  const remote = parseRemote(remoteUrl);
  if (!remote || !REPOSITORY_PATH.test(remote.path)) return undefined;
  const url = URL.parse(remoteUrl);
  const host =
    url?.protocol === "https:" || url?.protocol === "http:"
      ? url.host
      : remote.host;
  return `${host}/${remote.path.toLowerCase()}`;
}

function nextFence(line: string, open: string | undefined): string | undefined {
  const [, mark, info = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/s.exec(line) ?? [];
  if (open !== undefined)
    return mark?.startsWith(open) && /^[ \t]*$/.test(info) ? undefined : open;
  return mark && (mark[0] !== "`" || !info.includes("`")) ? mark : undefined;
}

/** Hide fenced lines while keeping their paragraph boundaries. */
function* bodyParagraphs(message: string): Generator<string[]> {
  let fence: string | undefined;
  let subject = true;
  let lines: string[] = [];
  for (const line of message.trimEnd().split(/\r\n?|\n/)) {
    const next = nextFence(line, fence);
    if (fence !== undefined || next !== undefined) {
      fence = next;
      lines.push("\0");
    } else if (/^[ \t]*$/.test(line)) {
      if (lines.length === 0) continue;
      if (!subject) yield lines;
      subject = false;
      lines = [];
    } else {
      lines.push(line);
    }
  }
  if (!subject && lines.length > 0) yield lines;
}

interface Trailer {
  key: string;
  parts: string[];
}

function trailerParagraph(lines: readonly string[]): Trailer[] {
  const trailers: Trailer[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line)) {
      const previous = trailers.at(-1);
      if (!previous) return [];
      previous.parts.push(line.trim());
      continue;
    }
    const match = /^([a-zA-Z0-9-]+)[ \t]*:([^\u2028\u2029]*)$/.exec(line);
    if (!match?.[1]) return [];
    trailers.push({
      key: match[1].toLowerCase(),
      parts: [(match[2] ?? "").trim()],
    });
  }
  return trailers;
}

function readValue(values: readonly string[]): RepairOriginResult {
  const value = values[0] ?? "";
  const ref = /^[^()\s]+/.exec(value)?.[0] ?? "";
  const extendedRef =
    values.length === 1 && (repairOriginPullLink(ref) || /^\d{7,}$/.test(ref));
  const statements = extendedRef ? [`#1${value.slice(ref.length)}`] : values;
  const trailers = statements.map(
    (statement) =>
      `Repair-Origin: ${statement.replace(/[\u2028\u2029]/g, " ")}`,
  );
  const result = parseRepairOrigin(`subject\n\n${trailers.join("\n")}`);
  if (extendedRef && result.ok && result.origin.kind === "change")
    return { ok: true, origin: { ...result.origin, change: ref } };
  return result;
}

export function parseLandingRepairOrigin(message: string): {
  statement: RepairOriginResult;
  correctionTarget?: string | null;
} {
  const values: string[] = [];
  const targets: string[] = [];
  for (const paragraph of bodyParagraphs(message)) {
    for (const { key, parts } of trailerParagraph(paragraph)) {
      if (key === "repair-origin") values.push(parts.join(" ").trim());
      if (key === "repair-origin-for") targets.push(parts.join(" ").trim());
    }
  }
  const [target] = targets;
  return {
    statement: readValue(values),
    ...(targets.length === 0
      ? {}
      : {
          correctionTarget:
            targets.length === 1 &&
            target &&
            /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(target)
              ? target
              : null,
        }),
  };
}
