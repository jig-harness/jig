/**
 * `answer <key> --approve|--choose <option>` to a need's decision other
 * than a drive's park (`shared/decisions/station.ts`): a follow-up's, a
 * pickup's, or the dispatcher's own framing of a stopped drive, a checkout
 * that holds a branch or a stuck launch record. The decision is read from
 * this machine's newest line (`dispatch/lib/line-store.ts`), as the
 * dashboard and `jig ask --waiting` read it, and the answer is the comment
 * a person could type by hand: `answer <key>: approve [<digest>]` or
 * `answer <key>: choose <option> [<digest>]`, with a `note <key>:` line
 * when `--note` gives one, on the need's pull request, or on its item where
 * the items are the forge's issues; an item of another tracker takes it
 * through the tracker (`answer-tracker.ts`). The tick on the host that owns
 * the repository reads it (`dispatch/lib/station-answers.ts`) and carries
 * out the option once.
 *
 * Checked before the write: the line holds a need of this address whose
 * decision has this key; the answer is a structured form (the tick carries
 * out an option, not words); the option is one the decision offers; and the
 * send names the digest the person read (`--decision`, which `--dry-run`
 * prints), which must still be the decision's.
 */
import { sendVia } from "./via.ts";
import { ok, type Outcome } from "../../shared/outcome.ts";
import { stationSendCommand } from "../../shared/decisions/station.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { readLine } from "../../dispatch/lib/line-store.ts";
import type {
  LineDecision,
  LineNeed,
} from "../../dispatch/lib/dashboard-contract.ts";
import {
  answerComment,
  answerLine,
  postAnswerComment,
  type StructuredParts,
} from "../../skills/drive-pr/scripts/lib/answer-comment.ts";
import { stationItem } from "../../dispatch/lib/station-answers.ts";
import type { AskContext } from "../../ask/lib/station.ts";
import type { AnswerRequest } from "./answer-request.ts";
import { optionInFull, resolveChoice } from "./answer-choice.ts";
import { asFlag, type Sender, TICK } from "./answer-parks.ts";
import { type Planned, refused } from "./plan.ts";
import { currentIso } from "../../shared/time.ts";

type OneAnswer = Extract<AnswerRequest, { all: false }>;

/** The target a need of `ctx`'s address has on the line. */
function targetOf(ctx: AskContext): string {
  return ctx.address.station === "pickup"
    ? ctx.address.key
    : `PR #${ctx.address.key}`;
}

/** The repository and number the answer comment goes on: the pull request, or the forge issue the need links to. */
function postTarget(
  ctx: AskContext,
  need: LineNeed,
): { repo: string; number: number } | null {
  if (need.pr !== null) return { repo: ctx.address.repo, number: need.pr };
  const issue = /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(
    need.url ?? "",
  );
  return issue === null
    ? null
    : { repo: issue[1] ?? "", number: Number(issue[2]) };
}

/** The needs of `ctx`'s address in this machine's newest line, or why there is no line to read. */
export function lineNeeds(ctx: AskContext): LineNeed[] | string {
  const root = ctx.dispatcher;
  if (root === null)
    return "this machine never dispatched, so it has no line to read the need's decision from; answer on the host that dispatches the repository";
  const line = readLine(root);
  if (!line.ok)
    return `the decision cannot be read from this machine's line: ${line.failure.reason}`;
  if (line.value === null)
    return "the decision cannot be read from this machine's line: no tick has written one yet";
  const target = targetOf(ctx);
  return line.value.needs.filter(
    (n) => n.repo === ctx.address.repo && n.target === target,
  );
}

/**
 * The plan of an answer to a need's decision keyed `request.key`, or
 * `null` when a drive's address has no such need, so its parks answer it.
 */
export function planStationAnswer(
  ctx: AskContext,
  request: OneAnswer,
  sender: Sender,
): Planned | null {
  const drive = ctx.address.station === "drive";
  const needs = lineNeeds(ctx);
  if (typeof needs === "string") return drive ? null : refused(needs);
  const keyed = answerable(needs);
  const found = keyedDecision(needs, request.key);
  if (found !== undefined)
    return planFound(ctx, request, sender, found.need, found.decision);
  if (drive) return null;
  const keys =
    keyed.length === 0
      ? ""
      : `; its keys are ${keyed.map((k) => k.decision.key).join(", ")}`;
  return refused(
    `${ctx.name} has no need waiting on a decision keyed ${request.key} in this machine's newest line${keys}`,
  );
}

/** Each decision of `needs` a person answers, with its need. */
function answerable(
  needs: readonly LineNeed[],
): Array<{ need: LineNeed; decision: LineDecision }> {
  return needs.flatMap((n) =>
    n.decisions
      .filter((d) => d.answer !== undefined)
      .map((d) => ({ need: n, decision: d })),
  );
}

/** The decision of `needs` keyed `key`, with its need. */
export function keyedDecision(
  needs: readonly LineNeed[],
  key: string,
): { need: LineNeed; decision: LineDecision } | undefined {
  return answerable(needs).find(
    (k) => k.decision.key.toLowerCase() === key.toLowerCase(),
  );
}

/** Why the answer cannot be sent to `decision` as it stands; `null` when it can. */
function answerFault(
  request: OneAnswer,
  sender: Pick<Sender, "dryRun">,
  decision: LineDecision,
): string | null {
  const { key } = request;
  const digest = decision.digest;
  if (digest === undefined)
    return `${key}'s decision has no digest to bind an answer to`;
  if (request.decision !== undefined && request.decision !== digest)
    return `--decision ${request.decision} is not the digest of ${key}'s decision now: its facts changed since you read it, and nothing is sent; run the dry run again and send the command it prints`;
  if (request.decision === undefined && !sender.dryRun)
    return "name the decision you read: run this with --dry-run, read the option it shows, then send the command it prints, which names the decision's digest with --decision";
  return null;
}

/**
 * Why `request` cannot answer `decision`, told before anything is read:
 * the person's own words (the tick carries out an option), or a digest
 * that does not bind it; `null` when it can.
 */
export function requestFault(
  request: OneAnswer,
  sender: Pick<Sender, "dryRun">,
  decision: LineDecision,
): string | null {
  if (request.form.kind === "free") return wordsFault(request.key);
  return answerFault(request, sender, decision);
}

const wordsFault = (key: string) =>
  `the tick carries out an option of ${key}'s decision, not words: answer with --approve or --choose, after a --dry-run shows the options and the digest`;

/** What a structured answer to a need's decision writes, wherever it goes. */
export interface StationChoice {
  /** The answer line, and the note line when there is a note. */
  lines: string[];
  text: string;
  parts: StructuredParts;
  /** The plan's detail rows: the decision, the option in full and, on a dry run, the command to send. */
  detail: Array<[string, string]>;
}

/** The lines `request` writes to `decision`, as `sender`; why not, for words or an option the decision does not offer. */
export function stationChoice(
  ctx: AskContext,
  request: OneAnswer,
  sender: Sender,
  decision: LineDecision,
): Outcome<StationChoice, "refused"> {
  const { key, form } = request;
  if (form.kind === "free") return refused(wordsFault(key));
  const digest = decision.digest ?? "";
  const item = stationItem(decision);
  const resolved = resolveChoice(
    item,
    form,
    request.note,
    sender.login,
    decision.answer?.framedBy === "dispatcher",
  );
  if (!resolved.ok) return resolved;
  const { option, recommended, text, parts } = resolved.value;
  const command = `${stationSendCommand(
    { address: ctx.name },
    key,
    form.kind === "approve"
      ? { form: "approve" }
      : { form: "choose", option: option.name },
    digest,
    request.note,
  )}${asFlag(sender)}`;
  return ok({
    lines: [
      answerLine(key, text),
      ...(parts.note === undefined ? [] : [`note ${key}: ${parts.note}`]),
    ],
    text,
    parts,
    detail: [
      ["decision", digest],
      ["option", optionInFull(option, recommended)],
      ...(sender.dryRun
        ? ([["send", command]] as Array<[string, string]>)
        : []),
    ],
  });
}

function planFound(
  ctx: AskContext,
  request: OneAnswer,
  sender: Sender,
  need: LineNeed,
  decision: LineDecision,
): Planned {
  const fault = requestFault(request, sender, decision);
  if (fault !== null) return refused(fault);
  const chosen = stationChoice(ctx, request, sender, decision);
  if (!chosen.ok) return chosen;
  const { lines, text, parts, detail } = chosen.value;
  const posted = postTarget(ctx, need);
  if (posted === null)
    return refused(
      `${need.target} links to no pull request or forge issue to answer on`,
    );
  const { key } = request;
  return ok({
    address: ctx.name,
    repo: ctx.address.repo,
    verb: "answer",
    writesAs: sender.writesAs,
    record: `a comment on ${posted.repo}#${posted.number}: ${lines.map((l) => `"${l}"`).join(" and ")}, with the record envelope naming ${sender.login} and this host (as a digest), the decision's digest and the option chosen in a hidden marker`,
    where: need.url ?? `${posted.repo}#${posted.number}`,
    reader: STATION_READER(ctx),
    tick: TICK,
    undo: STATION_UNDO,
    notice:
      "the tick acts only on an answer that names the decision's digest, by a person the forge vouches for, and only when every person's latest answer chooses the same option",
    detail,
    write: async () => {
      const body = answerComment(
        key,
        text,
        posted.number,
        localWriter("forge", sender.login),
        currentIso(),
        parts,
        sendVia(),
      );
      const written = await postAnswerComment(posted.repo, posted.number, body);
      return written.ok ? ok(written.value ?? need.url ?? "") : written;
    },
  });
}

/** The reader of an answer to a need's decision. */
export const STATION_READER = (ctx: AskContext) =>
  `the dispatcher's next tick on the host that owns ${ctx.address.repo}, which carries out the option once, after checking again that it still may`;

/** How an answer to a need's decision is taken back. */
export const STATION_UNDO =
  "until the tick acts on it, delete the comment, or answer again: your latest answer is the one that counts; once the tick has acted, its step stands";
