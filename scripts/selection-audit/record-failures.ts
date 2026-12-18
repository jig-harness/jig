// Scope: command line for `recordTestFailures`, so the test launcher records a
// failed run's failing tests without loading the record writers itself.
// Usage: record-failures.ts <junit.xml>. Best-effort: always exits 0.
import { recordTestFailures } from "./records.ts";

if (import.meta.main) {
  const report = process.argv[2];
  if (report) recordTestFailures(report, process.env);
}
