#!/usr/bin/env bun
// The test-only controller modules must stay out of shipped code: no shipped
// file under `packages/` or `plugin/` (a file outside tests) may import one
// directly or through any resolved dependency. The check parses the import
// graph, so normalized paths, dependency chains, computed runtime imports and
// dependencies in excluded directories are followed or fail closed, and
// import-shaped text in comments or strings is not an import. A dependency on
// generated or build output is inspected only when it is there; the protocol
// generator prepares the generated bindings it reads, and a failure to
// generate or read them fails closed.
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
