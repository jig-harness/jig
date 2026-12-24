/**
 * The program the release capture runs inside the confinement
 * (tools/design/hub-parity/capture.ts): it runs each installed `jig`
 * invocation the capture asks for, with an empty home and work directory for
 * each invocation, the fixed clock, no standard input, only a minimal PATH
 * and a time limit per command, and prints every exit status and output as
 * one JSON document.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/** The confined observations received no usable request. */
class SandboxRequestError extends Error {
  readonly code = "sandbox-request";
}

export interface SandboxRequest {
  plugin: string;
  bunfig: string;
  preload: string;
  clock: string;
  timeoutMs: number;
  cwd: string;
  home: string;
  commands: string[][];
}

export interface SandboxResult {
  exit: number;
  stdout: string;
  stderr: string;
}

const STRING_FIELDS = [
  "plugin",
  "bunfig",
  "preload",
  "clock",
  "cwd",
  "home",
] as const;

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function hasStringFields(request: Record<string, unknown>): boolean {
  return STRING_FIELDS.every((field) => typeof request[field] === "string");
}

function hasCommands(value: Record<string, unknown>): boolean {
  return Array.isArray(value.commands) && value.commands.every(isStringList);
}

function isSandboxRequest(value: unknown): value is SandboxRequest {
  const request = recordOf(value);
  if (request === null) return false;
  return (
    hasStringFields(request) &&
    typeof request.timeoutMs === "number" &&
    hasCommands(request)
  );
}

/** Give one invocation fresh home and work directories so no probe's writes reach another. */
function resetDirectories(request: SandboxRequest): void {
  rmSync(request.home, { recursive: true, force: true });
  rmSync(request.cwd, { recursive: true, force: true });
  mkdirSync(join(request.home, ".config"), { recursive: true });
  mkdirSync(join(request.home, ".local", "state"), { recursive: true });
  mkdirSync(request.cwd, { recursive: true });
}

function run(request: SandboxRequest): SandboxResult[] {
  return request.commands.map((args) => {
    resetDirectories(request);
    const result = Bun.spawnSync(
      [
        "/runtime/bun",
        "--no-install",
        "--no-env-file",
        `--config=${request.bunfig}`,
        "--preload",
        request.preload,
        join(request.plugin, "jig.ts"),
        ...args,
      ],
      {
        cwd: request.cwd,
        env: {
          PATH: "/runtime",
          HOME: request.home,
          XDG_CONFIG_HOME: join(request.home, ".config"),
          XDG_STATE_HOME: join(request.home, ".local", "state"),
          TMPDIR: request.cwd,
          TZ: "UTC",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
          NO_COLOR: "1",
          HUB_PARITY_CLOCK: request.clock,
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: request.timeoutMs,
      },
    );
    return {
      exit: result.exitCode ?? -1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  });
}

if (import.meta.main) {
  const request: unknown = JSON.parse(await Bun.stdin.text());
  if (!isSandboxRequest(request))
    throw new SandboxRequestError(
      "the confined observations did not receive a request",
    );
  process.stdout.write(JSON.stringify(run(request)));
}
