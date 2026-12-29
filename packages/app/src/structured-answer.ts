// Scope: a person's answer to a parked decision as one comment, and the
// checks a decision passes before Relay offers its options. Stations read the
// same bytes the plugin's writer produces (plugin/protocol/needs-and-answers.md).
// packages/ cannot import the plugin, so
// tools/packages/relay-answer-record.test.ts holds the two writers equal.
import type { ViewerDecision, ViewerInboxItem } from "@jig/protocol/contract";

const ANSWER_TEXT_MAX = 500;
const DECISION_BYTES_MAX = 8_192;
const MARKER = "<!-- jig-send-answer\n";
const MARKER_END = "\n-->";
/** The host the record names when a person's browser wrote it. */
const BROWSER_HOST = "dashboard (browser)";

type Option = ViewerDecision["framing"]["call"]["options"][number];

/** The pick of an answer in the person's own words. No option has this id:
 * the contract allows letters and digits only. */
export const IN_WORDS = "in-words";

export interface Pick {
  /** An option's id, or `IN_WORDS`, whose `note` is then the whole answer. */
  readonly optionId: string;
  readonly note: string;
}

/** A digest-shaped token a station counts as naming a framing. */
const DIGEST_CLAIM = /(?:^|\s)\[[0-9a-f]{12}\](?=\s|$|[.,;:!?])/;

/** The spelling rules stations apply to an answer and to an option's name. */
export function normalizeAnswer(text: string): string {
  let plain = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replaceAll("*", "_");
  for (let before = ""; before !== plain; ) {
    before = plain;
    plain = plain.replace(/`|__/g, "");
  }
  return plain.replace(/\s+/g, " ").trim().replace(/[.!]$/, "").trimEnd();
}

function isControl(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** Why one line of an answer cannot be sent, or `undefined` when it can. */
export function lineFault(text: string): string | undefined {
  const chars = [...text];
  if (
    chars.some(isControl) ||
    /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(
      // An emoji may hold a joiner or a selector of its own.
      text.replace(/\p{RGI_Emoji}/gv, ""),
    )
  )
    return "Use one line without control characters.";
  if (text.includes("<!--")) return "Remove the hidden marker (<!--).";
  return chars.length > ANSWER_TEXT_MAX
    ? `Use at most ${ANSWER_TEXT_MAX} characters.`
    : undefined;
}

/** A GitHub issue number from a tracker key, when the key is one. */
export function issueNumber(ref: {
  readonly namespace: string;
  readonly issueKey: string;
}): number | undefined {
  const { namespace, issueKey } = ref;
  const prefixed = [`${namespace}/`, `${namespace}:`].find((prefix) =>
    issueKey.toLowerCase().startsWith(prefix.toLowerCase()),
  );
  const key = prefixed ? issueKey.slice(prefixed.length) : issueKey;
  return /^[1-9]\d{0,8}$/.test(key) ? Number(key) : undefined;
}

function destinationKeys(decision: ViewerDecision): {
  stations: readonly string[];
  keys: readonly string[];
} {
  const { destination } = decision;
  if (destination.kind === "pull")
    return {
      stations: ["drive", "followup"],
      keys: [String(destination.prNumber)],
    };
  const number = issueNumber(destination.issueRef);
  return {
    stations: ["pickup"],
    keys: [
      destination.issueRef.issueKey,
      ...(number === undefined ? [] : [String(number)]),
    ],
  };
}

function receiverMatches(item: ViewerInboxItem, decision: ViewerDecision) {
  const address = /^([a-z]+)@([^#\s]+)#(\S+)$/.exec(decision.receiver);
  if (!address) return false;
  const [, station = "", repo = "", key = ""] = address;
  const { stations, keys } = destinationKeys(decision);
  return (
    stations.includes(station) &&
    repo.toLowerCase() === item.repoId &&
    keys.includes(key.replace(/^#/, "")) &&
    (decision.destination.kind !== "pull" ||
      decision.destination.repoId === item.repoId)
  );
}

function optionsFault(decision: ViewerDecision): boolean {
  const { options, recommended, question } = decision.framing.call;
  const names = new Set(options.map(({ name }) => normalizeAnswer(name)));
  const ids = new Set(options.map(({ id }) => id));
  return (
    /[\r\n]/.test(question) ||
    !question.endsWith("?") ||
    names.has("") ||
    names.size !== options.length ||
    ids.size !== options.length ||
    !ids.has(recommended) ||
    options.some(
      ({ name }) =>
        lineFault(`choose ${name} [${decision.framingDigest}]`) !== undefined ||
        name.toLowerCase().includes("<redacted>"),
    )
  );
}

/**
 * The card's decision when every part of it agrees, or why Relay offers no
 * choice. The stored digest is carried, never recomputed from shown text.
 */
export function answerable(
  item: ViewerInboxItem,
): { decision: ViewerDecision } | { fault: string } {
  const { decision } = item;
  if (item.category !== "needs-decision" || !decision)
    return { fault: "Open the source to settle this one." };
  if (
    decision.occurrenceId !== item.occurrenceId ||
    decision.questionDigest !== item.questionDigest ||
    !receiverMatches(item, decision)
  )
    return { fault: "The question's destination could not be verified." };
  const bytes = new TextEncoder().encode(JSON.stringify(decision.framing));
  if (bytes.byteLength > DECISION_BYTES_MAX || optionsFault(decision))
    return { fault: "The question's choices could not be verified." };
  return { decision };
}

/** The recommended option first, then the others in the decision's order. */
export function orderedOptions(decision: ViewerDecision): Option[] {
  const { options, recommended } = decision.framing.call;
  return [
    ...options.filter(({ id }) => id === recommended),
    ...options.filter(({ id }) => id !== recommended),
  ];
}

function choice(decision: ViewerDecision, optionId: string) {
  const { options, recommended } = decision.framing.call;
  const option = options.find(({ id }) => id === optionId);
  if (!option) return undefined;
  return {
    option: option.name,
    form: option.id === recommended ? "approve" : "choose",
  } as const;
}

/** The retired spelling a `hold` option still answers to, as the stations read
 * it in `optionNameMatches` (plugin/shared/decisions/answer-normalize.ts): each
 * retired name names only the other. */
function retiredHoldNames(name: string): readonly string[] {
  if (name === "Leave it to me") return ["I'll handle it — hide this card"];
  if (name === "I'll handle it — hide this card") return ["Leave it to me"];
  return [];
}

/** Whether stations would read `text` as `approve` or `choose <option>`. As
 * theirs, the named option is normalized once more after the form's. */
function readsAsChoice(decision: ViewerDecision, text: string): boolean {
  const said = normalizeAnswer(text);
  if (said === "approve") return true;
  if (!said.startsWith("choose ")) return false;
  const named = normalizeAnswer(said.slice("choose ".length));
  return decision.framing.call.options.some(
    ({ id, name }) =>
      normalizeAnswer(name) === named ||
      (id === "hold" &&
        retiredHoldNames(name).some(
          (spelling) => normalizeAnswer(spelling) === named,
        )),
  );
}

/** Why `pick` cannot be sent as an answer to `decision`, or `undefined`. */
export function answerFault(
  decision: ViewerDecision,
  pick: Pick,
): string | undefined {
  if (pick.optionId === IN_WORDS) {
    const text = pick.note.trim();
    if (!text) return "Write your answer first.";
    if (readsAsChoice(decision, text))
      return "These words choose an option. Pick that option instead.";
    if (DIGEST_CLAIM.test(normalizeAnswer(text)))
      return "Remove the bracketed digest: Jig adds the one you answer.";
    // Stations cap what follows `answer <key>:`, the digest included.
    return lineFault(`${text} [${decision.framingDigest}]`);
  }
  if (!choice(decision, pick.optionId)) return "Choose an option first.";
  return answerLines(decision, pick).map(lineFault).find(Boolean);
}

/** The visible lines of an answer, the part a person reads before sending:
 * an answer in words is its one line, bound to the framing like a choice. */
export function answerLines(decision: ViewerDecision, pick: Pick): string[] {
  if (pick.optionId === IN_WORDS) {
    const text = pick.note.trim();
    return text
      ? [`answer ${decision.key}: ${text} [${decision.framingDigest}]`]
      : [];
  }
  const chosen = choice(decision, pick.optionId);
  if (!chosen) return [];
  const form =
    chosen.form === "approve" ? "approve" : `choose ${chosen.option}`;
  const note = pick.note.trim();
  return [
    `answer ${decision.key}: ${form} [${decision.framingDigest}]`,
    ...(note ? [`note ${decision.key}: ${note}`] : []),
  ];
}

/** The whole comment: the answer lines, then the record that names its writer. */
export function answerComment(
  decision: ViewerDecision,
  pick: Pick,
  login: string,
  at: string,
): string {
  const { destination } = decision;
  // An answer in words carries its digest in its line, as the plugin writes it.
  const structured =
    pick.optionId === IN_WORDS
      ? {}
      : {
          decision: decision.framingDigest,
          choice: choice(decision, pick.optionId),
        };
  const record = JSON.stringify({
    kind: "drive-answer",
    v: 1,
    key: `answer:${decision.key}`,
    writer: { login, host: BROWSER_HOST },
    at,
    ...(destination.kind === "pull" ? { pr: destination.prNumber } : {}),
    ...structured,
  })
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  return `${answerLines(decision, pick).join("\n")}\n\n${MARKER}${record}${MARKER_END}`;
}

/** The visible answer lines for `decision` in a comment, spelled as a station reads them. */
function writtenLines(body: string, decision: ViewerDecision): string[] {
  const text = body.replaceAll("\r", "").split("<!--")[0] ?? "";
  const words = [`answer ${decision.key}:`, `note ${decision.key}:`];
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => words.some((word) => line.startsWith(word)))
    .map(normalizeAnswer);
}

export type Earlier = "none" | "same" | "different";

/** What `body` already answers to this framing, beside the answer about to be sent. */
export function earlierAnswer(
  body: string,
  decision: ViewerDecision,
  pick: Pick,
): Earlier {
  const written = writtenLines(body, decision);
  const answered = written.some(
    (line) =>
      line.startsWith("answer ") &&
      // A line with no digest is bound by its time alone, so it may count.
      (line.endsWith(`[${decision.framingDigest}]`) ||
        !/\[[0-9a-f]{12}\]$/.test(line)),
  );
  if (!answered) return "none";
  const mine = answerLines(decision, pick).map(normalizeAnswer);
  return mine.length === written.length &&
    mine.every((line, index) => line === written[index])
    ? "same"
    : "different";
}
