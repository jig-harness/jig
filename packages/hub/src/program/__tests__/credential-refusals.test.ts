// Scope: a source that refuses the Hub's credential (#4245). The refusal is
// kept per credential until the source answers again, and a refused GitHub
// owner raises the token alarm on Health and through Web Push, which needs
// nothing from GitHub, also when that owner's repository is the only one.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LiveViewerGrant } from "../../core/viewer/ports.ts";
import { PushStore, type StoredPushSubscription } from "../../push/store.ts";
import { ingestTokenAlarms, ownerReposMap } from "../../push/token-alarms.ts";
import {
  type CredentialChange,
  createCredentialRefusals,
  type SourceRefusals,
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

const viewer = {
  principalId: "front:alice@example.com",
  repositories: ["sample/widgets"],
  capabilities: ["health.read"],
} as unknown as LiveViewerGrant;
const subscription = {
  subscriptionId: "device-1",
  eventKinds: ["token-renewal"],
} as unknown as StoredPushSubscription;

/** The Hub's own incident table, and the notices each pass builds for the device. */
function alarms(config: SourcesConfig, reader = viewer) {
  const directory = mkdtempSync(join(tmpdir(), "jig-refused-push-"));
  const store = new PushStore(join(directory, "push.sqlite"), "hub-1");
  return {
    /** One delivery pass: the alerts of the notices it builds for the device. */
    pass(refusals: SourceRefusals | undefined) {
      const alerts: unknown[] = [];
      ingestTokenAlarms({
        sources: config,
        subs: [subscription],
        viewerOf: () => reader,
        ownerRepos: ownerReposMap(config),
        nowMs: 5_000,
        refusals,
        commit: (states, buildRows, nowMs) =>
          store.commitTokenAlarms(
            states,
            (transitions) => {
              const rows = buildRows(transitions);
              alerts.push(...rows.map(({ alert, path }) => ({ alert, path })));
              return rows;
            },
            nowMs,
          ),
      });
      return alerts;
    },
    [Symbol.dispose]() {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

describe("a refused GitHub owner through Web Push", () => {
  test("alarms the owner of the only repository once, and clears once GitHub answers", () => {
    using token = staticToken();
    using push = alarms(oneRepository(token.file));
    const refusals = createCredentialRefusals({ nowMs: () => 4_000 });
    const github = refusals.of("github", OWNER);
    // The scope check reads the registry before any read of the repository.
    refusals.of("registry", OWNER)("accepted");
    github("accepted");
    expect(push.pass(refusals)).toEqual([]);
    github("refused");
    expect(push.pass(refusals)).toEqual([{ alert: "alarm", path: "/#health" }]);
    expect(push.pass(refusals)).toEqual([]);
    github("accepted");
    expect(push.pass(refusals)).toEqual([{ alert: "clear", path: "/#health" }]);
    expect(push.pass(refusals)).toEqual([]);
  });

  test("a refused registry token alarms the owner it reads", () => {
    using token = staticToken();
    using push = alarms(oneRepository(token.file));
    const refusals = createCredentialRefusals({ nowMs: () => 4_000 });
    refusals.of("registry", OWNER)("refused");
    expect(push.pass(refusals)).toEqual([{ alert: "alarm", path: "/#health" }]);
  });

  test("after a restart the alarm neither clears nor repeats until GitHub answers", () => {
    using token = staticToken();
    using push = alarms(oneRepository(token.file));
    const before = createCredentialRefusals({ nowMs: () => 4_000 });
    before.of("github", OWNER)("refused");
    expect(push.pass(before)).toEqual([{ alert: "alarm", path: "/#health" }]);

    // The restarted Hub has heard nothing from GitHub yet.
    const after = createCredentialRefusals({ nowMs: () => 6_000 });
    expect(push.pass(after)).toEqual([]);
    after.of("github", OWNER)("refused");
    expect(push.pass(after)).toEqual([]);
    after.of("github", OWNER)("accepted");
    // The registry token may be the one refused: it has not answered yet.
    expect(push.pass(after)).toEqual([]);
    after.of("registry", OWNER)("accepted");
    expect(push.pass(after)).toEqual([{ alert: "clear", path: "/#health" }]);
  });
});

describe("a refused tracker key through Web Push", () => {
  const withLinear = (
    tokenFile: string,
    teamRepositories?: Record<string, string>,
  ): SourcesConfig => {
    const { github, ...rest } = oneRepository(tokenFile);
    if (!github) throw new Error("the fixture has a repository");
    const [widgets] = github.repositories;
    if (!widgets) throw new Error("the fixture has a repository");
    return {
      ...rest,
      github: {
        ...github,
        repositories: [
          widgets,
          { ...widgets, name: "gadgets", repositoryId: "102" },
        ],
      },
      linear: {
        webhookSecretFiles: [],
        callsPerHour: 500,
        tokenFile,
        organizationId: "workspace-1",
        teamIds: ["team-1"],
        ...(teamRepositories ? { teamRepositories } : {}),
      },
    };
  };

  test("alarms once, clears once Linear answers, and is silent after a restart until then", () => {
    using token = staticToken();
    using push = alarms(withLinear(token.file, { "team-1": "101" }));
    const refusals = createCredentialRefusals({ nowMs: () => 4_000 });
    refusals.of("linear")("refused");
    expect(push.pass(refusals)).toEqual([{ alert: "alarm", path: "/#health" }]);
    expect(push.pass(refusals)).toEqual([]);

    const restarted = createCredentialRefusals({ nowMs: () => 6_000 });
    expect(push.pass(restarted)).toEqual([]);
    restarted.of("linear")("refused");
    expect(push.pass(restarted)).toEqual([]);
    restarted.of("linear")("accepted");
    expect(push.pass(restarted)).toEqual([
      { alert: "clear", path: "/#health" },
    ]);
  });

  test("reaches the viewers of the team's repository, or of any when the team goes to none", () => {
    using token = staticToken();
    const refusals = createCredentialRefusals({ nowMs: () => 4_000 });
    refusals.of("linear")("refused");
    const other = {
      ...viewer,
      repositories: ["sample/gadgets"],
    } as LiveViewerGrant;
    using mapped = alarms(withLinear(token.file, { "team-1": "101" }), other);
    expect(mapped.pass(refusals)).toEqual([]);
    using unmapped = alarms(withLinear(token.file), other);
    expect(unmapped.pass(refusals)).toEqual([
      { alert: "alarm", path: "/#health" },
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
    // A sign-in's token file is not for a person to replace.
    expect(
      logged({
        source: "jira-sign-in",
        ownerId: null,
        refused: true,
        sinceMs: 1_000,
      }),
    ).toMatchObject({ entry: { fields: { action: "read-sign-in-status" } } });
  });
});
