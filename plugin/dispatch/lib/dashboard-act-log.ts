/**
 * The act log, `dashboard/acts.jsonl` under the state root: one JSON line
 * for every act the dashboard's act route ran (`jig send` without
 * `--dry-run`) and for every act request it refused (`dashboard-acts.ts`).
 * A plan that succeeds is not logged, since a dry run writes nothing. The
 * directory is created 0700 and the file 0600, so only the reader's user
 * (and root) reads who acted. `GET /acts` serves its newest lines.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "../../shared/guards.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";

/** How one act ended: `jig send` ran and exited 0, ran and did not, or the route refused the request. */
export type ActOutcome = "sent" | "failed" | "refused";

/** One line of the act log. */
export interface ActLine {
  /** When, in UTC to the millisecond. */
  at: string;
  /** The route asked: `plan` (a dry run) or `send`. */
  act: "plan" | "send";
  outcome: ActOutcome;
  /** The tailnet login the front named (`Tailscale-User-Login`), as given; `null` when it named none. */
  tailnetLogin: string | null;
  /** The address the front says the request came from (`X-Forwarded-For`); `null` when it gave none. */
  device: string | null;
  /** The login `jig send` writes as, from its plan's `writes as` row; `null` when not known. */
  forgeLogin: string | null;
  verb: string | null;
  address: string | null;
  args: string[] | null;
  /** The digest of the plan the act was confirmed against; `null` before there is one. */
  digest: string | null;
  /** `jig send`'s exit; `null` for a refusal or a send that did not finish. */
  exit: number | null;
  /** How to take the act back, as `jig send` printed it; `null` when it printed none. */
  undo: string | null;
  /** A refusal's or failure's code and reason. */
  code?: string;
  reason?: string;
}

/** The most lines `GET /acts` answers with. */
const SHOWN_ACTS = 200;

/** Where the act log of the state root `root` lives. */
export function actLogPath(root: string): string {
  return join(root, "dashboard", "acts.jsonl");
}

/** Append `line` to the act log at `path`, creating its directory 0700 and the file 0600. */
export function appendAct(
  path: string,
  line: ActLine,
): Outcome<void, "act-log-unwritable"> {
  return attempt(
    "act-log-unwritable",
    `the act log (${path}) cannot be written`,
    () => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      appendFileSync(path, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    },
  );
}

/** The act log's newest lines, newest last, at most `limit`; a line that does not read as one is skipped and counted. */
export function readActs(
  path: string,
  limit = SHOWN_ACTS,
): Outcome<{ acts: ActLine[]; skipped: number }, "act-log-unreadable"> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT")
      return ok({ acts: [], skipped: 0 });
    return failed("act-log-unreadable", "the act log cannot be read", cause);
  }
  const acts: ActLine[] = [];
  let skipped = 0;
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    const line = parsedLine(raw);
    if (line === null) skipped += 1;
    else acts.push(line);
  }
  return ok({ acts: acts.slice(-limit), skipped });
}

function parsedLine(raw: string): ActLine | null {
  const read = attempt("malformed", "", () => JSON.parse(raw) as unknown);
  if (!read.ok) return null;
  const value = read.value;
  return isRecord(value) &&
    typeof value.at === "string" &&
    (value.outcome === "sent" ||
      value.outcome === "failed" ||
      value.outcome === "refused")
    ? (value as unknown as ActLine)
    : null;
}
