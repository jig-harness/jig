// Scope: a source that refuses the Hub's credential (#4245). The refusal is
// kept per credential until the source answers again, and a refused GitHub
// owner raises the token alarm on Health and through Web Push, which needs
// nothing from GitHub, also when that owner's repository is the only one.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveViewerGrant } from "../../core/viewer/ports.ts";
import type { StoredPushSubscription } from "../../push/store.ts";
import { ingestTokenAlarms, ownerReposMap } from "../../push/token-alarms.ts";
import {
  type CredentialChange,
  createCredentialRefusals,
} from "../credential-refusals.ts";
import { projectLogRecord } from "../../core/log-record.ts";
import { SOURCE_LOG_EVENTS, sourceCredential } from "../source-log.ts";
import type { SourcesConfig } from "../sources-config.ts";
import { inspectTokenRenewals } from "../token-renewal-health.ts";

const OWNER = "10";
const SECRET = "ghp_private-token-marker";

function oneRepository(tokenFile: string): SourcesConfig {
  return {
    registries: [],
    checkpointKeys: [],
    github: {
      webhookSecretFiles: [],
      callsPerHour: 1000,
      owners: [{ ownerId: OWNER, tokenFile }],
      repositories: [
        {
          owner: "sample",
          ownerId: OWNER,
          name: "widgets",
          repositoryId: "101",
        },
      ],
    },
  };
}

/** A static personal token: no end, no renewal status file. */
function staticToken() {
  const directory = mkdtempSync(join(tmpdir(), "jig-refused-credential-"));
  const file = join(directory, "token");
  writeFileSync(file, `${SECRET}\n`, { mode: 0o600 });
  return {
    file,
    [Symbol.dispose]: () => rmSync(directory, { recursive: true, force: true }),
  };
}

describe("the refusals of each credential", () => {
  test("change once when a source refuses, and once when it answers again", () => {
    let now = 1_000;
    const changes: CredentialChange[] = [];
    const refusals = createCredentialRefusals({
      nowMs: () => now,
      onChange: (change) => changes.push(change),
    });
    const github = refusals.of("github", OWNER);
    const linear = refusals.of("linear");

    github("accepted");
    expect(changes).toEqual([]);
    github("refused");
    now = 2_000;
    github("refused");
    expect(refusals.githubSince(OWNER)).toBe(1_000);
    expect(refusals.githubSince("20")).toBeUndefined();
    linear("refused");
    expect(changes).toEqual([
      { source: "github", ownerId: OWNER, refused: true, sinceMs: 1_000 },
      { source: "linear", ownerId: null, refused: true, sinceMs: 2_000 },
    ]);

    now = 3_000;
    github("accepted");
    github("accepted");
    expect(refusals.githubSince(OWNER)).toBeUndefined();
    expect(changes.at(-1)).toEqual({
      source: "github",
      ownerId: OWNER,
      refused: false,
      sinceMs: 1_000,
    });
    expect(changes).toHaveLength(3);
  });
});

describe("a refused GitHub owner on Health", () => {
  test("names the owner, what happened and what to do, never the token", () => {
    using token = staticToken();
    const config = oneRepository(token.file);
    // A static token has nothing to renew, so Health is silent about it.
    expect(inspectTokenRenewals(config, 5_000)).toEqual([]);

    const [entry, ...rest] = inspectTokenRenewals(
      config,
      5_000,
      undefined,
      (ownerId) => (ownerId === OWNER ? 4_000 : undefined),
    );
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      ownerId: OWNER,
      owner: "sample",
      state: "failed",
      checkedAtMs: 4_000,
      endsAtMs: null,
      alarmed: true,
      repositoryIds: ["101"],
    });
    expect(entry?.reason).toContain("GitHub refuses");
    expect(entry?.reason).toMatch(/replace or renew/i);
    expect(JSON.stringify(entry)).not.toContain(SECRET);
    expect(JSON.stringify(entry)).not.toContain(token.file);
  });
});

describe("a refused GitHub owner through Web Push", () => {
  const viewer = {
    principalId: "front:alice@example.com",
    repositories: ["sample/widgets"],
    capabilities: ["health.read"],
  } as unknown as LiveViewerGrant;
  const subscription = {
    subscriptionId: "device-1",
    eventKinds: ["token-renewal"],
  } as unknown as StoredPushSubscription;

  function ingest(config: SourcesConfig, refusedSince?: number) {
    const committed: { ownerId: string; alarmed: boolean }[][] = [];
    const rows: unknown[] = [];
    ingestTokenAlarms({
      sources: config,
      subs: [subscription],
      viewerOf: () => viewer,
      ownerRepos: ownerReposMap(config),
      nowMs: 5_000,
      refusedSince: () => refusedSince,
      commit: (states, buildRows) => {
        committed.push([...states]);
        rows.push(
          ...buildRows(
            states
              .filter(({ alarmed }) => alarmed)
              .map(({ ownerId }) => ({ ownerId, alert: "alarm", incident: 1 })),
          ),
        );
      },
    });
    return { committed, rows };
  }

  test("alarms the owner of the only repository, and clears once GitHub answers", () => {
    using token = staticToken();
    const config = oneRepository(token.file);
    const refused = ingest(config, 4_000);
    expect(refused.committed).toEqual([[{ ownerId: OWNER, alarmed: true }]]);
    expect(refused.rows).toEqual([
      expect.objectContaining({
        subscriptionId: "device-1",
        kind: "token-renewal",
        alert: "alarm",
        path: "/#health",
      }),
    ]);
    expect(ingest(config).committed).toEqual([
      [{ ownerId: OWNER, alarmed: false }],
    ]);
  });
});

describe("the log of a refused credential", () => {
  test("keeps every field, and says what to do only while refused", () => {
    const logged = (change: CredentialChange) =>
      projectLogRecord(sourceCredential(change), 9_000, SOURCE_LOG_EVENTS);
    expect(
      logged({
        source: "github",
        ownerId: OWNER,
        refused: true,
        sinceMs: 1_000,
      }),
    ).toEqual({
      entry: {
        atMs: 9_000,
        level: "warn",
        event: "hub.source-credential",
        fields: {
          source: "github",
          ownerId: OWNER,
          state: "refused",
          action: "replace-token",
          sinceMs: 1_000,
        },
      },
      droppedFields: 0,
    });
    expect(
      logged({
        source: "linear",
        ownerId: null,
        refused: false,
        sinceMs: 1_000,
      }),
    ).toMatchObject({
      entry: {
        level: "info",
        fields: { source: "linear", state: "answered", sinceMs: 1_000 },
      },
      droppedFields: 0,
    });
  });
});
