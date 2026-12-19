#!/usr/bin/env bun
// The test-only controller modules must stay out of shipped code: no file under
// `packages/` or `plugin/` may import one directly or through any resolved
// dependency. The check walks the import graph with the repository's import
// scanner, so normalized paths and dependency chains are followed and
// import-shaped text in comments or strings is not an import.
//
// Exit 1 on a finding, 2 when it cannot check.
import { cli } from "../lib/cli.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { isolationIssues } from "../tools/design/hub-controllers/isolation.ts";

const RULE = "controller-isolation";

export function checkControllerIsolation(root = "."): number {
  let result: ReturnType<typeof isolationIssues>;
  try {
    result = isolationIssues(root);
  } catch (error) {
    return couldNotCheck(
      RULE,
      error instanceof Error ? error.message : String(error),
    );
  }
  if (result.issues.length > 0) {
    for (const issue of result.issues) console.error(`${RULE}: ${issue}`);
    return 1;
  }
  console.log(
    `${RULE}: OK — ${result.files} files scanned under packages/ and plugin/`,
  );
  return 0;
}

if (import.meta.main) cli(() => checkControllerIsolation(process.argv[2]));
