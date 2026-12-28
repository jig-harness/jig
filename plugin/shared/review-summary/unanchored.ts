/**
 * How many findings a reviewer's summary says it could anchor to no line.
 */
import { JigError } from "../outcome.ts";
import { withoutFencedExamples } from "./markdown-examples.ts";

/** The reviewer's summary protocol evidence cannot be read safely. */
export class SummaryProtocolError extends JigError<"invalid-protocol"> {
  override name = "SummaryProtocolError";
  constructor(reason: string) {
    super("invalid-protocol", reason);
  }
}

/**
 * The declared count, 0 without a declaration. Throws on one it cannot read. A
 * reviewer declares it on a quoted line (`> 2 findings without a
 * diff-anchorable line`) or, as Jig's own does, on an emphasized one
 * (`_2 finding(s) without a diff-anchorable line are in …_`). Prose is
 * emphasized too, so there only a word that starts as a number declares one.
 */
export function parseDeclaredUnanchored(body: string): number {
  // Declarations are protocol prose, not examples. Mask complete inline code
  // spans without changing line structure so a quoted sample cannot affect the
  // synthetic-work count.
  const prose = withoutFencedExamples(body)
    .split(/(\r?\n[ \t]*\r?\n)/)
    .map((block) =>
      block.replace(/(`+)(?:[^`]|`(?!\1))*\1/g, (span) =>
        span.replace(/[^\r\n]/g, " "),
      ),
    )
    .join("");
  const declarations = [
    ...prose.matchAll(
      /^[ \t]*(?:>[ \t]*([^\s]+)|_([-−]?\d[^\s]*))\s+findings?(?:\(s\))?\s+without\s+a\s+diff-anchorable\s+line\b/gim,
    ),
  ];
  if (declarations.length === 0) return 0;
  const values = declarations.map((match) => {
    const token = match[1] ?? match[2] ?? "";
    if (!/^-?\d+$/.test(token))
      throw new SummaryProtocolError(
        "declared unanchored finding count is invalid",
      );
    const value = Number(token);
    if (!Number.isSafeInteger(value) || value < 0 || value > 1000)
      throw new SummaryProtocolError(
        "declared unanchored finding count is invalid",
      );
    return value;
  });
  if (new Set(values).size !== 1)
    throw new SummaryProtocolError(
      "declared unanchored finding counts conflict",
    );
  return values[0] ?? 0;
}
