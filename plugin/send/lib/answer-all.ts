/**
 * `answer --all` approves each eligible item's recommendation or chooses
 * one option across items with the same decision digest. Each comment
 * goes through the same checks as a single answer.
 *
 * Eligible is an open item (no answer the readers count, and none disputed)
 * whose class the shared acts table (`shared/acts.ts`) lists as Decide by
 * name, with a framed decision that recommends an option and a decision
 * digest. Left out, and named with why: an answered or disputed item; an
 * item another person answered, stale or not, whose answer the person
 * should see by its key first; a
 * class whose act is Authorize (or Merge, or Reply); a class the table does
 * not list, a repository's own, which reads Decide only as a fallback; an
 * item with no framed decision or no recommendation; and a park from before
 * digests, which no set token can bind. Each of those is approved only by
 * its own key.
 *
 * Binding: the dry run lists each eligible item with its digest and prints
 * one set token, the first 12 hexadecimal characters of the SHA-256 of the
 * normalized form, selected option, note, and sorted `<key> <digest>` lines.
 * The real send must name it
 * (`--decision-set`); it reads the items again and refuses, writing
 * nothing, when the token it computes differs, so an item added or framed
 * again since the dry run is never approved unseen.
 *
 * The comments are posted in order. When the forge refuses one after
 * others were posted, the write reports a partial send (`PartSent`): the
 * links posted, and the items not sent and why, so the command prints what
 * it sent, wakes its reader and points to the dry run for the rest.
 */
import { sendVia } from "./via.ts";
import { createHash } from "node:crypto";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { listedActOfClass } from "../../shared/acts.ts";
import { localWriter } from "../../shared/records/writer.ts";
import {
  answerKeyFault,
  answerComment,
  answerLine,
  postAnswerComment,
} from "../../skills/drive-pr/scripts/lib/answer-comment.ts";
import { answerDecision } from "../../skills/drive-pr/scripts/lib/answer-forms.ts";
import type { ParkedItem } from "../../skills/drive-pr/scripts/lib/state/park-frame.ts";
import type { AskContext } from "../../ask/lib/station.ts";
import type { AllAnswers } from "./answer-request.ts";
import {
  optionInFull,
  type Resolved,
  resolveChoice,
  shellWord,
} from "./answer-choice.ts";
import {
  ANSWER_READER,
  answersTo,
  asFlag,
  earlierAnswer,
  type ReadParks,
  type Sender,
  READABLE_NOTICE,
  readParks,
  TICK,
} from "./answer-parks.ts";
import { type PartSent, type Planned, refused } from "./plan.ts";
import { currentIso } from "../../shared/time.ts";

interface Eligible {
  item: ParkedItem;
  digest: string;
  resolved: Resolved;
}

/**
 * The set token of `eligible`: what the person saw, as one value to name.
 * Sorted by code unit, a total order, so it depends only on the set.
 */
function decisionSetToken(
  eligible: ReadonlyArray<{ key: string; digest: string }>,
  request: Pick<AllAnswers, "form" | "note">,
): string {
  const lines = eligible
    .map((e) => `${e.key} ${e.digest}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const form =
    request.form.kind === "approve"
      ? "approve"
      : `choose ${request.form.option}`;
  const note = request.note ?? "";
  return createHash("sha256")
    .update([form, note, ...lines].join("\n"))
    .digest("hex")
    .slice(0, 12);
}

const classOf = (item: ParkedItem) =>
  item.class ?? answerDecision(item)?.class ?? null;

const sameDecision = (a: ParkedItem, b: ParkedItem) =>
  a.digest === b.digest && classOf(a) === classOf(b);

/** Why `item` is left out of `--all`, or its checked answer. */
function eligibility(
  item: ParkedItem,
  found: ReadParks,
  login: string,
  request: AllAnswers,
): string | Eligible {
  const keyFault = answerKeyFault(item.key);
  if (keyFault !== null) return keyFault;
  if (found.answered.some((v) => v.key === item.key))
    return "already answered; answer it by its key to change your answer";
  if (found.disputed.some((v) => v.item.key === item.key))
    return "its answers are disputed; answer it by its key";
  const others = answersTo(found, item.key)
    .filter((a) => a.author.toLowerCase() !== login.toLowerCase())
    .map((a) => `${a.author}${a.stale === true ? " (stale)" : ""}`);
  if (others.length > 0)
    return `another person answered it (${others.join(", ")}); answer it by its key, where the send shows their answer`;
  const cls = classOf(item);
  const act = listedActOfClass(cls);
  if (act === undefined)
    return `the acts table does not list ${cls === null ? "a park with no class" : `class ${cls}`} as Decide by name, so it is answered only by its own key`;
  if (act !== "Decide")
    return `its class asks a person to ${act}, so it is answered only by its own key`;
  if (item.digest === undefined)
    return "it has no decision digest (it was parked before digests), so no set token can bind it; answer it by its own key";
  const resolved = resolveChoice(item, request.form, request.note, login);
  if (!resolved.ok) return resolved.failure.reason;
  return { item, digest: item.digest, resolved: resolved.value };
}

type Row = [string, string];

function ambiguousChoice(
  request: AllAnswers,
  eligible: readonly Eligible[],
): boolean {
  if (request.form.kind !== "choose") return false;
  const first = eligible[0];
  return (
    first !== undefined &&
    eligible.some((e) => !sameDecision(first.item, e.item))
  );
}

/** Keep a shared choice within the named decision, even if another offers the same option. */
function sortItems(
  parked: readonly ParkedItem[],
  found: ReadParks,
  login: string,
  request: AllAnswers,
): Outcome<{ eligible: Eligible[]; leftOut: string[] }, "refused"> {
  const anchor = parked.find((item) => item.key === request.key);
  if (request.key !== undefined && anchor?.digest === undefined)
    return refused(`${request.key} names no parked decision with a digest`);
  const eligible: Eligible[] = [];
  const leftOut: string[] = [];
  for (const item of parked) {
    const e =
      anchor !== undefined && !sameDecision(anchor, item)
        ? "a different decision"
        : eligibility(item, found, login, request);
    if (typeof e === "string")
      leftOut.push(`${item.key} (${classOf(item) ?? "no class"}): ${e}`);
    else eligible.push(e);
  }
  if (ambiguousChoice(request, eligible))
    return refused(
      "more than one decision offers that option. Name one key to select its decision with answer <key> --all --choose <option> --dry-run",
    );
  return ok({ eligible, leftOut });
}

/** Why the send is not bound to the set the person read, or `null` when it is. */
function setFault(
  token: string,
  decisionSet: string | undefined,
  dryRun: boolean,
): string | null {
  if (decisionSet !== undefined && decisionSet !== token)
    return `the eligible items or a decision digest changed since the dry run that printed --decision-set ${decisionSet}, and nothing is sent; run the dry run again and read what it lists`;
  if (decisionSet === undefined && !dryRun)
    return "name the set you read: run this with --dry-run, read each item it lists, then send the command it prints, which names the set with --decision-set";
  return null;
}

/** What the plan shows after its rows: each item answered, each left out, the set token and, in a dry run, the command to send. */
function allDetail(
  eligible: readonly Eligible[],
  leftOut: readonly string[],
  token: string,
  send: string | null,
  request: AllAnswers,
): Row[] {
  const answers = eligible.map(
    (e) =>
      `${e.item.key} (${classOf(e.item)}) [${e.digest}]: ${optionInFull(e.resolved.option, e.resolved.recommended).replaceAll("\n", "\n    ")}`,
  );
  const rows: Row[] = [
    [
      request.form.kind === "approve" ? "approves" : "chooses",
      answers.join("\n"),
    ],
  ];
  if (request.note !== undefined) rows.push(["note", request.note]);
  if (leftOut.length > 0) rows.push(["left out", leftOut.join("\n")]);
  rows.push(["set", token]);
  if (send !== null) rows.push(["send", send]);
  return rows;
}

/** Post one answer per eligible item, in order: their links, or what was posted before one failed. */
async function postAll(
  repo: string,
  pr: number,
  fallback: string,
  eligible: readonly Eligible[],
  login: string,
): Promise<Outcome<string | PartSent, "refused">> {
  const links: string[] = [];
  for (const e of eligible) {
    const body = answerComment(
      e.item.key,
      e.resolved.text,
      pr,
      localWriter("forge", login),
      currentIso(),
      e.resolved.parts,
      sendVia(),
    );
    const posted = await postAnswerComment(repo, pr, body);
    if (!posted.ok) {
      const unsent = eligible
        .slice(links.length)
        .map((u) => u.item.key)
        .join(", ");
      const why = `${e.item.key}: ${posted.failure.reason}; not sent: ${unsent}`;
      return links.length === 0
        ? failed("refused", why)
        : ok({ sent: links.join("\n"), unsent: why });
    }
    links.push(posted.value ?? fallback);
  }
  return ok(links.join("\n"));
}

/** The plan for answering every eligible item, or why it is not sent. */
export async function planAnswerAll(
  ctx: AskContext,
  request: AllAnswers,
  sender: Sender,
): Promise<Planned> {
  const { login, writesAs, dryRun } = sender;
  const read = await readParks(ctx);
  if (!read.ok) return read;
  const { pr, doc, ledger, found } = read.value;
  const sorted = sortItems(ledger.parked, found, login, request);
  if (!sorted.ok) return sorted;
  const { eligible, leftOut } = sorted.value;
  if (eligible.length === 0)
    return refused(
      `no parked item of pull request ${pr} can be answered with --all${
        leftOut.length === 0 ? "; it has none" : `: ${leftOut.join("; ")}`
      }`,
    );
  const token = decisionSetToken(
    eligible.map((e) => ({ key: e.item.key, digest: e.digest })),
    request,
  );
  const fault = setFault(token, request.decisionSet, dryRun);
  if (fault !== null) return refused(fault);
  const lines = eligible.map(
    (e) => `"${answerLine(e.item.key, e.resolved.text)}"`,
  );
  const one = eligible.length === 1;
  const approve = request.form.kind === "approve";
  const key = request.key === undefined ? "" : ` ${shellWord(request.key)}`;
  const form =
    request.form.kind === "approve"
      ? "--approve"
      : `--choose ${shellWord(request.form.option)}`;
  const note =
    request.note === undefined ? "" : ` --note ${shellWord(request.note)}`;
  const earlier = eligible.flatMap((e) =>
    answersTo(found, e.item.key).map((a) =>
      earlierAnswer(a, `your answer to ${e.item.key}`),
    ),
  );
  return ok({
    address: ctx.name,
    repo: ctx.address.repo,
    verb: "answer",
    writesAs,
    earlier,
    record: `${one ? "a comment" : "one comment per item"} on pull request ${pr}: ${lines.join(", ")}, ${one ? "with" : "each with"} the record envelope naming ${login} and this host (as a digest), the decision's digest and the option chosen in a hidden marker`,
    where: doc.url,
    reader: ANSWER_READER,
    tick: TICK,
    undo: "none once the re-arm has read them; until then, delete a comment, or answer that item again by its key: your latest answer is the one that counts",
    notice: `${READABLE_NOTICE}; ${approve ? "each approves the option the item's decision recommends" : "each records your choice for the shared decision"} as your verdict on it${earlier.length > 0 ? "; an item with an earlier answer of yours shown above has it replaced, with any note it carried" : ""}`,
    detail: allDetail(
      eligible,
      leftOut,
      token,
      dryRun
        ? `jig send ${ctx.name} answer${key} --all ${form}${note} --decision-set ${token}${asFlag(sender)}`
        : null,
      request,
    ),
    write: () => postAll(ctx.address.repo, pr, doc.url, eligible, login),
  });
}
