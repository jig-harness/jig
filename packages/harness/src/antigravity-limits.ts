// Scope: read Antigravity's account figures in the managed client isolation.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMs } from "../../../plugin/shared/time.ts";
import type { Environment } from "./agent-env.ts";
import {
  ANTIGRAVITY_PROFILE_ENV,
  ANTIGRAVITY_SIGN_IN,
  antigravitySignInProblem,
  validateProfileDir,
} from "./antigravity.ts";
import { initSmokeRepo, runBounded } from "./clients/check-sandbox.ts";
import { isolate } from "./isolation.ts";
import type { Limits, LimitsWindow } from "./limits-command.ts";
import type { InstallationRecord, InstalledTool } from "./record.ts";
import { fields, type Parsed, parseJson } from "./shape.ts";
import { now } from "./time.ts";

const held = <T>(parsed: Parsed<T>) => (parsed.ok ? parsed.value : undefined);

const LOOK_MS = 15_000;
const UNKNOWN = {
  state: "unknown",
  reason: "Antigravity usage is unavailable",
} as const;

const buckets = {
  "gemini-5h": ["gemini", "short"],
  "gemini-weekly": ["gemini", "weekly"],
  "3p-5h": ["claude-gpt", "short"],
  "3p-weekly": ["claude-gpt", "weekly"],
} as const;

function windowOf(raw: unknown, nowMs: number): LimitsWindow | undefined {
  const bucket = held(fields(raw, "bucket"));
  if (!bucket) return undefined;
  const { id, remaining_fraction: fraction, reset_time: reset } = bucket;
  if (typeof id !== "string" || !Object.hasOwn(buckets, id)) return undefined;
  if (
    typeof fraction !== "number" ||
    fraction < 0 ||
    fraction > 1 ||
    typeof reset !== "string"
  )
    return undefined;
  const resetsAtMs = parseMs(reset);
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= nowMs) return undefined;
  const [group, name] = buckets[id as keyof typeof buckets];
  return { group, name, resetsAtMs, usedPercent: (1 - fraction) * 100 };
}

/** The CLI's JSON keeps group and window IDs independent of display text. */
function antigravityWindows(stdout: string, nowMs: number): LimitsWindow[] {
  const envelope = held(parseJson(stdout, fields, "usage"));
  if (envelope?.status !== "SUCCESS") return [];
  const command = held(fields(envelope.command, "command"));
  if (command?.name !== "usage") return [];
  const data = held(fields(command.data, "data"));
  const groups = data?.groups;
  if (!Array.isArray(groups)) return [];
  const windows = new Map<string, LimitsWindow>();
  for (const raw of groups) {
    const group = held(fields(raw, "group"));
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      const window = windowOf(bucket, nowMs);
      if (window) windows.set(`${window.group}:${window.name}`, window);
    }
  }
  return [...windows.values()];
}

export async function antigravityLimits(
  tool: InstalledTool,
  record: InstallationRecord,
  env: Environment,
): Promise<Limits> {
  const profile = env[ANTIGRAVITY_PROFILE_ENV];
  if (profile === undefined || validateProfileDir(profile)) return UNKNOWN;
  const signIn = antigravitySignInProblem(join(profile, ANTIGRAVITY_SIGN_IN));
  if (signIn) return { state: "credential-revoked", reason: signIn.reason };
  const deadlineAtMs = now() + LOOK_MS;
  const scratch = mkdtempSync(join(tmpdir(), "jig-agy-usage-"));
  try {
    return await readUsage(tool, record, env, scratch, deadlineAtMs);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function readUsage(
  tool: InstalledTool,
  record: InstallationRecord,
  env: Environment,
  scratch: string,
  deadlineAtMs: number,
): Promise<Limits> {
  const repo = initSmokeRepo(scratch);
  if (!repo.ok) return UNKNOWN;
  const workspace = repo.value;
  const gitDir = join(workspace, ".git");
  const outputDir = join(scratch, "output");
  const snapshot = join(scratch, "snapshot.json");
  mkdirSync(outputDir);
  writeFileSync(snapshot, "{}");
  const head = await runBounded("/usr/bin/git", ["rev-parse", "HEAD"], {
    cwd: workspace,
    env: {
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    timeoutMs: Math.max(1, deadlineAtMs - now()),
  });
  const commit = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40}$/.test(commit)) return UNKNOWN;
  const isolated = await isolate(
    { workspace, outputDir, tool },
    snapshot,
    { gitDir, commonDir: gitDir, commit },
    record,
    env,
    join(scratch, "isolation"),
    deadlineAtMs,
  );
  if (!isolated.ok)
    return isolated.code === "credential-revoked"
      ? {
          state: "credential-revoked",
          reason: isolated.reason,
        }
      : UNKNOWN;
  try {
    const { program, args } = isolated.value.enter(tool.program, [
      "usage",
      "--json",
    ]);
    const ran = await runBounded(program, args, {
      cwd: workspace,
      env: isolated.value.env,
      timeoutMs: Math.max(1, deadlineAtMs - now()),
    });
    if (ran.code !== 0) {
      return /\b(?:invalid_grant|not signed in|please run agy login)\b/i.test(
        `${ran.stdout}\n${ran.stderr}`,
      )
        ? {
            state: "credential-revoked",
            reason: "The Antigravity profile needs a sign-in",
          }
        : UNKNOWN;
    }
    const windows = antigravityWindows(ran.stdout, now());
    return windows.length
      ? { state: "ok", reason: "Antigravity reported usage", windows }
      : UNKNOWN;
  } finally {
    isolated.value.end();
  }
}
