import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { mergeConflict, type Run, type Scratch } from "./scratch.ts";

export const ok = (r: Run, code: number) =>
  expectSpawnExit({ ...r, exitCode: r.code }, code);

export function mapResolution(scratch: Scratch): void {
  mergeConflict(scratch);
  ok(scratch.script("conflict-map.ts"), 0);
}
