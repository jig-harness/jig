// `bun run generate`: prepares the shared protocol's generated files
// (`packages/protocol/generated`), which type checking, the scanners, the
// build and the tests read, so each of those root scripts works alone on a
// fresh checkout.
//
// The gate runner (scripts/gates-runner.ts) prepares the protocol once, as a
// stage of its own, and then runs those same root scripts side by side; it
// names the preparation done in the environment (`PREPARED_ENV`), and this
// script then does nothing. Generating again there would rewrite files the
// stages running beside it read, and would read the generator's own inputs
// inside a stage whose reads the read audit (scripts/trace-reads.ts) holds
// to that stage's input model. This file therefore imports nothing outside
// scripts/, which the build stage's model covers.

/** Set by the gate runner once its protocol stage has run. */
export const PREPARED_ENV = "JIG_PROTOCOL_PREPARED";

/** The command that prepares the protocol, run from the repository root. */
export const PROTOCOL_GENERATE = [
  "run",
  "--cwd",
  "packages/protocol",
  "generate",
];

/** Prepare the protocol unless `env` says the gate runner already did. */
function generateProtocol(
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
): number {
  if (env[PREPARED_ENV] === "1") return 0;
  const run = Bun.spawnSync([process.execPath, ...PROTOCOL_GENERATE], {
    cwd,
    env,
    stdio: ["inherit", "inherit", "inherit"],
  });
  return run.exitCode ?? 2;
}

if (import.meta.main) process.exitCode = generateProtocol();
