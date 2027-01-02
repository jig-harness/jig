#!/usr/bin/env bun
// Scope: gate check that compares the hub's machine-facing wire contract
// against every active stored release copy inside the 8-week compatibility
// window (or the baseline copy until the first release replaces it).
//
// Exit 0 on pass, 1 on compatibility or declaration failures, 2 when it cannot check.
import { resolve } from "node:path";
import { cli } from "../lib/cli.ts";
import { couldNotCheck } from "../lib/findings.ts";

const RULE = "hub-protocol-compat";

export async function checkHubProtocolCompat(root = "."): Promise<number> {
  let report: {
    comparedReleases: readonly string[];
    skippedReleases: readonly string[];
    failures: readonly string[];
    notes: readonly string[];
  };
  try {
    // Load lazily so importing scripts/gates.ts on a fresh checkout succeeds
    // before the protocol-generation stage creates packages/protocol/generated/.
    const { checkHubCompatibility } = await import(
      "../tools/design/hub-compat/check.ts"
    );
    report = checkHubCompatibility(resolve(root));
  } catch (error) {
    return couldNotCheck(
      RULE,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (report.failures.length > 0) {
    for (const failure of report.failures) console.error(`${RULE}: ${failure}`);
    return 1;
  }
  for (const note of report.notes) console.log(`${RULE}: note: ${note}`);
  console.log(
    `${RULE}: OK — compared against [${report.comparedReleases.join(", ") || "none"}]` +
      (report.skippedReleases.length > 0
        ? ` (skipped outside window: ${report.skippedReleases.join(", ")})`
        : ""),
  );
  return 0;
}

if (import.meta.main) cli(() => checkHubProtocolCompat(process.argv[2]));
