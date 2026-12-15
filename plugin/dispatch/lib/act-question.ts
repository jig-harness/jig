/**
 * The question a dashboard act answers: its durable identity, the framing on
 * show and the station that receives the answer, as the line this server
 * reads names them (`question-record.ts`). A request says which address and
 * key it answers and nothing more; an identity or a version it claims is
 * never read, so neither can stand for a question it does not answer.
 */
import { parseAddress } from "../../shared/address.ts";
import type { ActLine } from "./dashboard-act-log.ts";
import type { ActRequest } from "./dashboard-act-request.ts";
import type { SendRun } from "./dashboard-act-send.ts";
import { planRow } from "./dashboard-act-send.ts";
import type {
  ActAsked,
  AnswerSent,
  QuestionRecord,
} from "./line-evidence-contract.ts";
import { readLine } from "./line-store.ts";

/** An address in one spelling; `null` when it is not one. */
function canonical(address: string | null): string | null {
  const read = address === null ? null : parseAddress(address);
  return read === null || !read.ok
    ? null
    : JSON.stringify([
        read.value.station,
        read.value.repo?.toLowerCase(),
        read.value.key.replace(/^#/, "").toLowerCase(),
      ]);
}

/** The value `args` give `flag`, as its next argument or after `=`; `null` when they do not give it. */
function flagOf(args: readonly string[], flag: string): string | null {
  const at = args.findIndex(
    (arg) => arg === flag || arg.startsWith(`${flag}=`),
  );
  const found = args[at];
  if (found === undefined) return null;
  return found === flag ? (args[at + 1] ?? null) : found.slice(flag.length + 1);
}

/** Whether an act with `args` answers `record` as it is framed on the line: not where it binds itself to another framing, which the station then checks for itself. */
function answersFraming(
  args: readonly string[],
  { version }: QuestionRecord,
): boolean {
  const bound = flagOf(args, "--decision");
  return bound === null || bound === version;
}

/** What `act` says of the question it answers: nothing for another verb, for an answer to several questions at once (`--all`, with or without a key), and where the line names none; why, where the line itself did not read. */
export function actQuestion(root: string, act: ActRequest): ActAsked {
  if (act.verb !== "answer" || act.args.includes("--all")) return {};
  const line = readLine(root);
  if (!line.ok) {
    console.error(
      `jig dispatch dashboard: the question an act answers was not read: ${line.failure.reason}`,
      line.failure.cause ?? "",
    );
    return { questionUnread: line.failure.reason };
  }
  const to = canonical(act.address);
  const records = (line.value?.needs ?? [])
    .flatMap((need) => need.decisions)
    .filter((decision) => decision.key === act.args[0])
    .flatMap((decision) => decision.questionRecord ?? [])
    .filter((record) => canonical(record.receiver) === to);
  const [record] = records;
  if (
    record === undefined ||
    records.length > 1 ||
    !answersFraming(act.args, record)
  )
    return {};
  const { id, version, receiver } = record;
  return { question: { id, version, receiver } };
}

/** What an answer that was sent says of itself: who sent it, by the login the front vouched for, and no receipt. The station that takes it writes that. */
export function sentAnswer(
  line: ActLine,
  ran: SendRun,
): { sent: AnswerSent; receipt: null } | Record<string, never> {
  if (line.verb !== "answer" || ran.exit !== 0 || line.tailnetLogin === null)
    return {};
  return {
    sent: {
      actor: line.tailnetLogin,
      authenticatedBy: "tailnet",
      at: line.at,
      // An approval or free text names no option: its words are the answer.
      option: flagOf(line.args ?? [], "--choose"),
      url: planRow(ran.stdout, "sent"),
    },
    receipt: null,
  };
}
