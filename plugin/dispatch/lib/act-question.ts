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
import type { ActQuestion, AnswerSent } from "./line-evidence-contract.ts";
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

/** The one question `act` answers; `null` for any other verb, for an answer to several at once, and where the line names none. */
export function actQuestion(root: string, act: ActRequest): ActQuestion | null {
  if (act.verb !== "answer") return null;
  const line = readLine(root);
  if (!line.ok || line.value === null) return null;
  const to = canonical(act.address);
  const records = line.value.needs
    .flatMap((need) => need.decisions)
    .filter((decision) => decision.key === act.args[0])
    .flatMap((decision) => decision.questionRecord ?? [])
    .filter((record) => canonical(record.receiver) === to);
  const [record] = records;
  return record === undefined || records.length > 1
    ? null
    : { id: record.id, version: record.version, receiver: record.receiver };
}

/** The option `args` name: the one after `--choose`; `null` for an approval or free text, whose words are the answer. */
function optionOf(args: readonly string[] | null): string | null {
  const at = args?.indexOf("--choose") ?? -1;
  return at === -1 ? null : (args?.[at + 1] ?? null);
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
      option: optionOf(line.args),
      url: planRow(ran.stdout, "sent"),
    },
    receipt: null,
  };
}
