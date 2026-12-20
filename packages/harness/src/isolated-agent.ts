// Scope: the first program inside an agent's isolation: the harness itself,
// which the harness outside starts there. It checks the isolation it finds
// itself in, opens the loopback address the agent reaches its model through,
// and only then starts the agent, whose input, output and exit code are its
// own. It says on standard error what it found, before the agent can write.
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import {
  EXPECTED,
  GATEWAY,
  isolationProblem,
  VERIFIED,
} from "./isolation-check.ts";
import { forwardTo, MODEL_PORT } from "./model-gateway.ts";
import { errorName, EXIT } from "./refusal.ts";
import { closed, listOf, parseJson, text } from "./shape.ts";

/** The harness command that starts this; nobody else's to use. */
export const ISOLATED_COMMAND = "isolated-agent";

const anyText = text(/^/);
const LAUNCH = closed({
  expected: EXPECTED,
  program: anyText,
  args: listOf(anyText, 0, 256),
});

const STDERR = 2;
const say = (line: string): void => {
  writeSync(STDERR, `jig: ${line}\n`);
};
const refused = (problem: string): number => {
  say(`isolation refused: ${problem}`);
  return EXIT.refused;
};

export async function runIsolated(args: readonly string[]): Promise<number> {
  const launch = parseJson(args[0] ?? "", LAUNCH, "launch");
  if (!launch.ok) return refused(`the launch is not valid at ${launch.at}`);
  const { expected, program, args: given } = launch.value;
  const problem = await isolationProblem(expected);
  if (problem !== undefined) return refused(problem);
  const way = await forwardTo(GATEWAY, MODEL_PORT);
  say(VERIFIED);
  const child = spawn(program, [...given], {
    env: { ...process.env, HTTPS_PROXY: way.proxy },
    stdio: "inherit",
  });
  const status = await new Promise<number>((resolve) => {
    child.once("error", (error) => {
      say(`the agent could not be started (${errorName(error)})`);
      resolve(EXIT.defect);
    });
    child.once("exit", (code) => resolve(code ?? EXIT.defect));
  });
  // What the agent left running may still hold a connection.
  way.end();
  return status;
}
