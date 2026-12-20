// The PostgreSQL run and its report check share the names of the required cases.
import { junitCounts } from "./task.ts";
export const retryAfter = {
  failed: "retry after failed survives Hub restart and grants just attempt two",
  refused:
    "retry after refused survives Hub restart and grants just attempt two",
  aborted:
    "retry after aborted survives Hub restart and grants just attempt two",
};

export const retryWithLabel =
  "a retry and a label delivery share the automatic offer and claim";

export const retryRefuses = {
  running: "retry refuses running work with a reason",
  closed: "retry refuses closed work with a reason",
  hold: "retry refuses hold work with a reason",
  stop: "retry refuses stop work with a reason",
};

export const retryProof =
  "retry checks authentication, browser proof, grant and evidence";

export const retryPublication = {
  uncertain:
    "retry checks uncertain publication before restoring the attempt budget",
  open: "retry checks open publication before restoring the attempt budget",
  merged: "retry checks merged publication before restoring the attempt budget",
  closed: "retry checks closed publication before restoring the attempt budget",
  "merged-after-offer":
    "retry checks merged-after-offer publication before restoring the attempt budget",
};

export const requiredRetryCases = [
  ...Object.values(retryAfter),
  retryWithLabel,
  ...Object.values(retryRefuses),
  retryProof,
  ...Object.values(retryPublication),
];

if (import.meta.main) {
  const report = await Bun.file(process.argv[2] ?? "").text();
  const names = new Set(
    [...report.matchAll(/<testcase\b[^>]*\sname="([^"]*)"[^>]*>/g)].map(
      (match) => match[1],
    ),
  );
  const missing = requiredRetryCases.filter((name) => !names.has(name));
  const { skipped, failed } = junitCounts(report);
  if (missing.length || skipped || failed) {
    console.error(
      `Retry cases missing: ${missing.join(", ") || "none"}. Skipped: ${skipped}. Failed: ${failed}.`,
    );
    process.exitCode = 1;
  }
}
