/**
 * A provider launch that never started gives its reservation back (a
 * refused credential in its wrapper, a person's clear of its pending
 * record), and a provider's rate limit waits as long as its billing says.
 */
import { afterEach, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { closeDatabase } from "../../shared/records/db.ts";
import { setDefaultLedgerPath } from "../../shared/outbound/ledger.ts";
import {
  launchPass,
  reservePass,
} from "../../shared/outbound/provider-budget.ts";
import { classifyProviderRefusal } from "../../shared/outbound/provider-refusal.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { dump } from "../../shared/yaml.ts";
import { clearMain } from "../clear.ts";
import { type LaunchRecord, writeRecord } from "../lib/launches.ts";
import { providerIdentity } from "../../shared/machine-file/provider-account.ts";
import { parkForRefusal } from "../lib/provider-park.ts";
import { launchUsage } from "../lib/provider-usage.ts";
import { closeStateDb } from "../lib/state.ts";
import { accountWall } from "../lib/walls.ts";
import { type World, world } from "./fixtures.ts";
import { memoryRecords } from "./memory-shared-records.ts";
import { earlierRecord, exitWritten } from "./launch-fixtures.ts";

const RUN_TS = resolve(import.meta.dir, "../run.ts");
const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");
const REFERENCE = "op://Jig/router/credential";
const BASE = "https://openrouter.ai/api";
const IDENTITY = providerIdentity("openrouter", REFERENCE, BASE);
const PROVIDER = {
  provider: "openrouter",
  harness: "claude-code" as const,
  baseUrl: BASE,
  identity: IDENTITY,
};

const roots: string[] = [];
let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
  setDefaultLedgerPath(null);
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    closeDatabase(join(root, "budget.sqlite"));
    rmSync(root, { recursive: true, force: true });
  }
});
function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "provider-giveback-"));
  roots.push(root);
  return root;
}

function reserve(path: string, launch: string): void {
  reservePass(
    {
      launch,
      account: IDENTITY,
      provider: "openrouter",
      stage: "Rearm",
      item: "PR #7",
      repository: "example-org/example-repo",
      reservedMicros: 2_000_000,
      zone: "UTC",
      at: currentMs(),
    },
    path,
  );
}

it.skipIf(process.platform === "win32")(
  "a wrapper whose credential is refused starts nothing and gives the reservation back",
  async () => {
    const w = world();
    current = w;
    const configDir = join(w.root, "config-router");
    mkdirSync(configDir, { recursive: true });
    const command = join(w.root, "credential.ts");
    writeFileSync(command, "process.exit(1);\n");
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
            base_url: BASE,
            credential: REFERENCE,
            spend_cap: { daily: "20.00" },
            config_dir: configDir,
          },
        ],
      }),
    );
    const id = "20261129T080000Z-abcdef31";
    earlierRecord(w, {
      id,
      account: "router",
      token: "the-token",
      configDir,
      provider: PROVIDER,
    });
    const budget = join(
      w.home,
      ".local",
      "state",
      "jig",
      "tracker",
      "budget.sqlite",
    );
    reserve(budget, id);
    expect(launchPass(id, budget)).toMatchObject({ source: "reserved" });
    closeDatabase(budget);
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${BUNFIG}`,
        RUN_TS,
        id,
        "the-token",
      ],
      { cwd: w.repo, env: w.env, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 2);
    expect(stderr).toContain("credential-command");
    expect(exitWritten(w, id)).toBe(true);
    expect(launchPass(id, budget)).toBeNull();
  },
);

function pending(id: string): LaunchRecord {
  return {
    version: 1,
    id,
    token: "t",
    action: "rearm",
    repo: "example-org/example-repo",
    repoPath: "/r",
    pr: 7,
    account: "router",
    vendor: "claude",
    configDir: "/c",
    wallBackoffMs: 1,
    replaces: null,
    facts: "f",
    createdAt: "2026-01-01T00:00:00.000Z",
    workspace: null,
    attempts: [],
    item: null,
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    provider: PROVIDER,
  };
}

it("a person's clear of a pending provider launch gives its reservation back", async () => {
  const root = temp();
  const budget = join(root, "budget.sqlite");
  setDefaultLedgerPath(budget);
  const id = "20260101T000000Z-aaaaaaab";
  writeRecord(pending(id), root);
  reserve(budget, id);
  const quiet = [console.error, console.log];
  console.error = () => undefined;
  console.log = () => undefined;
  try {
    expect(await clearMain(id, root, memoryRecords().forge)).toBe(0);
  } finally {
    [console.error, console.log] = quiet as [
      typeof console.error,
      typeof console.log,
    ];
  }
  expect(launchPass(id, budget)).toBeNull();
});

const ACCOUNT = { account: "router", vendor: "claude", configDir: "/c" };
const LISTED = { name: "router", vendor: "claude", configDir: "/c" };

it("a named reset four days out is the wall, however far", () => {
  const root = temp();
  const now = currentMs();
  const reset = now + 4 * 24 * 3_600_000;
  const refusal = classifyProviderRefusal(
    `API Error: 429 {"error":{"message":"resets at ${isoFromMs(reset)}"}}`,
    now,
  );
  if (refusal === null) throw new Error("no refusal read");
  parkForRefusal(ACCOUNT, refusal, {
    zone: "UTC",
    wallBackoffMs: 3_600_000,
    flatRate: true,
    observedMs: now,
    root,
  });
  expect(parseMs(accountWall(LISTED, now, root)?.resetAt ?? "")).toBe(reset);
});

it("a rate limit with no named reset waits wall_backoff on a flat-rate plan, and a minute doubling with each repeat on a pay-per-token key", () => {
  const now = currentMs();
  const refusal = {
    class: "rate-limited" as const,
    resetAtMs: null,
    evidence: "429",
  };
  const flat = temp();
  parkForRefusal(ACCOUNT, refusal, {
    zone: "UTC",
    wallBackoffMs: 3_600_000,
    flatRate: true,
    observedMs: now,
    root: flat,
  });
  expect(parseMs(accountWall(LISTED, now, flat)?.resetAt ?? "")).toBe(
    now + 3_600_000,
  );
  const metered = temp();
  const waits: number[] = [];
  let at = now;
  for (let i = 0; i < 3; i++) {
    parkForRefusal(ACCOUNT, refusal, {
      zone: "UTC",
      wallBackoffMs: 3_600_000,
      observedMs: at,
      root: metered,
    });
    const lifts = parseMs(accountWall(LISTED, at, metered)?.resetAt ?? "");
    waits.push(lifts - at);
    at = lifts + 1;
  }
  expect(waits).toEqual([60_000, 120_000, 240_000]);
});

it("a usage read leaves the cost unknown when any of the launch's sessions has no transcript", () => {
  const configDir = temp();
  const session = "0b6d8f2e-1c3a-4e5f-9a7b-2d4c6e8f0a1b";
  const project = join(configDir, "projects", "work-tree");
  mkdirSync(project, { recursive: true });
  copyFileSync(
    resolve(
      import.meta.dir,
      "../../shared/__tests__/fixtures/provider-answers/claude-code-transcript-usage.jsonl",
    ),
    join(project, `${session}.jsonl`),
  );
  const record = {
    vendor: "claude",
    configDir,
    createdAt: isoFromMs(currentMs()),
  };
  expect(launchUsage(record, [session])).toMatchObject({
    inputTokens: 400_000,
  });
  expect(
    launchUsage(record, [session, "1c2d3e4f-0000-4000-8000-000000000000"]),
  ).toBeNull();
});
