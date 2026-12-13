/**
 * Claude Code provider-account profiles provision workspace trust in
 * `$CLAUDE_CONFIG_DIR/.claude.json` so headless passes honour the repository's
 * tracked `.claude/settings.json` without an interactive trust prompt, while
 * preserving existing Claude Code state and failing closed on unsafe or
 * malformed files.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { dump } from "../../shared/yaml.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import { providerIdentity } from "../lib/provider-account.ts";
import {
  claimAccountDirectory,
  sweepProviderTranscripts,
} from "../lib/provider-transcripts.ts";
import {
  provisionClaudeWorkspaceTrust,
  provisionWorkspaceTrust,
} from "../lib/provider-workspace-trust.ts";
import { closeStateDb } from "../lib/state.ts";
import { stageCommand } from "../run.ts";
import { checkoutOn, type World, world } from "./fixtures.ts";
import { earlierRecord } from "./launch-fixtures.ts";

const RUN_TS = resolve(import.meta.dir, "../run.ts");
const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");
const REFERENCE = "op://Jig/router/credential";
const IDENTITY = providerIdentity(
  "openrouter",
  REFERENCE,
  "https://openrouter.ai/api",
);

const roots: string[] = [];
let currentWorld: World | null = null;

afterEach(() => {
  currentWorld?.close();
  currentWorld = null;
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "provider-workspace-trust-"));
  roots.push(root);
  return root;
}

async function runWrapper(w: World, id: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      RUN_TS,
      id,
      "the-token",
    ],
    {
      cwd: w.repo,
      env: w.env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function writeProviderMachine(
  w: World,
  configDir: string,
  contextWindow: number,
): void {
  const command = join(w.root, "credential.ts");
  writeFileSync(
    command,
    'process.stdout.write("sentinel-trust-token-12345\\n");\n',
  );
  mkdirSync(join(w.home, ".jig"), { recursive: true });
  writeFileSync(
    join(w.home, ".jig", "dispatch.yaml"),
    dump({
      runtime: "orca",
      repositories: [{ path: w.repo, stages: ["rearm"] }],
      credential_command: [process.execPath, command],
      accounts: [
        {
          name: "router",
          kind: "provider",
          harness: "claude-code",
          provider: "openrouter",
          base_url: "https://openrouter.ai/api",
          credential: REFERENCE,
          spend_cap: { daily: "20.00" },
          model: "gateway/custom-model",
          context_window: contextWindow,
          config_dir: configDir,
        },
      ],
    }),
  );
}

function recordProviderLaunch(
  w: World,
  id: string,
  configDir: string,
  workspace: string,
): void {
  earlierRecord(w, {
    id,
    account: "router",
    token: "the-token",
    configDir,
    workspace: { id: `ws-${id}`, path: workspace },
    provider: {
      provider: "openrouter",
      harness: "claude-code",
      baseUrl: "https://openrouter.ai/api",
      identity: IDENTITY,
      model: "gateway/custom-model",
      contextWindow: 200000,
    },
  });
}

/** A `.claude.json` text whose projects carry `trusted` for both the plain and canonical forms of each path. */
function claudeJsonTrusting(entries: Record<string, unknown>): string {
  const projects: Record<string, unknown> = {};
  for (const [path, trusted] of Object.entries(entries)) {
    const entry =
      trusted === undefined ? {} : { hasTrustDialogAccepted: trusted };
    projects[resolve(path)] = entry;
    projects[realpathSync(path)] = entry;
  }
  return `${JSON.stringify({ machineID: "machine-1", projects }, null, 2)}\n`;
}

/** Claim `configDir` and seed it with an existing `.claude.json`, as a profile a person provisioned or an earlier launch created. */
function seedProfile(configDir: string, text: string): string {
  expect(claimAccountDirectory(configDir)).toBe(true);
  const path = join(configDir, ".claude.json");
  writeFileSync(path, text);
  return path;
}

describe("Claude Code provider workspace trust provisioning", () => {
  it("declares workspaceTrust on the Claude Code harness environment", () => {
    expect(harnessNamed("claude")?.environment.workspaceTrust).toBe(
      "claude-json",
    );
    expect(harnessNamed("codex")?.environment.workspaceTrust).toBeUndefined();
    expect(
      harnessNamed("opencode")?.environment.workspaceTrust,
    ).toBeUndefined();
  });

  it("reports the selected Claude provider model for a headless stage", () => {
    const w = world();
    currentWorld = w;
    const launch = earlierRecord(w, {
      id: "20261212T090000Z-abcdef01",
      account: "router",
      action: "pickup",
      headless: true,
      provider: {
        provider: "openrouter",
        harness: "claude-code",
        baseUrl: "https://openrouter.ai/api",
        identity: IDENTITY,
        model: "gateway/custom-model",
        contextWindow: 200000,
      },
    });

    const command = stageCommand(launch);
    expect(command.model).toBe("gateway/custom-model");
    expect(command.argv).toContain("gateway/custom-model");
  });

  it("creates .claude.json trusting both primary repo and worktree paths on a fresh claimed profile", () => {
    const root = temp();
    const configDir = join(root, "profile");
    const repoPath = join(root, "repo");
    const worktreePath = join(root, "worktrees", "wt-1");
    mkdirSync(repoPath, { recursive: true });
    mkdirSync(worktreePath, { recursive: true });

    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(
      provisionWorkspaceTrust(configDir, "claude-json", [
        repoPath,
        worktreePath,
      ]),
    ).toEqual({ ok: true, value: undefined });

    const data = JSON.parse(
      readFileSync(join(configDir, ".claude.json"), "utf8"),
    ) as { projects: Record<string, Record<string, unknown>> };
    expect(data.projects[resolve(repoPath)]).toEqual({
      hasTrustDialogAccepted: true,
    });
    expect(data.projects[resolve(worktreePath)]).toEqual({
      hasTrustDialogAccepted: true,
    });
  });

  it("refuses to replace an existing profile when it needs a trust update", () => {
    const root = temp();
    const configDir = join(root, "profile");
    const repoPath = join(root, "repo");
    const otherPath = join(root, "other");
    mkdirSync(repoPath, { recursive: true });

    expect(claimAccountDirectory(configDir)).toBe(true);
    const existing = `${JSON.stringify(
      {
        firstStartTime: "2026-12-01T00:00:00.000Z",
        machineID: "machine-1",
        projects: {
          [otherPath]: {
            hasTrustDialogAccepted: false,
            allowedTools: ["Read"],
          },
          [resolve(repoPath)]: {
            hasTrustDialogAccepted: false,
            allowedTools: ["Bash(bun test)"],
            lastSessionId: "sess-1",
          },
        },
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(configDir, ".claude.json"), existing);

    const provisioned = provisionClaudeWorkspaceTrust(configDir, [repoPath]);
    expect(provisioned.ok).toBe(false);
    if (provisioned.ok) throw new Error("expected workspace trust refusal");
    expect(provisioned.failure.reason).toContain("will not replace");
    expect(readFileSync(join(configDir, ".claude.json"), "utf8")).toBe(
      existing,
    );
  });

  it("is idempotent and skips writing when every requested path is already trusted", () => {
    const root = temp();
    const configDir = join(root, "profile");
    const repoPath = join(root, "repo");
    mkdirSync(repoPath, { recursive: true });

    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(provisionClaudeWorkspaceTrust(configDir, [repoPath])).toEqual({
      ok: true,
      value: undefined,
    });
    const claudeJson = join(configDir, ".claude.json");
    const beforeText = readFileSync(claudeJson, "utf8");
    const beforeMtime = statSync(claudeJson).mtimeMs;

    expect(provisionClaudeWorkspaceTrust(configDir, [repoPath])).toEqual({
      ok: true,
      value: undefined,
    });
    expect(readFileSync(claudeJson, "utf8")).toBe(beforeText);
    expect(statSync(claudeJson).mtimeMs).toBe(beforeMtime);
  });

  it("trusts both the symlink path and its canonical realpath when they differ", () => {
    if (process.platform === "win32") return;
    const root = temp();
    const configDir = join(root, "profile");
    const realRepo = join(root, "real-repo");
    const linkRepo = join(root, "link-repo");
    mkdirSync(realRepo, { recursive: true });
    symlinkSync(realRepo, linkRepo);

    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(provisionClaudeWorkspaceTrust(configDir, [linkRepo])).toEqual({
      ok: true,
      value: undefined,
    });

    const data = JSON.parse(
      readFileSync(join(configDir, ".claude.json"), "utf8"),
    ) as { projects: Record<string, Record<string, unknown>> };
    expect(data.projects[resolve(linkRepo)]).toEqual({
      hasTrustDialogAccepted: true,
    });
    expect(data.projects[realpathSync(linkRepo)]).toEqual({
      hasTrustDialogAccepted: true,
    });
  });

  it("refuses unowned directories, symlinks, relative paths, and malformed .claude.json", () => {
    const root = temp();
    const unowned = join(root, "unowned");
    mkdirSync(unowned, { recursive: true });
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });

    const unownedResult = provisionClaudeWorkspaceTrust(unowned, [repo]);
    expect(unownedResult.ok).toBe(false);
    expect(existsSync(join(unowned, ".claude.json"))).toBe(false);

    const owned = join(root, "owned");
    expect(claimAccountDirectory(owned)).toBe(true);

    expect(provisionClaudeWorkspaceTrust(owned, ["relative/path"]).ok).toBe(
      false,
    );
    expect(provisionClaudeWorkspaceTrust(owned, [""]).ok).toBe(false);
    expect(provisionClaudeWorkspaceTrust(owned, []).ok).toBe(false);

    const notDir = join(root, "not-a-dir");
    writeFileSync(notDir, "file");
    expect(
      provisionClaudeWorkspaceTrust(owned, [join(notDir, "child")]).ok,
    ).toBe(false);

    writeFileSync(join(owned, ".claude.json"), "{bad json");
    expect(provisionClaudeWorkspaceTrust(owned, [repo]).ok).toBe(false);

    writeFileSync(join(owned, ".claude.json"), '["not-an-object"]');
    expect(provisionClaudeWorkspaceTrust(owned, [repo]).ok).toBe(false);

    writeFileSync(join(owned, ".claude.json"), '{"projects": []}');
    expect(provisionClaudeWorkspaceTrust(owned, [repo]).ok).toBe(false);

    writeFileSync(
      join(owned, ".claude.json"),
      JSON.stringify({ projects: { [resolve(repo)]: "not-an-object" } }),
    );
    expect(provisionClaudeWorkspaceTrust(owned, [repo]).ok).toBe(false);

    if (process.platform !== "win32") {
      const symlinkOwned = join(root, "symlink-owned");
      expect(claimAccountDirectory(symlinkOwned)).toBe(true);
      const outside = join(root, "outside.json");
      writeFileSync(outside, "{}\n");
      symlinkSync(outside, join(symlinkOwned, ".claude.json"));
      expect(provisionClaudeWorkspaceTrust(symlinkOwned, [repo]).ok).toBe(
        false,
      );
      expect(readFileSync(outside, "utf8")).toBe("{}\n");
    }
  });

  it("survives idle session cleanup", async () => {
    const root = temp();
    const configDir = join(root, "profile");
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(provisionClaudeWorkspaceTrust(configDir, [repo])).toEqual({
      ok: true,
      value: undefined,
    });
    const account: MachineAccount = {
      name: "router",
      vendor: "claude",
      configDir,
      identity: IDENTITY,
      maxPerAccount: 2,
      provider: {
        harness: "claude-code",
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api",
        credential: REFERENCE,
        billing: "pay-per-token",
        spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
        models: null,
      },
    };
    const swept = await sweepProviderTranscripts([account], root);
    expect(swept).toEqual(["router"]);
    const data = JSON.parse(
      readFileSync(join(configDir, ".claude.json"), "utf8"),
    ) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> };
    expect(data.projects[resolve(repo)]?.hasTrustDialogAccepted).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "provisions workspace trust and context window in a real wrapper launch and refuses context-window drift",
    async () => {
      const w = world();
      currentWorld = w;
      const configDir = join(w.root, "config-router");
      const worktree = join(w.root, "worktree-pr42");
      checkoutOn(w.repo, worktree, "pr42", w.env);
      writeProviderMachine(w, configDir, 200000);

      const id = "20261212T100000Z-abcdef01";
      earlierRecord(w, {
        id,
        account: "router",
        token: "the-token",
        configDir,
        workspace: { id: "ws-1", path: worktree },
        provider: {
          provider: "openrouter",
          harness: "claude-code",
          baseUrl: "https://openrouter.ai/api",
          identity: IDENTITY,
          model: "gateway/custom-model",
          contextWindow: 200000,
        },
      });
      writeFileSync(
        join(w.dir, "drive-env"),
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS\nCLAUDE_CODE_DISABLE_1M_CONTEXT\n",
      );

      const ran = await runWrapper(w, id);
      expectSpawnExit(ran, 0);

      const claudeJson = JSON.parse(
        readFileSync(join(configDir, ".claude.json"), "utf8"),
      ) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> };
      expect(claudeJson.projects[resolve(w.repo)]?.hasTrustDialogAccepted).toBe(
        true,
      );
      // A linked worktree's trust resolves to its primary checkout root.
      expect(claudeJson.projects[resolve(worktree)]).toBeUndefined();

      const stageEnv = JSON.parse(
        readFileSync(join(w.dir, "drive-env.json"), "utf8"),
      ) as Record<string, string | null>;
      expect(stageEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("200000");
      expect(stageEnv.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeNull();

      // Drift in context_window between admission and launch refuses before the stage starts.
      writeProviderMachine(w, configDir, 400000);
      const driftedId = "20261212T100100Z-abcdef02";
      earlierRecord(w, {
        id: driftedId,
        account: "router",
        token: "the-token",
        configDir,
        workspace: { id: "ws-1", path: worktree },
        provider: {
          provider: "openrouter",
          harness: "claude-code",
          baseUrl: "https://openrouter.ai/api",
          identity: IDENTITY,
          model: "gateway/custom-model",
          contextWindow: 200000,
        },
      });
      const drifted = await runWrapper(w, driftedId);
      expectSpawnExit(drifted, 2);
      expect(drifted.stderr).toContain("no longer the provider account");
    },
  );

  it.skipIf(process.platform === "win32")(
    "admits a linked worktree launch when the existing profile trusts only the primary checkout, leaving it untouched",
    async () => {
      const w = world();
      currentWorld = w;
      const configDir = join(w.root, "config-router");
      const worktree = join(w.root, "worktree-pr42");
      checkoutOn(w.repo, worktree, "pr42", w.env);
      writeProviderMachine(w, configDir, 200000);
      const existing = claudeJsonTrusting({ [w.repo]: true });
      const claudeJson = seedProfile(configDir, existing);

      const id = "20261213T100000Z-abcdef11";
      recordProviderLaunch(w, id, configDir, worktree);
      const ran = await runWrapper(w, id);
      expectSpawnExit(ran, 0);
      expect(readFileSync(claudeJson, "utf8")).toBe(existing);
    },
  );

  it.skipIf(process.platform === "win32")(
    "runs launches in two fresh linked worktrees on one profile: the first creates it trusting the primary, the second reuses it",
    async () => {
      const w = world();
      currentWorld = w;
      const configDir = join(w.root, "config-router");
      const first = join(w.root, "worktree-pr42");
      const second = join(w.root, "worktree-pr43");
      checkoutOn(w.repo, first, "pr42", w.env);
      checkoutOn(w.repo, second, "pr43", w.env);
      writeProviderMachine(w, configDir, 200000);
      const claudeJson = join(configDir, ".claude.json");

      const firstId = "20261213T100100Z-abcdef12";
      recordProviderLaunch(w, firstId, configDir, first);
      expectSpawnExit(await runWrapper(w, firstId), 0);
      const created = readFileSync(claudeJson, "utf8");
      const data = JSON.parse(created) as {
        projects: Record<string, { hasTrustDialogAccepted?: boolean }>;
      };
      expect(data.projects[resolve(w.repo)]?.hasTrustDialogAccepted).toBe(true);
      expect(data.projects[resolve(first)]).toBeUndefined();

      const secondId = "20261213T100200Z-abcdef13";
      recordProviderLaunch(w, secondId, configDir, second);
      expectSpawnExit(await runWrapper(w, secondId), 0);
      expect(readFileSync(claudeJson, "utf8")).toBe(created);
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses a linked worktree launch when the existing profile does not trust the primary checkout, leaving it untouched",
    async () => {
      const w = world();
      currentWorld = w;
      const worktree = join(w.root, "worktree-pr42");
      checkoutOn(w.repo, worktree, "pr42", w.env);
      const cases: [string, string][] = [
        ["20261213T100300Z-abcdef14", claudeJsonTrusting({ [w.repo]: false })],
        [
          "20261213T100400Z-abcdef15",
          claudeJsonTrusting({ [worktree]: true, [w.repo]: undefined }),
        ],
      ];
      for (const [id, existing] of cases) {
        const configDir = join(w.root, `config-${id}`);
        writeProviderMachine(w, configDir, 200000);
        const claudeJson = seedProfile(configDir, existing);
        recordProviderLaunch(w, id, configDir, worktree);
        const ran = await runWrapper(w, id);
        expectSpawnExit(ran, 2);
        expect(ran.stderr).toContain("will not replace");
        expect(readFileSync(claudeJson, "utf8")).toBe(existing);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "still checks a workspace that is not a linked worktree of the primary checkout and refuses it when untrusted",
    async () => {
      const w = world();
      currentWorld = w;
      const configDir = join(w.root, "config-router");
      const separate = join(w.root, "separate-checkout");
      mkdirSync(separate, { recursive: true });
      expectSpawnExit(
        Bun.spawnSync(["git", "init", "-q", separate], {
          env: w.env,
          stdout: "pipe",
          stderr: "pipe",
        }),
        0,
      );
      writeProviderMachine(w, configDir, 200000);
      const existing = claudeJsonTrusting({ [w.repo]: true });
      const claudeJson = seedProfile(configDir, existing);

      const id = "20261213T100500Z-abcdef16";
      recordProviderLaunch(w, id, configDir, separate);
      const ran = await runWrapper(w, id);
      expectSpawnExit(ran, 2);
      expect(ran.stderr).toContain("will not replace");
      expect(readFileSync(claudeJson, "utf8")).toBe(existing);
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not treat a checkout with a separate Git directory beside the primary's as its linked worktree",
    async () => {
      const w = world();
      currentWorld = w;
      const configDir = join(w.root, "config-router");
      const separate = join(w.root, "separate-gitdir-checkout");
      mkdirSync(separate, { recursive: true });
      // Both common directories live directly under one parent, which is what
      // a parent-of-common-dir comparison would wrongly call one checkout.
      const gitDir = join(dirname(join(w.repo, ".git")), "other.git");
      expectSpawnExit(
        Bun.spawnSync(
          ["git", "init", "-q", `--separate-git-dir=${gitDir}`, separate],
          { env: w.env, stdout: "pipe", stderr: "pipe" },
        ),
        0,
      );
      writeProviderMachine(w, configDir, 200000);
      const existing = claudeJsonTrusting({ [w.repo]: true });
      const claudeJson = seedProfile(configDir, existing);

      const id = "20261213T100600Z-abcdef17";
      recordProviderLaunch(w, id, configDir, separate);
      const ran = await runWrapper(w, id);
      expectSpawnExit(ran, 2);
      expect(ran.stderr).toContain("will not replace");
      expect(readFileSync(claudeJson, "utf8")).toBe(existing);
    },
  );
});
