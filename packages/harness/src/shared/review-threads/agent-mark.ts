/**
 * The hidden marker that says a review comment is an agent's own. An agent and
 * the person it works for can post under one login, so the login cannot tell
 * their comments apart, and neither can text either of them could type.
 *
 * The marker therefore carries a signature under a secret of this machine, over
 * the comment's own node ID and its text. Copied into another comment it names
 * the wrong ID; left on a comment whose text somebody edited it names the wrong
 * text. A comment on which it does not verify is a person's. A machine without
 * the secret verifies nothing, which leaves the thread to a person.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fail, failFrom } from "../../../../../plugin/shared/cli.ts";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import { jigHome } from "../../../../../plugin/shared/jig-home.ts";

export const AGENT_COMMENT_MARKER = "jig:agent-comment";

/** A finding an agent opened a thread with. */
interface FindingMark {
  readonly kind: "finding";
  readonly station: string;
  readonly run: string;
}

/** An agent's answer: the commit that fixed the finding, the test that failed before it. */
export interface AnswerMark {
  readonly kind: "answer";
  readonly commit: string;
  readonly test: string;
}

export type AgentMark = FindingMark | AnswerMark;

const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
export const isMarkName = (text: string): boolean => NAME.test(text);

const MARK_LINE = new RegExp(
  `^<!-- ${AGENT_COMMENT_MARKER} (?:finding station=(\\S+) run=(\\S+)|answer commit=([0-9a-f]{40}) test=(\\S+)) mac=([0-9a-f]{64}) -->$`,
);
const SECRET = /^[0-9a-f]{64}$/;

/** The text as signed: line endings and the blank end of a comment carry no meaning. */
const signedText = (body: string): string =>
  body.replace(/\r\n/g, "\n").trimEnd();

const secretPath = (): string => join(jigHome(), "agent-comment-secret");

function readSecret(): string | undefined {
  let text: string;
  try {
    text = readFileSync(secretPath(), "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    failFrom(error, 1, `cannot read ${secretPath()}`);
  }
  if (!SECRET.test(text))
    fail(1, `${secretPath()} does not hold an agent-comment secret`);
  return text;
}

/** The machine's secret, made on first use; of two first uses one wins for both. */
function ensureSecret(): string {
  const found = readSecret();
  if (found !== undefined) return found;
  const path = secretPath();
  mkdirSync(dirname(path), { recursive: true });
  const fresh = `${path}.${randomBytes(8).toString("hex")}`;
  writeFileSync(fresh, `${randomBytes(32).toString("hex")}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  try {
    linkSync(fresh, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    rmSync(fresh, { force: true });
  }
  return readSecret() ?? fail(1, `cannot create ${path}`);
}

const facts = (mark: AgentMark): string[] =>
  mark.kind === "finding"
    ? [mark.kind, mark.station, mark.run]
    : [mark.kind, mark.commit, mark.test];

const macOf = (
  secret: string,
  commentId: string,
  text: string,
  mark: AgentMark,
): string =>
  createHmac("sha256", secret)
    .update(
      JSON.stringify([AGENT_COMMENT_MARKER, commentId, ...facts(mark), text]),
    )
    .digest("hex");

/** `body` with this machine's marker for the comment `commentId` as its last line. */
export function markedBody(
  commentId: string,
  body: string,
  mark: AgentMark,
): string {
  const text = signedText(body);
  const mac = macOf(ensureSecret(), commentId, text, mark);
  const said =
    mark.kind === "finding"
      ? `finding station=${mark.station} run=${mark.run}`
      : `answer commit=${mark.commit} test=${encodeURIComponent(mark.test)}`;
  return `${text}\n\n<!-- ${AGENT_COMMENT_MARKER} ${said} mac=${mac} -->`;
}

function decoded(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    swallow(error, "a marker's test path is not encoded text");
    return null;
  }
}

function markOf(line: string): { mark: AgentMark; mac: string } | null {
  const [, station, run, commit, test, mac] = MARK_LINE.exec(line) ?? [];
  if (mac === undefined) return null;
  if (station !== undefined && run !== undefined)
    return { mark: { kind: "finding", station, run }, mac };
  const path = decoded(test ?? "");
  return commit === undefined || path === null
    ? null
    : { mark: { kind: "answer", commit, test: path }, mac };
}

/** What this machine's marker on the comment says, or null when there is none that verifies. */
export function verifiedMark(
  commentId: string | null,
  body: string | null,
): AgentMark | null {
  if (commentId === null || body === null) return null;
  const whole = signedText(body);
  const end = whole.lastIndexOf("\n");
  const found = markOf(whole.slice(end + 1));
  if (found === null) return null;
  const secret = readSecret();
  if (secret === undefined) return null;
  const expected = macOf(
    secret,
    commentId,
    signedText(whole.slice(0, Math.max(end, 0))),
    found.mark,
  );
  return timingSafeEqual(Buffer.from(expected), Buffer.from(found.mac))
    ? found.mark
    : null;
}
