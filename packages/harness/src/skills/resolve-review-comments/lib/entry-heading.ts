// Scope: the subject and heading a deferred finding is filed under.
import { SEVERITY_FIELD } from "../../../../../../plugin/shared/drive/severity-formats.ts";
import {
  type DeferredEntry,
  entryReason,
} from "../../../shared/review-threads/deferred-section.ts";

/**
 * An HTML comment, its opener escaped as the section quotes it or not; it
 * may run over several lines.
 */
const HTML_COMMENT = /(?:<|&lt;)!--[\s\S]*?-->/g;

/**
 * `text` without HTML comments and Markdown emphasis or code marks, on one
 * line. A comment opener left in it is unescaped, so that shortening the text
 * never cuts an escape in two; `entrySubject` escapes it again.
 */
function plain(text: string): string {
  return text
    .replace(HTML_COMMENT, "")
    .replace(/[*_`]/g, "")
    .replaceAll("&lt;!--", "<!--")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A line that is only the reviewer's severity metadata (`🟡 **medium**`, or
 * `🟡 **medium** · category: …`), not prose that opens with a bold severity
 * word (`**High** memory usage crashes the worker`).
 */
function severityLine(line: string): boolean {
  const lead = SEVERITY_FIELD.exec(line);
  return lead !== null && /^\s*(?:[·|]|$)/u.test(line.slice(lead[0].length));
}

/**
 * The subject an entry is filed under: its first quoted line that is prose,
 * once HTML comments (a reviewer's markers, on one line or several) are gone
 * and past the reviewer's severity line; else the reason the entry records
 * for its deferral. A comment opener still in the shortened subject is
 * escaped, as in the section, so a heading never hides the lines after it.
 */
export function entrySubject(entry: DeferredEntry): string {
  const quote = entry.text
    .split("\n")
    .filter((l) => l === ">" || l.startsWith("> "))
    .map((l) => l.slice(2))
    .join("\n")
    .replace(HTML_COMMENT, "");
  const prose = quote
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => !severityLine(l))
    .map(plain)
    .find((l) => l !== "");
  const reason = entryReason(entry);
  const subject =
    prose ??
    ((reason === null ? "" : plain(reason)) || "a deferred review finding");
  const short = subject.length > 80 ? `${subject.slice(0, 79)}…` : subject;
  return short.replaceAll("<!--", "&lt;!--");
}

/**
 * The heading an entry opens with in the issue it is filed into. One issue
 * holds every finding of a pull request and type (`tracker-defer-batch.ts`)
 * under the title that batch carries, so each finding is named by its heading.
 *
 * A `### <source>` heading also identifies a finding there
 * (`headingEntryKey` in `deferred-identity.ts`), so the subject follows a
 * `Finding:` label: the key such a heading names holds a space, which no
 * thread URL or summary key does, even when the subject is itself a URL or a
 * link to one.
 */
export function entryHeading(entry: DeferredEntry): string {
  return `### Finding: ${entrySubject(entry)}`;
}
