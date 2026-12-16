/**
 * Finds whole test runs that nobody asked for, and selected tests that do not
 * run, in the evidence frozen for one past change. It reads its request from
 * standard input and the evidence from the files the request names, prints one
 * version 1 response, and reaches nothing else.
 *
 * Evidence of a form it does not know makes the answer incomplete, and
 * standard error names the file of it that did not fit.
 *
 * A selected suite of which the evidence does not settle whether it runs
 * yields no finding, so a report without one does not say that every suite
 * does. The `workflow_scope` evidence names such a suite, and the judge is told
 * to look there. Standard error names it too, for somebody who runs this by
 * hand: a run keeps nothing of what an accepted check prints there.
 */
import { readEvidence } from "./evidence.ts";
import { findingsOf, openSuites } from "./findings.ts";

interface Request {
  case: string;
  scope: string;
  selection: { paths: string[] };
  evidence: Record<string, string>;
}

const request: Request = await Bun.stdin.json();
const files = await Promise.all(
  Object.entries(request.evidence).map(
    async ([name, path]) => [name, await Bun.file(path).json()] as const,
  ),
);
const { evidence, unfit } = readEvidence(Object.fromEntries(files));
if (evidence === null)
  console.error(`the evidence ${unfit} has a form this check does not know`);
const open = evidence === null ? [] : openSuites(evidence);
if (open.length > 0)
  console.error(
    `the evidence does not settle whether these suites ran or would run: ${open.join(", ")}`,
  );
console.log(
  JSON.stringify({
    version: 1,
    case: request.case,
    status: evidence === null ? "incomplete" : "complete",
    findings:
      evidence === null
        ? []
        : findingsOf(evidence, {
            scope: request.scope,
            paths: request.selection.paths,
          }),
  }),
);
