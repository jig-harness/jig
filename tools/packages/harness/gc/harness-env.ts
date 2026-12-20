/** Variables the harness refuses to start under: they change the program that runs. */
const ALTERING = /^(?:BUN_.*|NODE_OPTIONS)$/;
/** Where Bun and its global packages are kept: the harness accepts these. */
const SHELL_SETTING = /^BUN_INSTALL(?:_.*)?$/;

/** A copy of `env` without the names the harness refuses, for a test that starts the harness. */
export function harnessEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !ALTERING.test(name) || SHELL_SETTING.test(name),
    ),
  );
}
