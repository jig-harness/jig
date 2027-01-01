// Keep startup below Bun's cache threshold and load the installer only after
// disabling the runtime transpiler cache for this invocation.
import { cli } from "../../lib/cli.ts";

export type { MainOptions } from "./run.ts";

export async function finishInstall(
  ...args: Parameters<typeof import("./run.ts").finishInstall>
): Promise<void> {
  const { finishInstall: finish } = await import("./run.ts");
  await finish(...args);
}

const CACHE_PATH = "BUN_RUNTIME_TRANSPILER_CACHE_PATH";

async function main(): Promise<number> {
  if (process.platform === "linux" && process.env[CACHE_PATH] !== "0") {
    if (process.execve === undefined) {
      console.error(
        "Use this checkout's Bun version to run the Hub installer.",
      );
      return 2;
    }
    process.execve(
      process.execPath,
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        ...process.argv.slice(1),
      ],
      { ...process.env, [CACHE_PATH]: "0" },
    );
  }
  const { runInstaller } = await import("./run.ts");
  return runInstaller();
}

if (import.meta.main) cli(main);
