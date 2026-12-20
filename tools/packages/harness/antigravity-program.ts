// Scope: controlled fake `agy` CLI executable for standalone harness end-to-end
// tests. Supports `--version`, `login --status`, and `-p` headless execution
// driven by `plan.json` in its fixture directory, logging every invocation to
// `log.jsonl` (including the `--settings` JSON read at runtime) so tests verify
// exact isolation, least-privilege settings, and zero PATH/shell fallback.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { MERGE } from "./session.ts";

/** `object-restored` changes a byte and puts the size, mode and times back. */
type GitMetadataTouch = "config" | "gitfile" | "object" | "object-restored";

export interface AgyFixturePlan {
  readonly version?: string;
  readonly versionExitCode?: number;
  readonly versionStays?: boolean;
  readonly signedIn?: boolean;
  readonly files?: Readonly<Record<string, string>>;
  readonly touchWorkspaceFile?: string;
  readonly touchGitMetadata?: GitMetadataTouch;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly stays?: "until signalled" | "until killed";
  /** Take back the parent-death signal this program was started with, so that it outlives a killed harness. */
  readonly outlivesHarness?: boolean;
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

/** Linux's `prctl(PR_SET_PDEATHSIG, 0)`. */
async function clearParentDeathSignal(): Promise<void> {
  const { dlopen, FFIType } = await import("bun:ffi");
  const { i32, u64 } = FFIType;
  const libc = dlopen("libc.so.6", {
    prctl: { args: [i32, u64, u64, u64, u64], returns: i32 },
  });
  const failed = libc.symbols.prctl(1, 0n, 0n, 0n, 0n);
  if (failed !== 0) throw new Defect("the parent-death signal stays");
}

async function waitUntilSignalled(
  mode: "until signalled" | "until killed",
  withChild = false,
): Promise<void> {
  const keepAlive = setInterval(Boolean, 1_000);
  // A child of its own without the attempt's mark, which only this program's
  // process group leads to: a cancel or a deadline must end it too.
  const child = withChild
    ? Bun.spawn([process.execPath, "-e", "setInterval(Boolean, 1000)"], {
        env: {},
      })
    : undefined;
  child?.unref();
  await new Promise<void>((resolve) => {
    process.on(STOP, () => {
      log({ event: "sigterm" });
      if (mode === "until signalled") resolve();
    });
    log({ event: "staying", pid: process.pid, child: child?.pid });
  });
  clearInterval(keepAlive);
}

/** The first loose object file of a repository, or `undefined`. */
function firstLooseObject(common: string): string | undefined {
  for (const fan of readdirSync(join(common, "objects")).sort()) {
    if (!/^[0-9a-f]{2}$/.test(fan)) continue;
    const [first] = readdirSync(join(common, "objects", fan)).sort();
    if (first !== undefined) return join(common, "objects", fan, first);
  }
  return undefined;
}

function touchGitMetadata(mode: GitMetadataTouch): void {
  if (mode === "gitfile") {
    appendFileSync(join(process.cwd(), ".git"), "\n");
    return;
  }
  const dot = join(process.cwd(), ".git");
  const pointed = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8").trim());
  if (pointed?.[1] === undefined) return;
  const gitDir = resolve(process.cwd(), pointed[1].trim());
  const common = resolve(
    gitDir,
    readFileSync(join(gitDir, "commondir"), "utf8").trim(),
  );
  if (mode === "config") {
    appendFileSync(join(common, "config"), "\n# fixture metadata mutation\n");
    return;
  }
  // The restored object belongs to another commit than the order's, so that no
  // later read of the checkout meets it.
  const object =
    mode === "object-restored"
      ? join(common, "objects", MERGE.slice(0, 2), MERGE.slice(2))
      : firstLooseObject(common);
  if (object === undefined)
    throw new Error("the fixture repository has no loose object");
  if (mode === "object-restored") {
    const bits = statSync(object).mode;
    const reference = join(here, "times");
    // `touch` copies the times whole; utimes would round them.
    execFileSync("/usr/bin/touch", ["-r", object, reference]);
    const bytes = readFileSync(object);
    bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
    chmodSync(object, 0o644);
    writeFileSync(object, bytes);
    chmodSync(object, bits);
    execFileSync("/usr/bin/touch", ["-r", reference, object]);
    return;
  }
  chmodSync(object, 0o644);
  appendFileSync(object, "x");
}

async function runPrintMode(plan: AgyFixturePlan): Promise<number> {
  const settingsPath = flagValue("--settings");
  const settings =
    settingsPath !== undefined ? await Bun.file(settingsPath).json() : null;
  const outputDir = flagValue("--add-dir") ?? "";
  const prompt = flagValue("-p") ?? "";
  let orderData: unknown = null;
  try {
    orderData = JSON.parse(
      readFileSync(join(outputDir, ".jig-order.json"), "utf8"),
    );
  } catch {
    orderData = null;
  }
  log({
    event: "print",
    pid: process.pid,
    cwd: process.cwd(),
    args,
    settings,
    prompt,
    promptLength: prompt.length,
    orderData,
    env: { ...process.env },
  });
  writeFixtureFiles(outputDir, plan);
  if (plan.touchGitMetadata !== undefined)
    touchGitMetadata(plan.touchGitMetadata);
  if (plan.outlivesHarness === true) await clearParentDeathSignal();
  if (plan.stays !== undefined) await waitUntilSignalled(plan.stays, true);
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
