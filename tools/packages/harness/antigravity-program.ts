// Scope: controlled fake `agy` CLI executable for standalone harness end-to-end
// tests. Supports `--version`, `login --status`, and `-p` headless execution
// driven by `plan.json` in its fixture directory, logging every invocation to
// `log.jsonl` (including the `--settings` JSON read at runtime) so tests verify
// exact isolation, least-privilege settings, and zero PATH/shell fallback.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface AgyFixturePlan {
  readonly version?: string;
  readonly versionExitCode?: number;
  readonly versionStays?: boolean;
  readonly signedIn?: boolean;
  readonly files?: Readonly<Record<string, string>>;
  readonly touchWorkspaceFile?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly stays?: "until signalled" | "until killed";
}

const STOP: NodeJS.Signals = "SIGTERM";
const here = process.argv[2] as string;
const args = process.argv.slice(3);
const log = (entry: Record<string, unknown>): void =>
  appendFileSync(join(here, "log.jsonl"), `${JSON.stringify(entry)}\n`);

function flagValue(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const inline = args.find((arg) => arg.startsWith(prefix));
  if (inline !== undefined) return inline.slice(prefix.length);
  const index = args.indexOf(flag);
  return index !== -1 ? args[index + 1] : undefined;
}

async function handleVersionProbe(plan: AgyFixturePlan): Promise<number> {
  log({ event: "version", args, env: { ...process.env } });
  if (plan.versionStays === true) await waitUntilSignalled("until signalled");
  process.stdout.write(`${plan.version ?? "1.6.0"}\n`);
  return plan.versionExitCode ?? 0;
}

function handleLoginProbe(plan: AgyFixturePlan): number {
  log({ event: "login-status", args, env: { ...process.env } });
  const signedIn = plan.signedIn ?? true;
  if (!signedIn) process.stderr.write("not signed in\n");
  return signedIn ? 0 : 1;
}

function writeFixtureFiles(outputDir: string, plan: AgyFixturePlan): void {
  if (plan.touchWorkspaceFile !== undefined)
    writeFileSync(join(process.cwd(), plan.touchWorkspaceFile), "mutated\n");
  const entries = Object.entries(plan.files ?? {});
  for (const [name, body] of entries) {
    const target = join(outputDir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
}

async function waitUntilSignalled(
  mode: "until signalled" | "until killed",
): Promise<void> {
  const keepAlive = setInterval(Boolean, 1_000);
  await new Promise<void>((resolve) => {
    process.on(STOP, () => {
      log({ event: "sigterm" });
      if (mode === "until signalled") resolve();
    });
    log({ event: "staying" });
  });
  clearInterval(keepAlive);
}

async function runPrintMode(plan: AgyFixturePlan): Promise<number> {
  const settingsPath = flagValue("--settings");
  const settings =
    settingsPath !== undefined ? await Bun.file(settingsPath).json() : null;
  const outputDir = flagValue("--add-dir") ?? "";
  const prompt = flagValue("-p") ?? "";
  log({
    event: "print",
    pid: process.pid,
    cwd: process.cwd(),
    args,
    settings,
    promptLength: prompt.length,
    env: { ...process.env },
  });
  writeFixtureFiles(outputDir, plan);
  if (plan.stays !== undefined) await waitUntilSignalled(plan.stays);
  if (plan.stderr !== undefined) process.stderr.write(plan.stderr);
  if (plan.stdout !== undefined) process.stdout.write(plan.stdout);
  return plan.exitCode ?? 0;
}

async function run(): Promise<number> {
  const plan: AgyFixturePlan = await Bun.file(join(here, "plan.json")).json();
  if (args[0] === "--version") return await handleVersionProbe(plan);
  if (args[0] === "login" && args[1] === "--status")
    return handleLoginProbe(plan);
  return runPrintMode(plan);
}

process.exitCode = await run();
