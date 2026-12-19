#!/usr/bin/env bun
// The test-only controller modules must stay out of shipped code: no shipped
// file under `packages/` or `plugin/` (a file outside tests) may import one
// directly or through any file it loads. The check follows the loading forms
// shipped code uses and reports every other form, so a hole in the graph cannot
// pass as clean. The protocol generator first prepares the generated bindings
// it reads, and a failure to generate them stops the check.
//
// Exit 1 on a finding, 2 when it cannot check.
import { cli } from "../lib/cli.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { ensureGenerated } from "../tools/design/hub-controllers/codec.ts";
import { isolationIssues } from "../tools/design/hub-controllers/isolation.ts";

const RULE = "controller-isolation";

export function checkControllerIsolation(root = "."): number {
  let result: ReturnType<typeof isolationIssues>;
  try {
    const generated = ensureGenerated(root);
    if (generated !== undefined) return couldNotCheck(RULE, generated);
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
