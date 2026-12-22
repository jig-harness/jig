import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import * as sharedProc from "../../../../plugin/shared/proc.ts";
import * as driveProc from "../../../../plugin/shared/drive/proc.ts";

const logFile = process.env.JIG_TS_SPAWN_LOG;

function recordIfTsArgv(argv: readonly string[]): void {
  if (!logFile) return;
  const exe = argv[0];
  const target = argv[1];
  if (
    exe === process.execPath &&
    typeof target === "string" &&
    target.endsWith(".ts")
  ) {
    appendFileSync(
      logFile,
      `${JSON.stringify({ script: basename(target), target, args: argv.slice(2) })}\n`,
    );
  }
}

const realDriveRun = driveProc.run;
mock.module(
  fileURLToPath(new URL("../../../../plugin/shared/drive/proc.ts", import.meta.url)),
  () => ({
    ...driveProc,
    run(argv: string[], opts?: Parameters<typeof realDriveRun>[1]) {
      recordIfTsArgv(argv);
      return realDriveRun(argv, opts);
    },
  }),
);

const realSharedRun = sharedProc.run;
mock.module(
  fileURLToPath(new URL("../../../../plugin/shared/proc.ts", import.meta.url)),
  () => ({
    ...sharedProc,
    run(argv: string[], opts?: Parameters<typeof realSharedRun>[1]) {
      recordIfTsArgv(argv);
      return realSharedRun(argv, opts);
    },
  }),
);
