/**
 * A Git that reaches the forge: a fetch or a remote listing of
 * `JIG_TEST_FORGE_URL` goes to the local repository `JIG_TEST_FORGE_DIR`, as
 * the forge would answer it; every other call, and the URL a remote names
 * (`ls-remote --get-url`), is the real Git's (`JIG_TEST_REAL_GIT`).
 */
const args = process.argv.slice(2);
const url = process.env.JIG_TEST_FORGE_URL ?? "";
const dir = process.env.JIG_TEST_FORGE_DIR ?? "";
const reaches =
  args.includes("fetch") ||
  (args.includes("ls-remote") && !args.includes("--get-url"));
const run = Bun.spawnSync(
  [
    process.env.JIG_TEST_REAL_GIT ?? "git",
    ...args.map((arg) => (reaches && arg === url ? dir : arg)),
  ],
  { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
);
process.exit(run.exitCode ?? 1);
