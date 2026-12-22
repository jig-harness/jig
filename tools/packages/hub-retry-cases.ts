// The PostgreSQL run and its report check share the names of the required cases.
export const retryAfter = {
  failed: "retry after failed survives Hub restart and grants just attempt two",
  refused:
    "retry after refused survives Hub restart and grants just attempt two",
  aborted:
    "retry after aborted survives Hub restart and grants just attempt two",
};

export const retryWithLabel =
  "a retry and a label delivery share the automatic offer and claim";

export const retryUnconsumed =
  "a reservation its host never consumed does not block a retry or act after it";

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
  retryUnconsumed,
  ...Object.values(retryRefuses),
  retryProof,
  ...Object.values(retryPublication),
];

if (import.meta.main) {
  const report = await Bun.file(process.argv[2] ?? "").text();
  const passed = new Set(
    [...report.matchAll(/^\(pass\) (.+) \[[0-9.]+ms\]\r?$/gm)].map(
      (match) => match[1],
    ),
  );
  const missing = requiredRetryCases.filter((name) => !passed.has(name));
  const unsuccessful =
    /^(?:\((?:skip|fail)\)|[ \t]*[1-9]\d* (?:skip|fail)\b)/m.test(report);
  if (missing.length || unsuccessful) {
    console.error(
      `Retry cases missing: ${missing.join(", ") || "none"}. The suite must pass without skips or failures.`,
    );
    process.exitCode = 1;
  }
}
