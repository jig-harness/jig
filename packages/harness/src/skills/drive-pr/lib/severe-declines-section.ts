/**
 * What the ready comment says of the severe findings this drive declined:
 * each with its link, the answer and who ruled, and apart from them the
 * declined findings whose severity no format could read. The person who
 * merges reads here what no fix and no reviewer stands behind.
 */
import { readDriveState } from "./driver/rearm.ts";
import { reconcileDeclines } from "./state/admit-answer.ts";
import type { SevereDecline } from "./state/severe-decline-model.ts";

/** The finding as a link, or its key where no link was read. */
const finding = (e: SevereDecline): string =>
  /^https:\/\/[^\s()<>]+$/.test(e.url)
    ? `[the ${e.kind === "thread" ? "review thread" : "summary finding"}](${e.url})`
    : `\`${e.key.replaceAll("`", "")}\``;

const SEVERITY: Record<SevereDecline["severity"], string> = {
  blocker: "blocker",
  high: "high",
  edited: "treated as severe, because another login edited its text",
  unknown: "severity not readable",
};

function ruler(e: SevereDecline): string {
  switch (e.ruledBy) {
    case "arbiter":
      return "ruled by the review arbiter";
    case "session":
      return "ruled by the calling session itself, with no separate arbiter";
    case "person":
      return /^https:\/\/[^\s()<>]+$/.test(e.answerUrl ?? "")
        ? `[decided by a person](${e.answerUrl})`
        : "decided by a person";
    default:
      return "no ruling recorded";
  }
}

const line = (e: SevereDecline): string =>
  `- ${finding(e)} (${SEVERITY[e.severity]}): ${e.status === "pending" ? "attempted" : "answered"} \`${e.outcome}\`, ${ruler(e)}`;

const SEVERE =
  "Severe findings this drive declined, for you to weigh before merging:";
const UNREAD =
  "Declined findings whose severity could not be read, so no ruling was asked for:";
const PENDING = "Decline attempts whose delivery could not be confirmed";
const UNAVAILABLE =
  "The drive state could not be read, so whether this drive declined severe findings is not known here: look for `rejected` and `wont-fix` answers before merging.";

/** Update the disclosure without changing the announcement's claim or other text. */
export function withDeclines(
  original: string,
  marker: string,
  section?: string,
): string {
  if (section === undefined) return original;
  let body = original.replace(`\n\n${UNAVAILABLE}`, "");
  if (section !== UNAVAILABLE)
    body = body.replace(
      new RegExp(
        `\n\n(?:${SEVERE}|${UNREAD}|${PENDING})\n\n- [^\n]+(?:\n- [^\n]+)*`,
        "g",
      ),
      "",
    );
  if (section === "") return body;
  const end = body.lastIndexOf(marker);
  return `${body.slice(0, end)}${section}\n\n${body.slice(end)}`;
}

/**
 * The section, or empty when nothing is to be listed. `declines` is `null`
 * when the drive state could not be read, which is said rather than read as
 * none.
 */
export function severeDeclinesSection(
  declines: readonly SevereDecline[] | null,
): string {
  if (declines === null) return UNAVAILABLE;
  const declined = declines.flatMap((e): SevereDecline[] => {
    if (e.status === "declined") return [e];
    // A later try was refused, but the earlier answer still stands.
    return e.status === "owed" && e.posted !== undefined
      ? [{ ...e, outcome: e.posted }]
      : [];
  });
  const severe = declined.filter((e) => e.severity !== "unknown");
  const unread = declined.filter((e) => e.severity === "unknown");
  const parts: string[] = [];
  if (severe.length > 0) parts.push(SEVERE, severe.map(line).join("\n"));
  if (unread.length > 0)
    parts.push(
      UNREAD,
      unread
        .map((e) => `- ${finding(e)}: answered \`${e.outcome}\``)
        .join("\n"),
    );
  const pending = declines.filter((e) => e.status === "pending");
  if (pending.length > 0) parts.push(PENDING, pending.map(line).join("\n"));
  return parts.join("\n\n");
}

export async function readDeclinesSection(pr: string): Promise<string> {
  const state = await readDriveState(pr);
  return severeDeclinesSection(
    state === null
      ? null
      : await reconcileDeclines(pr, state.severeDeclines ?? []),
  );
}
