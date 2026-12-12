/**
 * Compatibility surface for the terminal-states mutation suites. Runs the
 * chapter check in-process so each test file shares one TypeScript 7 language
 * server (closed in `afterAll(closeTypeScriptService)`), while
 * `terminal-states-dispatch.test.ts` and `tools/protocol/drive-exit-gate.ts`
 * cover the subprocess boundary through `protocol-check.ts`.
 */
import { runCheck } from "./terminal-states-consistency.ts";

export async function runChapterCheck(): Promise<number> {
  return runCheck();
}
