import { mock } from "bun:test";
import { fileURLToPath } from "node:url";
import * as proc from "../../../../plugin/shared/drive/proc.ts";

const realRun = proc.run;
const mode = process.env.FINAL_CI_FAILURE_FIXTURE;

const failure = 'console.error("fixture CI child stderr"); process.exitCode = 1';
const replacements: Record<string, string> = {
  proof: failure,
  "proof-read": `console.log("jig:final-ci:read-failed"); ${failure}`,
  read: `console.log(JSON.stringify({
    state: "INDETERMINATE",
    failure: "read",
    reason: "fixture forge read failed",
  })); ${failure}`,
  "read-crash": failure,
  malformed: 'console.log("invalid JSON"); process.exitCode = 3',
};

mock.module(
  fileURLToPath(new URL("../../../../plugin/shared/drive/proc.ts", import.meta.url)),
  () => ({
    ...proc,
    run(argv: string[], opts?: Parameters<typeof realRun>[1]) {
      if (
        (mode === "ready" ||
          mode?.startsWith("ready-adopted") ||
          mode === "ready-release-refused") &&
        argv[1]?.endsWith("mark-ready.ts") &&
        argv.includes("converged with no round to run")
      )
        return realRun([process.execPath, "--eval", failure], opts);
      if (
        mode === "ready-release-refused" &&
        argv[1]?.endsWith("ci-hold.ts") &&
        argv[2] === "release"
      )
        return realRun([
          process.execPath,
          "--eval",
          'console.error("fixture hold transition changed"); process.exitCode = 4',
        ], opts);
      const finalReady =
        argv[1]?.endsWith("ci-hold.ts") && argv[2] === "final-ready";
      const finalRead =
        argv[1]?.endsWith("drive-status.ts") && argv.includes("--no-count");
      if (finalReady && mode === "throw")
        throw new Error("unexpected final CI failure");
      const interceptsProof =
        finalReady && (mode === "proof" || mode === "proof-read");
      const interceptsRead =
        finalRead && (mode === "read" || mode === "read-crash" || mode === "malformed");
      const replacement =
        mode === undefined ? undefined : replacements[mode];
      if (replacement !== undefined && (interceptsProof || interceptsRead))
        return realRun([process.execPath, "--eval", replacement], opts);
      return realRun(argv, opts);
    },
  }),
);
