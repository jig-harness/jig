// Scope: runs `jig topic` and `jig decision` as a process of a session, with a
// home of its own, and keeps everything that they printed.
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { HubFixtureError } from "./hub-server-data.ts";

const ROOT = join(import.meta.dir, "../..");
export type Shown = Record<string, never> & {
  topicId: string;
  revision: number;
  term: number;
  lead: string;
};

/** One reply of the command. The test that reads it checks the rest. */
export function shownIn(stdout: string): Shown {
  const shown: unknown = JSON.parse(stdout);
  const isShown = (value: unknown): value is Shown =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isShown(shown))
    throw new HubFixtureError(`no reply of the command: ${stdout}`);
  return shown;
}

/** Runs the command as a process, and keeps everything that it printed. */
export function machine(directory: string, url: string, token: string) {
  const home = join(directory, "jig-home");
  const printed: string[] = [];
  /** Begins the command, for a test that acts while it runs. */
  const start = (
    words: readonly string[],
    { input = "", env = {} }: { input?: string; env?: object } = {},
  ) =>
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${join(ROOT, "packages/bunfig.toml")}`,
        join(ROOT, "packages/harness/src/main.ts"),
        ...words,
      ],
      {
        env: {
          JIG_HOME: home,
          JIG_HUB_URL: url,
          JIG_HUB_TOKEN: token,
          ...env,
        },
        stdin: new Blob([input]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
  async function run(
    words: readonly string[],
    {
      exit = 0,
      input = "",
      env = {},
    }: { exit?: number; input?: string; env?: Record<string, string> } = {},
  ) {
    const child = start(words, { input, env });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    printed.push(stdout, stderr);
    expectSpawnExit({ exitCode, stdout, stderr }, exit, words.join(" "));
    return { stdout, stderr };
  }
  return {
    home,
    printed,
    start,
    run,
    json: async (words: readonly string[], input = "") =>
      shownIn((await run(words, { input })).stdout),
  };
}
