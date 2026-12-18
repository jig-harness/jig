// Scope: the command line behind `scripts/test.ts`'s failure record, so the
// test launcher starts without loading the audit's record modules. Writes the
// failing tests of one JUnit report when JIG_SELECTION_AUDIT_RESULTS is set.
import { recordTestFailures } from "./records.ts";

if (import.meta.main) {
  const report = process.argv[2];
  if (report) recordTestFailures(report, process.env);
}
