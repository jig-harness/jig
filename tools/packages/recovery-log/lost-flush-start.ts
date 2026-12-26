// Standalone recovery-start entrypoint for lost-flush tests. Kept free of
// top-level await and node:fs monkey-patching so the test runner can compile it
// to Bun bytecode once per file and still run every start in its own OS process.
import { nextStart, runStartCommand } from "./lost-flush-hub.ts";

async function main() {
  const [command, directory = "", copied] = process.argv.slice(2);
  const logged: unknown[] = [];
  const hub = await nextStart(directory, copied === "copy", (input) =>
    logged.push(input),
  );
  await runStartCommand(hub, command, directory, logged);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
