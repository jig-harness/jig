/**
 * The act log, `dashboard/acts.jsonl` under the state root: one JSON line
 * for every act the dashboard's act route ran (`jig send` without
 * `--dry-run`) and for every act request it refused (`dashboard-acts.ts`).
 * A plan that succeeds is not logged, since a dry run writes nothing. The
 * directory is created 0700 and the file 0600, so only the reader's user
 * (and root) reads who acted. The file moves to `acts.jsonl.1` (replacing the
 * one before) past 4 MiB, so the log holds at most about two files, and
 * `GET /acts` reads only the last 256 KiB. `GET /acts` serves its newest lines.
 */
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "../../shared/guards.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { ActQuestion } from "./line-evidence-contract.ts";
import type {
  AnswerSubmissionState,
  InboxReceiver,
  StationReceiptState,
} from "./dashboard-relay-contract.ts";

/** How one act ended: `started` (written before `jig send` runs; a send with no later line did not finish or was not recorded), `jig send` ran and exited 0, ran and did not, or the route refused the request. */
export type ActOutcome = "started" | "sent" | "failed" | "refused";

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
  /** The answer comment `jig send` posted, from its plan's `sent` row; absent for another act or a send that posted none. */
  sentUrl?: string | null;
  /** The question it answers, as the server's own line named it when it was planned; absent for another act, for an answer to several questions or to another framing than the line's, and where the line named none. */
  question?: ActQuestion;
  /** Why the line did not say which question it answers: it did not read. */
  questionUnread?: string;
  /** A refusal's or failure's code and reason. */
  code?: string;
  reason?: string;
  /** Durable Inbox metadata attached to the act, when supplied. */
  questionId?: string;
  optionVersion?: string;
  receiver?: InboxReceiver;
  submissionState?: AnswerSubmissionState;
  receiptState?: StationReceiptState;
}

/** The most lines `GET /acts` answers with. */
const SHOWN_ACTS = 200;

/** The log is moved to `acts.jsonl.1`, replacing the one before, when it passes this size. */
const ROTATE_BYTES = 4 * 1024 * 1024;
/** `GET /acts` reads at most this many bytes from the end of the log. */
const TAIL_BYTES = 256 * 1024;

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
      const size = attempt("no-file", "", () => statSync(path).size);
      if (size.ok && size.value >= ROTATE_BYTES) renameSync(path, `${path}.1`);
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
    text = readTail(path);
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

/** The last `TAIL_BYTES` of the file, from its first whole line on. */
function readTail(path: string): string {
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

/** The tailnet login that sent each answer comment url, from the act log's sent lines. */
export function tailnetSenders(root: string): ReadonlyMap<string, string> {
  const read = readActs(actLogPath(root));
  if (!read.ok) return new Map();
  const senders = new Map<string, string>();
  for (const line of read.value.acts) {
    if (
      line.act === "send" &&
      line.outcome === "sent" &&
      line.tailnetLogin !== null &&
      typeof line.sentUrl === "string" &&
      line.sentUrl !== ""
    )
      senders.set(line.sentUrl, line.tailnetLogin);
  }
  return senders;
}

function parsedLine(raw: string): ActLine | null {
  const read = attempt("malformed", "", () => JSON.parse(raw) as unknown);
  if (!read.ok) return null;
  const value = read.value;
  return isRecord(value) &&
    typeof value.at === "string" &&
    (value.outcome === "started" ||
      value.outcome === "sent" ||
      value.outcome === "failed" ||
      value.outcome === "refused")
    ? (value as unknown as ActLine)
    : null;
}
