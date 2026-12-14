import { nextText } from "../../dispatch/lib/next-owner.ts";
/**
 * An answer printed for a person. A record's own words are printed with
 * their control characters removed, so a comment cannot move the cursor,
 * clear the screen or hide a line; they are shown as data, never acted on.
 */
import type {
  AskAnswer,
  Holder,
  Last,
  SourceRead,
  ThreadEntry,
  WaitsOn,
} from "./answer.ts";
import type { SettledAnswer, WaitingAnswer } from "./waiting.ts";

/** `text` with every control character replaced by a space. */
export function printable(text: string): string {
  let out = "";
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    const control =
      c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
    out += control ? " " : ch;
  }
  return out;
}

function holderLines(holder: Holder | "none"): string[] {
  if (holder === "none") return ["none"];
  const head = [
    holder.stage,
    `on ${holder.host}`,
    holder.generation === null
      ? null
      : `driver generation ${holder.generation}`,
    `process ${holder.process}`,
  ]
    .filter((p): p is string => p !== null)
    .join(", ");
  const lines = [head, `(${holder.why})`];
  const local = holder.local;
  if (local !== undefined) {
    const parts = [
      local.account === undefined ? null : `account ${local.account}`,
      local.session === undefined ? null : `session ${local.session}`,
      local.record === undefined ? null : `launch record ${local.record}`,
      local.workspace === undefined ? null : `workspace ${local.workspace}`,
    ].filter((p): p is string => p !== null);
    if (parts.length > 0) lines.push(`${parts.join(", ")} (this machine's)`);
  }
  return lines;
}

function waitsLine(w: WaitsOn): string {
  if (w === "none") return "none";
  if ("waiting" in w) return `waiting: ${w.waiting}`;
  return `person: ${w.person} · ${w.needAct}${w.people?.length ? ` [${w.people.join(", ")}]` : ""} (${w.why})`;
}

/** The overlap reason: its text, then each piece of work it waits on with its kind, state and link. */
function overlapLines(o: NonNullable<AskAnswer["overlap"]>): string[] {
  return [
    o.text,
    ...o.on.map(
      (r) =>
        `${r.ref} (${r.kind}, ${r.state})${r.url === null ? "" : ` ${r.url}`}`,
    ),
  ];
}

function lastLine(last: Last | null): string {
  return last === null
    ? "none recorded"
    : `${last.class} at ${last.at}: ${last.reason} (from the ${last.from})`;
}

/** A report's free text on one line, since the card prints one field per line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The *Last run* line: the stage, when it ended, what it concluded and the next step it suggests. */
function lastRunLine(last: Last, station: string): string {
  const head = `${last.stage ?? station}, ended ${last.at}`;
  const report = last.report;
  if (report === undefined)
    return last.from === "launch claim"
      ? `${head}: its closing report stays on the host that ran it`
      : `${head}: no closing report was kept`;
  if (report.by === "none")
    return report.transcript === undefined
      ? `${head}: ended without a report`
      : `${head}: ended without a report; its transcript's copy is ${report.transcript}`;
  const next = report.suggested_next;
  const owner =
    next === undefined
      ? ""
      : next.owner === "person" && next.act !== undefined
        ? `person, ${next.act}`
        : next.owner;
  return [
    `${head}: ${oneLine(report.concluded ?? "concluded nothing")}`,
    next === undefined
      ? null
      : `suggested next: ${oneLine(next.step)} (${owner})`,
  ]
    .filter((p): p is string => p !== null)
    .join(" · ");
}

function sourceLine(s: SourceRead): string {
  const where = s.local === true ? " (this machine)" : "";
  return `${s.record}${where}: ${s.read ? "read" : "not read"}${s.detail === undefined ? "" : ` (${s.detail})`}`;
}

/** One thread entry as two lines: what it says, then the record it comes from. */
function entryLines(e: ThreadEntry): string[] {
  const where = e.record.url ?? e.record.path ?? "";
  const until = e.until === undefined ? "" : ` (off since ${e.until})`;
  const local = e.local ? " (this machine)" : "";
  return [
    printable(
      `    ${e.at}  ${e.kind.padEnd(8)} ${e.from} -> ${e.to}${local}: ${e.text}${until}`,
    ),
    `      ${e.record.kind}${where === "" ? "" : ` ${where}`}`,
  ];
}

/** The thread, and how many earlier entries its window left out. */
function threadLines(
  thread: readonly ThreadEntry[],
  omitted: number,
): string[] {
  const out = ["  thread"];
  if (thread.length === 0) out.push("    no entries");
  for (const e of thread) out.push(...entryLines(e));
  if (omitted > 0)
    out.push(
      `    ${omitted} earlier entr${omitted === 1 ? "y" : "ies"} left out; --since or --all shows them`,
    );
  return out;
}

/** The answer as lines a person reads. */
export function renderAnswer(a: AskAnswer): string {
  const field = (name: string, lines: string[]) =>
    lines.map((l, i) => `  ${(i === 0 ? name : "").padEnd(8)} ${printable(l)}`);
  const out = [
    `${a.address}${a.title === null ? "" : `  ${printable(a.title)}`}`,
    ...(a.url === null ? [] : [`  ${a.url}`]),
    ...field("holder", holderLines(a.holder)),
    ...field("state", [`${a.state}: ${a.stateDetail}`]),
    ...field("waitsOn", [waitsLine(a.waitsOn)]),
    ...(a.overlap === undefined
      ? []
      : field("overlap", overlapLines(a.overlap))),
    ...(a.footprint === undefined ? [] : field("footprint", [a.footprint])),
    ...(a.shadow === undefined
      ? []
      : field(
          "shadow",
          a.shadow.map(
            (v) => `shadow merge${v.read ? "" : " (failed read)"}: ${v.detail}`,
          ),
        )),
    ...field("last", [lastLine(a.last)]),
    ...(a.last === null
      ? []
      : field("last.next", [
          a.last.next == null ? "not recorded" : nextText(a.last.next),
        ])),
    ...(a.last === null
      ? []
      : field("last.run", [lastRunLine(a.last, a.station)])),
    ...field("sources", [
      ...a.sources.records.map(sourceLine),
      `forge calls ${a.sources.forgeCalls}, tracker calls ${a.sources.trackerCalls}`,
    ]),
  ];
  if (a.thread !== undefined)
    out.push(...threadLines(a.thread, a.threadOmitted ?? 0));
  return out.join("\n");
}

/** What waits on a person, as lines. */
export function renderWaiting(w: WaitingAnswer): string {
  if (w.tick === null) return w.unread ?? "there is no line to read";
  const head = `waiting on a person, as the tick ${w.tick.runId} found it at ${w.tick.finishedAt}:`;
  const unread = [
    ...incompleteLines(w.incomplete),
    ...trackerKeptLines(w.trackerKept),
  ];
  if (w.waiting.length === 0)
    return [
      head,
      w.incomplete.length === 0 && w.trackerKept.length === 0
        ? "  nothing"
        : "  none in what was read",
      ...unread,
    ].join("\n");
  return [
    head,
    ...w.waiting.flatMap((e) => [
      printable(
        `  ${e.address ?? `host: ${e.target}`}  ${e.act} · ${e.needAct}${e.people.length ? ` [${e.people.join(", ")}]` : ""}  since ${e.since}${e.title === null ? "" : `  ${e.title}`}`,
      ),
      printable(`    ${e.reason}`),
      ...e.questions.map((q) => printable(`    question: ${q}`)),
      ...(e.notice === null
        ? []
        : [printable(`    notice not delivered: ${e.notice}`)]),
      ...(e.url === null ? [] : [`    ${e.url}`]),
    ]),
    ...unread,
  ].join("\n");
}

/** What left the line recently, as lines. */
export function renderSettled(a: SettledAnswer): string {
  if (a.tick === null) return a.unread ?? "there is no line to read";
  const head = `settled in the last day, as the tick ${a.tick.runId} found it at ${a.tick.finishedAt}:`;
  if (a.settled.length === 0) return [head, "  nothing"].join("\n");
  return [
    head,
    ...a.settled.flatMap((e) => [
      printable(
        `  ${e.at}  ${e.repo} ${e.targets.join(", ")}  ${e.outcome === "left" ? "left" : `${e.outcome}, card open`}  by ${e.by}${e.who === null ? "" : ` (${e.who})`}${e.title === null ? "" : `  ${e.title}`}`,
      ),
      printable(`    ${e.how}`),
      ...(e.question === null
        ? []
        : [printable(`    question: ${e.question}`)]),
      ...(e.url === null ? [] : [`    ${e.url}`]),
    ]),
  ].join("\n");
}

/** The repositories the line could not read, after what it found. */
function incompleteLines(incomplete: WaitingAnswer["incomplete"]): string[] {
  if (incomplete.length === 0) return [];
  const full = incomplete.filter((r) => r.partial !== true);
  const partial = incomplete.filter((r) => r.partial === true);
  const count =
    full.length === 1 ? "1 repository was" : `${full.length} repositories were`;
  return [
    ...(full.length === 0
      ? []
      : [
          `the line is incomplete: ${count} not read, so what waits on ${full.length === 1 ? "it" : "them"} is as of the reading named, or unknown:`,
          ...full.map((r) =>
            printable(
              `  ${r.repo}: ${r.readAt === null ? "never read" : `as read at ${r.readAt}`}; ${r.refused}`,
            ),
          ),
        ]),
    ...(partial.length === 0
      ? []
      : [
          "the waiting list could not be checked in full:",
          ...partial.map((r) => printable(`  ${r.repo}: ${r.refused}`)),
        ]),
  ];
}

/** The repositories whose tracker part is from an earlier reading, after what the line found. */
function trackerKeptLines(kept: WaitingAnswer["trackerKept"]): string[] {
  if (kept.length === 0) return [];
  const count =
    kept.length === 1
      ? "1 repository's tracker"
      : `${kept.length} repositories' trackers`;
  return [
    `the tracker part is kept from an earlier reading: a tick since had no credential for ${count}, so ${kept.length === 1 ? "its" : "their"} item cards and the needs about items are as of the reading named, or none:`,
    ...kept.map((r) =>
      printable(
        `  ${r.repo}: ${r.readAt === null ? "never read with a credential" : `as read at ${r.readAt}${r.runId === null ? "" : ` (tick ${r.runId})`}`}; ${r.reason}`,
      ),
    ),
  ];
}
