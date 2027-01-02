// The installed harness runs the probe in the same kind of isolation it
// requires for an agent. The host checks that none of the private paths is in
// a checkout or another directory it could explicitly give to that agent.
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { HostConfig } from "../host/config.ts";
import { homeOf } from "../host/harness.ts";
import { harnessInForce } from "../host/release-in-force.ts";
import type { MergeSettings } from "./merge-settings.ts";

/** What this host has that no agent may see: the browser's state, and on a
 * host that sends, the front's secret. Merge token files are added by the
 * caller, one owner at a time. */
export const privateFiles = (merge: MergeSettings): string[] => [
  ...(merge.browserState === undefined ? [] : [merge.browserState]),
  ...(merge.send ? [merge.frontSecretFile] : []),
];

const contains = (root: string, file: string) =>
  file === root || file.startsWith(root.endsWith(sep) ? root : root + sep);

/** Only the paths this host has are proved: a missing one throws. The
 * dashboard's origin is proved unreachable in every case. */
export async function proveMergeIsolation(
  config: HostConfig,
  merge: MergeSettings,
  files: readonly string[],
  signal: AbortSignal,
) {
  const paths = files.map((file) => realpathSync(file));
  if (new Set(paths).size !== paths.length) return false;
  const exposed = [
    config.attempts,
    config.unpublished,
    ...Object.values(config.repositories),
  ].flatMap((dir) => {
    try {
      return [realpathSync(dir)];
    } catch {
      return [dir];
    }
  });
  if (paths.some((file) => exposed.some((root) => contains(root, file))))
    return false;
  const harness = await harnessInForce(config);
  const proc = Bun.spawn(
    [harness.program, "merge-isolation-probe", merge.dashboardOrigin, ...paths],
    {
      env: homeOf(harness),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    },
  );
  const [status, output] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return status === 0 && output.trim() === "merge isolation verified";
}
