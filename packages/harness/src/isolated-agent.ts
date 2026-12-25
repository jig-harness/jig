// Scope: the first program inside an agent's isolation: the harness itself,
// which the harness outside starts there. It checks the isolation it finds
// itself in, opens the loopback address the agent reaches its model through,
// and only then starts the agent, whose input, output and exit code are its
// own. It says on standard error what it found, before the agent can write.
// For a conflict it also starts the merge in here: the attributes, filters and
// drivers of the repository then act on nothing but the agent's own copy.
import { spawn, spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import { isTestPostgres } from "@jig/protocol/contract";
import { codexArgsFor } from "../../../plugin/shared/agent-harness/codex-effort.ts";
import { isCodexTool } from "./clients/types.ts";
import {
  EXPECTED,
  GATEWAY,
  isolationProblem,
  VERIFIED,
} from "./isolation-check.ts";
import { forwardTo, MODEL_PORT } from "./model-gateway.ts";
import { errorName, EXIT } from "./refusal.ts";
import { closed, listOf, parseJson, that, text } from "./shape.ts";
import { startTestPostgres } from "./test-postgres.ts";

/** The harness command that starts this; nobody else's to use. */
export const ISOLATED_COMMAND = "isolated-agent";
/** Private between the launcher and its parent. An agent's exit cannot report it. */
export const TOOL_START_FAILED = 12;

const anyText = text(/^/);
const LAUNCH = closed(
  {
    expected: EXPECTED,
    program: anyText,
    args: listOf(anyText, 0, 256),
  },
  { merge: text(/^[0-9a-f]{40}$/), testPostgres: that(isTestPostgres) },
);
const MERGE_MS = 300_000;

const STDERR = 2;
const say = (line: string): void => {
  writeSync(STDERR, `jig: ${line}\n`);
};
const refused = (problem: string): number => {
  say(`isolation refused: ${problem}`);
  return EXIT.refused;
};

/** Merges a commit into the checkout as far as Git can, and leaves its conflicts
 * to the agent. Gives why it could not. */
function startMerge(commit: string): string | undefined {
  const git = (...args: string[]) =>
    spawnSync("git", args, { encoding: "utf8", timeout: MERGE_MS });
  const { status, stderr } = git(
    ...["-c", "user.name=Jig", "-c", "user.email=jig@localhost"],
    // Each conflict also shows the text that both sides started from.
    ...["-c", "merge.conflictStyle=diff3"],
    ...["merge", "--no-commit", "--no-ff", "--no-rerere-autoupdate", commit],
  );
  // Git ends with 1 for a conflict, and for some merges it never began.
  const isStarted =
    status === 0 ||
    (status === 1 && git("rev-parse", "--verify", "MERGE_HEAD").status === 0);
  return isStarted
    ? undefined
    : `the merge of ${commit} did not start: ${stderr?.trim().slice(0, 300)}`;
}

export async function runIsolated(args: readonly string[]): Promise<number> {
  const launch = parseJson(args[0] ?? "", LAUNCH, "launch");
  if (!launch.ok) return refused(`the launch is not valid at ${launch.at}`);
  const { expected, program, args: given, merge, testPostgres } = launch.value;
  const problem = await isolationProblem(expected);
  if (problem !== undefined) return refused(problem);
  const way = await forwardTo(GATEWAY, MODEL_PORT);
  const postgres = testPostgres
    ? await startTestPostgres(testPostgres)
    : undefined;
  if (postgres && !postgres.ok) {
    way.end();
    return refused(postgres.reason);
  }
  try {
    say(VERIFIED);
    const unmerged = merge === undefined ? undefined : startMerge(merge);
    if (unmerged !== undefined) {
      say(unmerged);
      return EXIT.refused;
    }
    // Codex is asked for its version in here: outside, the question alone
    // would run it with the host's files and network.
    const fitted = isCodexTool(expected.tool)
      ? codexArgsFor(program, given)
      : given;
    const child = spawn(program, [...fitted], {
      env: { ...process.env, ...postgres?.value.env, HTTPS_PROXY: way.proxy },
      stdio: "inherit",
    });
    return await new Promise<number>((resolve) => {
      child.once("error", (error) => {
        say(`the agent could not be started (${errorName(error)})`);
        resolve(TOOL_START_FAILED);
      });
      child.once("exit", (code) =>
        resolve(
          code === TOOL_START_FAILED ? EXIT.defect : (code ?? EXIT.defect),
        ),
      );
    });
  } finally {
    // What the agent left running may still hold a connection.
    way.end();
    await postgres?.value.end();
  }
}
