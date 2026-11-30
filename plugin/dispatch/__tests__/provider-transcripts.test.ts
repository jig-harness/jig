/** A provider account's original transcripts leave its directory: its own sessions as a launch ends, everything once a tick finds the account idle. */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type LaunchRecord, writeRecord } from "../lib/launches.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import { providerIdentity } from "../lib/provider-account.ts";
import {
  claimAccountDirectory,
  OWNED_MARKER,
  removeLaunchTranscripts,
  sweepProviderTranscripts,
} from "../lib/provider-transcripts.ts";
import { closeStateDb } from "../lib/state.ts";

const SESSION = "0b4f6a2e-6c1d-4e2a-9f3b-5d8c7e6a1b2c";
const OTHER = "9a8b7c6d-1e2f-4a3b-8c9d-0e1f2a3b4c5d";
const IDENTITY = providerIdentity(
  "openrouter",
  "op://Jig/router/credential",
  "https://openrouter.ai/api",
);
const PROVIDER = {
  provider: "openrouter",
  harness: "claude-code" as const,
  baseUrl: "https://openrouter.ai/api",
  identity: IDENTITY,
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});
function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "provider-transcripts-"));
  roots.push(root);
  return root;
}

/** Write each of `paths` under `dir`, making its directories. */
function place(dir: string, paths: string[], marked = true): void {
  mkdirSync(dir, { recursive: true });
  if (marked) writeFileSync(join(dir, OWNED_MARKER), "");
  for (const path of paths) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), "the pass printed its key here\n");
  }
}

const OWN = [
  `projects/p/${SESSION}.jsonl`,
  `projects/p/${SESSION}/subagents/agent-1.jsonl`,
  `file-history/${SESSION}/a.ts`,
  `todos/${SESSION}-agent-${SESSION}.json`,
  `debug/${SESSION}.txt`,
];
const OTHERS = [`projects/p/${OTHER}.jsonl`, "history.jsonl"];

function account(configDir: string): MachineAccount {
  return {
    name: "router",
    vendor: "claude",
    configDir,
    identity: IDENTITY,
    maxPerAccount: 2,
    provider: {
      harness: "claude-code",
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api",
      credential: "op://Jig/router/credential",
      billing: "pay-per-token",
      spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
      models: null,
    },
  };
}

describe("as a provider account's launch ends", () => {
  it("removes every entry of the harness's session stores that carries one of its sessions, and nothing of another's", () => {
    const configDir = temp();
    place(configDir, [...OWN, ...OTHERS]);
    expect(
      removeLaunchTranscripts(
        { provider: PROVIDER, vendor: "claude", configDir },
        [SESSION],
      ),
    ).toBeGreaterThan(0);
    for (const path of OWN)
      expect(existsSync(join(configDir, path))).toBe(false);
    for (const path of OTHERS)
      expect(existsSync(join(configDir, path))).toBe(true);
  });

  it("leaves a subscription account's directory alone: it is the host's login", () => {
    const configDir = temp();
    place(configDir, OWN);
    expect(
      removeLaunchTranscripts({ vendor: "claude", configDir }, [SESSION]),
    ).toBe(0);
    for (const path of OWN)
      expect(existsSync(join(configDir, path))).toBe(true);
  });
});

describe("a provider account's directory", () => {
  it("is marked as Jig's only when it is absent or empty at the first launch", () => {
    const absent = join(temp(), "absent");
    expect(claimAccountDirectory(absent)).toBe(true);
    expect(existsSync(join(absent, OWNED_MARKER))).toBe(true);
    // A person's own directory already holds their sessions: it is never marked.
    const persons = temp();
    place(persons, OWN, false);
    expect(claimAccountDirectory(persons)).toBe(false);
    expect(existsSync(join(persons, OWNED_MARKER))).toBe(false);
  });

  it("keeps everything when it holds no marker, at a launch's end and at a tick", async () => {
    const root = temp();
    const persons = temp();
    place(persons, [...OWN, ...OTHERS], false);
    expect(
      removeLaunchTranscripts(
        { provider: PROVIDER, vendor: "claude", configDir: persons },
        [SESSION],
      ),
    ).toBe(0);
    expect(await sweepProviderTranscripts([account(persons)], root)).toEqual(
      [],
    );
    for (const path of [...OWN, ...OTHERS])
      expect(existsSync(join(persons, path))).toBe(true);
  });
});

describe("at a tick", () => {
  function pending(id: string, configDir: string): LaunchRecord {
    return {
      version: 1,
      id,
      token: "t",
      action: "rearm",
      repo: "example-org/alpha",
      repoPath: "/repos/alpha",
      pr: 7,
      account: "router",
      vendor: "claude",
      configDir,
      wallBackoffMs: 1000,
      replaces: null,
      facts: "f",
      createdAt: "2026-11-01T00:00:00.000Z",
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

  it("removes what a crashed launch left on an idle provider account, and nothing while a launch holds it", async () => {
    const root = temp();
    const idle = join(temp(), "idle");
    const busy = join(temp(), "busy");
    place(idle, [...OWN, ...OTHERS, ".claude.json"]);
    place(busy, OWN);
    writeRecord(pending("20261101T000000Z-abcdef01", busy), root);
    const { provider: _provider, ...subscription } = account(
      join(temp(), "subscription"),
    );
    const accounts: MachineAccount[] = [
      account(idle),
      { ...account(busy), name: "router-busy" },
      // A subscription account's directory is never swept.
      subscription,
    ];
    place(subscription.configDir, OWN);
    expect(await sweepProviderTranscripts(accounts, root)).toEqual(["router"]);
    for (const path of [...OWN, ...OTHERS])
      expect(existsSync(join(idle, path))).toBe(false);
    // The account's own settings stay: only the session stores go.
    expect(existsSync(join(idle, ".claude.json"))).toBe(true);
    for (const path of OWN) {
      expect(existsSync(join(busy, path))).toBe(true);
      expect(existsSync(join(subscription.configDir, path))).toBe(true);
    }
  });
});
