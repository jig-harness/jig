// The installed harness runs the probe in the same kind of isolation it
// requires for an agent. The host checks that none of the private paths is in
// a checkout or another directory it could explicitly give to that agent.
import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { HostConfig } from "../host/config.ts";
import type { MergeSettings } from "./merge-settings.ts";

const contains = (root: string, file: string) =>
  file === root || file.startsWith(root.endsWith(sep) ? root : root + sep);

export async function proveMergeIsolation(
  config: HostConfig,
  merge: MergeSettings,
  tokenFile: string,
  signal: AbortSignal,
) {
  try {
    const paths = [merge.browserState, merge.frontSecretFile, tokenFile].map(
      (file) => realpathSync(file),
    );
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
    const proc = Bun.spawn(
      [
        config.harness.program,
        "merge-isolation-probe",
        merge.dashboardOrigin,
        ...paths,
      ],
      {
        env: {},
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      },
    );
    const output = await new Response(proc.stdout).text();
    return (
      (await proc.exited) === 0 && output.trim() === "merge isolation verified"
    );
  } catch {
    return false;
  }
}
