#!/usr/bin/env -S bun --no-env-file
// The standalone harness includes the viewer CLI and its installed binding probes.
import { readFileSync } from "node:fs";
import { MESSAGE_KINDS, PROTOCOL_VERSION } from "@jig/protocol";
import { cli } from "@jig/protocol/bindings/cli";
import { mcp } from "@jig/protocol/bindings/mcp";
import { worker, runSteps } from "@jig/protocol/bindings/worker";

// The harness's command-line, MCP and worker bindings. Given the path of a file
// of steps (packages/README.md), the installed program writes and reads those
// messages through them and prints the results.
const bindings = { cli, mcp, worker };
const steps = process.argv[2];

if (steps === "hub") {
  const { runHub } = await import("./hub/main.ts");
  process.exitCode = await runHub(process.argv.slice(3));
} else if (steps === undefined)
  console.log(
    JSON.stringify({
      package: "@jig/harness",
      protocol: PROTOCOL_VERSION,
      messages: MESSAGE_KINDS.length,
    }),
  );
else
  console.log(
    JSON.stringify({
      package: "@jig/harness",
      results: runSteps(bindings, JSON.parse(readFileSync(steps, "utf8"))),
    }),
  );
