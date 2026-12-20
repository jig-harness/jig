import { swallow } from "../../../../../plugin/shared/errors.ts";
import { OutboundError } from "../../../../../plugin/shared/outbound/failure.ts";
import { ghRunFailure } from "../../../../../plugin/shared/outbound/github.ts";
import {
  ghCall,
  type RunResult,
} from "../../../../../plugin/shared/drive/proc.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";
import type { LinkedPrReads, PullFact } from "./linked-pr.ts";

/** The most pull requests one search reads; a full page counts as unreadable. */
const SEARCH_LIMIT = 100;

const PULL_FIELDS = "number,url,state,baseRefName";

const PULL_STATES = new Set(["OPEN", "MERGED", "CLOSED"]);

function pullFact(v: unknown, repository: string): PullFact | null {
  if (typeof v !== "object" || v === null) return null;
  const p = v as Record<string, unknown>;
  return typeof p.number === "number" &&
    Number.isInteger(p.number) &&
    p.number > 0 &&
    typeof p.url === "string" &&
    p.url
      .toLowerCase()
      .startsWith(`https://github.com/${repository.toLowerCase()}/pull/`) &&
    typeof p.state === "string" &&
    PULL_STATES.has(p.state.toUpperCase()) &&
    typeof p.baseRefName === "string" &&
    p.baseRefName !== ""
    ? {
        number: p.number,
        url: p.url,
        state: p.state,
        baseRefName: p.baseRefName,
      }
    : null;
}

/** The JSON a successful `gh` call printed; `null`, with gh's error output on stderr, otherwise. */
function ghJson(r: RunResult, what: string): unknown {
  if (r.code !== 0) {
    console.error(
      `linked-pr.ts: ${what} failed: ${r.stderr.trim().slice(-400)}`,
    );
    return null;
  }
  try {
    return JSON.parse(r.stdout);
  } catch (err) {
    swallow(err, `${what} printed no JSON, so it reads as unreadable`);
    return null;
  }
}

/** One `gh` read from `root`, reporting a failure to the caller's hook. */
async function readGh(
  root: string,
  options:
    | { timeoutSec?: number; onFailure?: (err: unknown) => void }
    | undefined,
  args: string[],
): Promise<Awaited<ReturnType<typeof ghCall>>> {
  const r = await ghCall(args, {
    cwd: root,
    ...(options?.timeoutSec === undefined
      ? {}
      : { timeoutSec: options.timeoutSec }),
  });
  const failure = ghRunFailure(r);
  if (failure !== null)
    options?.onFailure?.(new OutboundError(failure.code, failure.reason));
  return r;
}

/** The reads through the tracker and the `gh` command, from `root`. */
export function forgeReads(
  tracker: Tracker,
  root: string,
  repository: string,
): LinkedPrReads {
  return {
    async comments(key, options) {
      try {
        return (await tracker.issueComments(key, options?.signal)).comments;
      } catch (err) {
        options?.onFailure?.(err);
        console.error(
          `linked-pr.ts: the comments of ${key} could not be read: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    },
    async search(term, options) {
      const r = await readGh(root, options, [
        "pr",
        "list",
        "--repo",
        repository,
        "--state",
        "all",
        "--search",
        `"${term}" in:body`,
        "--limit",
        String(SEARCH_LIMIT),
        "--json",
        `${PULL_FIELDS},body`,
      ]);
      const list = ghJson(r, `the search for pull requests naming ${term}`);
      if (!Array.isArray(list)) return null;
      if (list.length >= SEARCH_LIMIT) {
        console.error(
          `linked-pr.ts: the search for pull requests naming ${term} filled its ${SEARCH_LIMIT}-result page, so it may be incomplete`,
        );
        return null;
      }
      const pulls = list.map((v) => {
        const fact = pullFact(v, repository);
        const body = (v as Record<string, unknown> | null)?.body;
        return fact === null || typeof body !== "string"
          ? null
          : { ...fact, body };
      });
      return pulls.every((p) => p !== null) ? pulls : null;
    },
    async view(number, options) {
      const r = await readGh(root, options, [
        "pr",
        "view",
        String(number),
        "--repo",
        repository,
        "--json",
        `${PULL_FIELDS},body`,
      ]);
      const json = ghJson(r, `reading pull request #${number}`);
      const fact = pullFact(json, repository);
      const body = (json as Record<string, unknown> | null)?.body;
      return fact === null || typeof body !== "string"
        ? null
        : { ...fact, body };
    },
  };
}
