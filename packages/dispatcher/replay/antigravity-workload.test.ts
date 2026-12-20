// Scope: the replay for the obligation `dispatcher.admit-antigravity-workload`:
// proves the host harness registry, explicit repo/stage/version/host/seat
// admission, distinct billing routes with no implicit fallback, grant recheck,
// all 7 execution outcomes, known-with-source usage/reset recording, retry and
// interrupted-launch deduplication without double-charging, policy disablement
// restoring the previous route without switching payer on an in-flight attempt,
// operator diagnostics, and redacted versioned canary receipts.
import { describe, expect, test } from "bun:test";
import {
  admitAntigravityWorkload,
  type AntigravityFixtureScenario,
  parseAntigravityFixtureScenario,
  runAntigravityFixtureScenario,
} from "../src/handlers/admit-antigravity-workload.ts";
import type {
  AntigravityRoutePolicy,
  ExecutionOutcomeClass,
  HoldCode,
  HostContext,
  SeatGrant,
  WorkloadAdmissionRequest,
} from "../src/antigravity-adapter.ts";
import {
  createAttemptLedger,
  formatCanaryEvidence,
} from "../src/attempt-ledger.ts";
import { createDefaultHostHarnessRegistry } from "../src/harness-registry.ts";

const NOW = 1_797_700_000_000;

function aliceSeat(overrides: Partial<SeatGrant> = {}): SeatGrant {
  return {
    namedUser: "alice",
    opaqueSeatHandle: "seat-sha256:aaaaaaaaaaaaaaaa",
    profileDir: "/var/lib/jig/profiles/alice",
    billingRoute: "personal-seat",
    consentRecordedAtMs: NOW - 86_400_000,
    grantRevision: 4,
    grantExpiresAtMs: NOW + 3_600_000,
    ...overrides,
  };
}

function basePolicy(
  overrides: Partial<AntigravityRoutePolicy> = {},
): AntigravityRoutePolicy {
  return {
    enabled: true,
    previousPolicyName: "default-codex-review",
    approvedScopes: [
      {
        repo: "acme/app",
        stage: "review.respond",
        allowedModels: ["gemini-4-neon-high", "gemini-4-carbon-high"],
      },
    ],
    eligibleHosts: ["host-linux-1"],
    seats: [
      aliceSeat(),
      {
        namedUser: "bob",
        opaqueSeatHandle: "seat-sha256:bbbbbbbbbbbbbbbb",
        profileDir: "/var/lib/jig/profiles/bob",
        billingRoute: "personal-seat",
        consentRecordedAtMs: NOW - 86_400_000,
        grantRevision: 2,
        grantExpiresAtMs: NOW + 3_600_000,
      },
    ],
    ...overrides,
  };
}

function baseHost(overrides: Partial<HostContext> = {}): HostContext {
  return {
    hostId: "host-linux-1",
    platform: "linux",
    isolated: true,
    cliVersion: "1.6.0",
    nativeSignInActive: true,
    executionUid: 1000,
    profileOwnerUid: 1000,
    profileMode: 0o700,
    quotaWallState: "ok",
    quotaResetsAtMs: null,
    quotaResetSource: null,
    ...overrides,
  };
}

function baseRequest(
  overrides: Partial<WorkloadAdmissionRequest> = {},
): WorkloadAdmissionRequest {
  return {
    workId: "w-3811",
    attempt: 1,
    idempotencyKey: "idem-w3811-1",
    repo: "acme/app",
    stage: "review.respond",
    model: "gemini-4-neon-high",
    effort: "high",
    requestedBillingRoute: "personal-seat",
    namedUser: "alice",
    expectedGrantRevision: 4,
    workspaceDir: "/srv/jig/work/w-3811/repo",
    outputDir: "/srv/jig/work/w-3811/out",
    snapshotPath: "/srv/jig/work/w-3811/snapshot.json",
    pluginRoot: "/opt/jig/plugin",
    deadlineAtMs: NOW + 120_000,
    nowMs: NOW,
    requireSelectedRoute: false,
    ...overrides,
  };
}

describe("dispatcher.admit-antigravity-workload", () => {
  test("registers Antigravity behind the host harness interface and admits a fully authorized personal-seat request", () => {
    const registry = createDefaultHostHarnessRegistry();
    expect(registry.get("antigravity")?.program).toBe("agy");
    expect(registry.get("antigravity")?.supportedBillingRoutes).toEqual([
      "personal-seat",
    ]);

    const decision = admitAntigravityWorkload(
      baseRequest(),
      basePolicy(),
      baseHost(),
    );
    expect(decision.decision).toBe("admit");
    if (decision.decision === "admit") {
      expect(decision.billingRoute).toBe("personal-seat");
      expect(decision.opaqueSeatHandle).toBe("seat-sha256:aaaaaaaaaaaaaaaa");
      expect(decision.launchSpec.program).toBe("agy");
      expect(decision.launchSpec.args).toContain("-p");
      expect(decision.launchSpec.args).toContain("--no-server");
      expect(decision.launchSpec.args).toContain("--sandbox");
      expect(decision.launchSpec.args).toContain("--output-format");
      expect(decision.launchSpec.args).toContain("--print-timeout");
      expect(decision.launchSpec.args).not.toContain(
        "--dangerously-skip-permissions",
      );
      expect(decision.launchSpec.strippedEnvVars).toContain("GEMINI_API_KEY");
      expect(decision.launchSpec.strippedEnvVars).toContain("AGY_ADC_AUTH");
      expect(decision.launchSpec.settings.permissions.deny).toContain(
        "command(*)",
      );
      expect(decision.launchSpec.settings.permissions.deny).toContain(
        "write_file(/srv/jig/work/w-3811/repo)",
      );
      expect(decision.launchSpec.settings.permissions.deny).toContain(
        "read_file(/var/lib/jig/profiles/alice)",
      );
      expect(decision.launchSpec.settings.permissions.deny).toContain(
        "write_file(/var/lib/jig/profiles/alice)",
      );
      expect(decision.launchSpec.settings.permissions.deny).toContain(
        "write_file(/opt/jig/plugin)",
      );
      expect(decision.launchSpec.settings.permissions.deny).toContain(
        "write_file(/srv/jig/work/w-3811/snapshot.json)",
      );
    }
  });

  test("holds on unapproved scope, unsupported CLI version, ineligible host, missing/expired grant, isolation failure, or non-personal billing route with no implicit fallback", () => {
    const cases: Array<
      [
        string,
        Partial<WorkloadAdmissionRequest>,
        Partial<AntigravityRoutePolicy>,
        Partial<HostContext>,
        HoldCode,
      ]
    > = [
      [
        "unapproved repository",
        { repo: "other/repo" },
        {},
        {},
        "scope-not-approved",
      ],
      [
        "write stage outside bounded read-only policy",
        { stage: "pickup.execute" },
        {},
        {},
        "stage-not-permitted",
      ],
      [
        "analysis, which no order kind carries to the harness yet",
        { stage: "analysis.readonly" },
        {},
        {},
        "stage-not-permitted",
      ],
      [
        "unsupported CLI version explains wait",
        {},
        {},
        { cliVersion: "1.5.19" },
        "unsupported-cli-version",
      ],
      ["non-Linux host", {}, {}, { platform: "darwin" }, "host-ineligible"],
      ["non-isolated host", {}, {}, { isolated: false }, "host-ineligible"],
      [
        "missing user seat grant",
        { namedUser: "charlie" },
        {},
        {},
        "missing-grant",
      ],
      [
        "expired grant",
        {},
        {
          seats: [aliceSeat({ grantExpiresAtMs: NOW - 1 })],
        },
        {},
        "expired-grant",
      ],
      [
        "stale grant revision",
        { expectedGrantRevision: 99 },
        {},
        {},
        "grant-revision-mismatch",
      ],
      [
        "distinct api-key billing route does not fall back",
        { requestedBillingRoute: "api-key" },
        {},
        {},
        "billing-route-mismatch",
      ],
      [
        "distinct gateway billing route does not fall back",
        { requestedBillingRoute: "gateway" },
        {},
        {},
        "billing-route-mismatch",
      ],
      [
        "distinct shared-account billing route does not fall back",
        { requestedBillingRoute: "shared-account" },
        {},
        {},
        "billing-route-mismatch",
      ],
      [
        "shared profile permissions rejected",
        {},
        {},
        { profileMode: 0o755 },
        "isolation-violation",
      ],
      [
        "profile overlapping workspace rejected",
        { workspaceDir: "/var/lib/jig/profiles/alice/repo" },
        {},
        {},
        "isolation-violation",
      ],
      [
        "native sign-in missing",
        {},
        {},
        { nativeSignInActive: false },
        "sign-in-missing",
      ],
      [
        "quota wall exhausted",
        {},
        {},
        {
          quotaWallState: "exhausted",
          quotaResetsAtMs: NOW + 600_000,
          quotaResetSource: "agy-usage-json",
        },
        "quota-exhausted",
      ],
      [
        "NaN consent fails closed",
        {},
        { seats: [aliceSeat({ consentRecordedAtMs: Number.NaN })] },
        {},
        "missing-grant",
      ],
      [
        "NaN deadline fails closed",
        { deadlineAtMs: Number.NaN },
        {},
        {},
        "deadline-passed",
      ],
      [
        "zero profileMode fails closed",
        {},
        {},
        { profileMode: 0 },
        "isolation-violation",
      ],
      [
        "NaN quota reset stays exhausted",
        {},
        {},
        {
          quotaWallState: "exhausted",
          quotaResetsAtMs: Number.NaN,
          quotaResetSource: "agy-usage-json",
        },
        "quota-exhausted",
      ],
      [
        "non-absolute pluginRoot fails closed",
        { pluginRoot: "relative/plugin" },
        {},
        {},
        "isolation-violation",
      ],
    ];

    for (const [label, req, pol, host, expectedCode] of cases) {
      const result = admitAntigravityWorkload(
        baseRequest(req),
        basePolicy(pol),
        baseHost(host),
      );
      expect(result.decision, label).toBe("hold");
      if (result.decision === "hold") {
        expect(result.code, label).toBe(expectedCode);
        expect(result.explanation.length, label).toBeGreaterThan(10);
      }
    }
  });

  test("explains wait when disabled for explicit route and restores previous policy for general routing without switching payer on an in-flight attempt", () => {
    const disabledPolicy = basePolicy({ enabled: false });

    const explicitWait = admitAntigravityWorkload(
      baseRequest({ requireSelectedRoute: true }),
      disabledPolicy,
      baseHost(),
    );
    expect(explicitWait.decision).toBe("hold");
    if (explicitWait.decision === "hold") {
      expect(explicitWait.code).toBe("route-disabled");
      expect(explicitWait.explanation).toContain("disabled");
    }

    const restored = admitAntigravityWorkload(
      baseRequest({ requireSelectedRoute: false }),
      disabledPolicy,
      baseHost(),
    );
    expect(restored).toMatchObject({
      decision: "restore-previous-policy",
      restoredPolicy: "default-codex-review",
    });

    // Pin an in-flight attempt while enabled, then disable the route:
    // the in-flight attempt retains its original payer and rejects payer switching.
    const ledger = createAttemptLedger();
    const admitted = ledger.reserve(baseRequest(), basePolicy(), baseHost());
    expect(admitted.ok).toBe(true);
    const inFlightCheck = ledger.verifyInFlightPayer(
      "w-3811",
      1,
      "idem-w3811-1",
      "default-codex-review",
      "seat-sha256:bbbbbbbbbbbbbbbb",
    );
    expect(inFlightCheck.ok).toBe(false);
    if (!inFlightCheck.ok) {
      expect(inFlightCheck.code).toBe("payer-switch-forbidden");
    }
    const unchanged = ledger.get("w-3811", 1, "idem-w3811-1");
    expect(unchanged?.pinnedPayer.billingRoute).toBe("personal-seat");
    expect(unchanged?.pinnedPayer.opaqueSeatHandle).toBe(
      "seat-sha256:aaaaaaaaaaaaaaaa",
    );
  });

  test("prevents duplicate launches and second-account charges on retries and interrupted launches", () => {
    const ledger = createAttemptLedger();
    const first = ledger.reserve(baseRequest(), basePolicy(), baseHost());
    expect(first.ok).toBe(true);

    // Retry of the same in-flight key deduplicates without starting second work.
    const retry = ledger.reserve(
      baseRequest({ namedUser: "bob", expectedGrantRevision: 2 }),
      basePolicy(),
      baseHost(),
    );
    expect(retry.ok).toBe(false);
    if (!retry.ok) {
      expect(retry.code).toBe("duplicate-in-flight");
      expect(retry.existingPayer?.opaqueSeatHandle).toBe(
        "seat-sha256:aaaaaaaaaaaaaaaa",
      );
    }

    // Interrupted launch becomes uncertain and blocks a new attempt on a second seat until reconciled.
    ledger.markInterrupted(
      "w-3811",
      1,
      "idem-w3811-1",
      "process crashed after launch",
    );
    const secondAccountAttempt = ledger.reserve(
      baseRequest({
        attempt: 2,
        idempotencyKey: "idem-w3811-2",
        namedUser: "bob",
        expectedGrantRevision: 2,
      }),
      basePolicy(),
      baseHost(),
    );
    expect(secondAccountAttempt.ok).toBe(false);
    if (!secondAccountAttempt.ok) {
      expect(secondAccountAttempt.code).toBe("uncertain-attempt-must-drain");
    }

    // After settling with success, retries reusing idempotencyKey, (workId, attempt), or workId on bob are blocked.
    const settled = ledger.settle(
      "w-3811",
      1,
      "idem-w3811-1",
      {
        outcome: "success",
        summary: "ok",
        structuredResultDigest: "sha256:abc",
        usage: null,
        quotaReset: null,
      },
      NOW + 100,
    );
    expect(settled).not.toBeNull();
    expect(
      ledger.reserve(
        baseRequest({
          attempt: 2,
          idempotencyKey: "idem-w3811-1",
          namedUser: "bob",
          expectedGrantRevision: 2,
        }),
        basePolicy(),
        baseHost(),
      ),
    ).toMatchObject({ ok: false, code: "duplicate-completed" });
    expect(
      ledger.reserve(
        baseRequest({
          attempt: 1,
          idempotencyKey: "idem-different",
          namedUser: "bob",
          expectedGrantRevision: 2,
        }),
        basePolicy(),
        baseHost(),
      ),
    ).toMatchObject({ ok: false, code: "duplicate-completed" });
    expect(
      ledger.reserve(
        baseRequest({
          attempt: 2,
          idempotencyKey: "idem-w3811-2",
          namedUser: "bob",
          expectedGrantRevision: 2,
        }),
        basePolicy(),
        baseHost(),
      ),
    ).toMatchObject({ ok: false, code: "duplicate-completed" });
  });

  test("demonstrates normal host entry point, grant recheck, all 7 execution outcomes, diagnostics, and redacted canary evidence", () => {
    const outcomes: Array<
      [
        string,
        AntigravityFixtureScenario["execution"],
        ExecutionOutcomeClass,
        boolean,
      ]
    > = [
      [
        "success",
        {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            conversation_id: "conv-1",
            status: "SUCCESS",
            response: '{"verdict":"approve","findings":[]}',
            structured_output: { verdict: "approve", findings: [] },
            usage: {
              input_tokens: 900,
              output_tokens: 120,
              cache_read_tokens: 300,
            },
          }),
          stderr: "",
        },
        "success",
        true,
      ],
      [
        "missing or expired sign-in",
        {
          exitCode: 1,
          signal: null,
          stdout: JSON.stringify({
            conversation_id: "",
            status: "ERROR",
            response: "",
            error: "authentication required Bearer ya29.a0SECRET12345678",
          }),
          stderr: "",
        },
        "missing-or-expired-sign-in",
        false,
      ],
      [
        "permission refusal",
        {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify({
            conversation_id: "conv-p",
            status: "SUCCESS",
            response: "denied",
            usage: { input_tokens: 100, output_tokens: 10 },
          }),
          stderr:
            "tool action command(rm) requires approval and was soft-denied",
        },
        "permission-refusal",
        false,
      ],
      [
        "quota exhaustion with reset source",
        {
          exitCode: 1,
          signal: null,
          stdout: JSON.stringify({
            conversation_id: "conv-q",
            status: "ERROR",
            response: "",
            error: "429 RESOURCE_EXHAUSTED resets at 2026-12-20T04:00:00Z",
          }),
          stderr: "",
        },
        "quota-exhausted",
        false,
      ],
      [
        "timeout / cancellation",
        {
          exitCode: null,
          signal: "SIGTERM",
          stdout: "",
          stderr: "context deadline exceeded",
        },
        "timeout-or-cancelled",
        false,
      ],
      [
        "failure after launch",
        {
          exitCode: 1,
          signal: null,
          stdout: JSON.stringify({
            conversation_id: "conv-f",
            status: "ERROR",
            response: "",
            error: "internal backend crash",
          }),
          stderr: "",
        },
        "failure-after-launch",
        false,
      ],
      [
        "malformed or incomplete output",
        {
          exitCode: 0,
          signal: null,
          stdout: '{"status":"SUCCESS","usage":',
          stderr: "",
        },
        "malformed-or-incomplete-output",
        false,
      ],
    ];

    for (const [label, execution, expectedOutcome, expectUsage] of outcomes) {
      const result = runAntigravityFixtureScenario({
        request: baseRequest(),
        policy: basePolicy(),
        host: baseHost(),
        recheckHost: baseHost(),
        execution,
      });
      expect(result.grantRecheck.ok, label).toBe(true);
      expect(result.receipt?.outcome, label).toBe(expectedOutcome);
      expect(JSON.stringify(result.receipt), label).not.toContain("ya29.");
      expect(result.diagnostics.routeStatus, label).toBe("admitted");
      if (expectUsage) {
        expect(result.receipt?.usage).toEqual({
          source: "agy-json-envelope",
          inputTokens: 900,
          outputTokens: 120,
          cacheReadTokens: 300,
          cacheWriteTokens: null,
          costUsd: null,
        });
      }
      if (expectedOutcome === "quota-exhausted") {
        expect(result.receipt?.quotaReset).toEqual({
          resetsAt: "2026-12-20T04:00:00Z",
          source: "cli-error-output",
        });
      }
    }

    // Grant revoked between admission and launch stops execution before launch!
    const successExecution = outcomes[0]?.[1];
    expect(successExecution).toBeDefined();
    if (successExecution === undefined) return;
    const revokedRecheck = runAntigravityFixtureScenario({
      request: baseRequest(),
      policy: basePolicy(),
      host: baseHost(),
      recheckPolicy: basePolicy({
        seats: [aliceSeat({ revoked: true })],
      }),
      recheckHost: baseHost(),
      execution: successExecution,
    });
    expect(revokedRecheck.grantRecheck.ok).toBe(false);
    expect(revokedRecheck.receipt).toBeNull();

    // Seat swap between admission and launch is refused by in-flight payer pinning!
    const swappedSeatRecheck = runAntigravityFixtureScenario({
      request: baseRequest(),
      policy: basePolicy(),
      host: baseHost(),
      recheckPolicy: basePolicy({
        seats: [
          aliceSeat({ opaqueSeatHandle: "seat-sha256:cccccccccccccccc" }),
        ],
      }),
      recheckHost: baseHost(),
      execution: successExecution,
    });
    expect(swappedSeatRecheck.grantRecheck.ok).toBe(false);
    expect(swappedSeatRecheck.receipt).toBeNull();
    expect(swappedSeatRecheck.diagnostics.code).toBe("payer-switch-forbidden");

    // Shallow malformed, invalid effort, and enum-aligned scenarios.
    expect(
      parseAntigravityFixtureScenario({
        request: {},
        policy: {},
        host: {},
        execution: {},
      }),
    ).toBeNull();
    expect(
      parseAntigravityFixtureScenario({
        request: baseRequest({ effort: "--no-sandbox" as "high" }),
        policy: basePolicy(),
        host: baseHost(),
        execution: successExecution,
      }),
    ).toBeNull();
    expect(
      parseAntigravityFixtureScenario({
        request: baseRequest({ stage: "pickup.execute" }),
        policy: basePolicy(),
        host: baseHost({ quotaWallState: "approaching" }),
        execution: successExecution,
      }),
    ).not.toBeNull();

    // >320-char stderr permission refusal is NOT truncated away before classification,
    // and malformed JSON parse errors echoing raw API keys are scrubbed in summary.
    const longPermRun = runAntigravityFixtureScenario({
      request: baseRequest(),
      policy: basePolicy(),
      host: baseHost(),
      recheckHost: baseHost(),
      execution: {
        exitCode: 0,
        signal: null,
        stdout: successExecution.stdout,
        stderr: `${"x".repeat(420)} tool action command(rm) requires approval and was soft-denied`,
      },
    });
    expect(longPermRun.receipt?.outcome).toBe("permission-refusal");
    const badJsonSecret = runAntigravityFixtureScenario({
      request: baseRequest(),
      policy: basePolicy(),
      host: baseHost(),
      recheckHost: baseHost(),
      execution: {
        exitCode: 0,
        signal: null,
        stdout: '{"k": AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz12345}',
        stderr: "",
      },
    });
    expect(badJsonSecret.receipt?.outcome).toBe(
      "malformed-or-incomplete-output",
    );
    expect(badJsonSecret.receipt?.summary).not.toContain("AIzaSy");

    // Stream-json NDJSON output parses cleanly and incidental timestamps on non-quota crashes do not fabricate quotaReset.
    const streamRun = runAntigravityFixtureScenario({
      request: baseRequest(),
      policy: basePolicy(),
      host: baseHost(),
      recheckHost: baseHost(),
      execution: {
        exitCode: 0,
        signal: null,
        stdout: [
          JSON.stringify({
            event: "init",
            init: { model: "gemini-4-neon-high" },
          }),
          JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-s",
              status: "SUCCESS",
              response: "ok",
              structured_output: { verdict: "approve" },
              usage: { input_tokens: 100, output_tokens: 20 },
            },
          }),
        ].join("\n"),
        stderr: "",
      },
    });
    expect(streamRun.receipt?.outcome).toBe("success");
    expect(streamRun.receipt?.usage?.source).toBe("agy-stream-json-result");

    // A structured error event before a SUCCESS result is never a success.
    const streamDenied = runAntigravityFixtureScenario({
      request: baseRequest(),
      policy: basePolicy(),
      host: baseHost(),
      recheckHost: baseHost(),
      execution: {
        exitCode: 0,
        signal: null,
        stdout: [
          JSON.stringify({
            event: "error",
            error: {
              message:
                "tool action command(rm) requires approval and was soft-denied",
            },
          }),
          JSON.stringify({
            event: "result",
            result: {
              status: "SUCCESS",
              structured_output: { verdict: "approve" },
              usage: { input_tokens: 10, output_tokens: 5 },
            },
          }),
        ].join("\n"),
        stderr: "",
      },
    });
    expect(streamDenied.receipt?.outcome).toBe("permission-refusal");

    const crashWithTimestamp = runAntigravityFixtureScenario({
      request: baseRequest(),
      policy: basePolicy(),
      host: baseHost(),
      recheckHost: baseHost(),
      execution: {
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr:
          "2026-12-20T05:00:00Z crash for alice@example.com refresh_token=opaque_secret",
      },
    });
    expect(crashWithTimestamp.receipt?.outcome).toBe("failure-after-launch");
    expect(crashWithTimestamp.receipt?.quotaReset).toBeNull();
    expect(crashWithTimestamp.receipt?.summary).not.toContain(
      "alice@example.com",
    );
    expect(crashWithTimestamp.receipt?.summary).not.toContain("opaque_secret");

    // Versioned canary evidence preserves private account identity and customer content.
    const okRun = runAntigravityFixtureScenario({
      request: baseRequest(),
      policy: basePolicy(),
      host: baseHost(),
      recheckHost: baseHost(),
      execution: successExecution,
    });
    expect(okRun.receipt).not.toBeNull();
    if (okRun.receipt === null) return;
    const canary = formatCanaryEvidence({
      receipt: okRun.receipt,
      hubReleaseVersion: "hub-v1.0.0",
      harnessVersion: "harness-v1.0.0",
      cliVersion: "1.6.0",
      expectedResultSchema: "jig-worker-result/v1",
      remainingUncertainty: [
        "subscription quota reset window is not reported on successful runs",
      ],
    });
    expect(canary.ok).toBe(true);
    if (canary.ok) {
      expect(canary.value.schema).toBe("jig-antigravity-canary/v1");
      expect(canary.value.effectiveBillingRoute).toBe("personal-seat");
      expect(canary.value.opaqueSeatHandle).toBe(
        "seat-sha256:aaaaaaaaaaaaaaaa",
      );
      expect(JSON.stringify(canary.value)).not.toContain("@");
      expect(JSON.stringify(canary.value)).not.toContain("alice");
    }
    // Canary evidence refuses raw OAuth assignments and private emails in handles/fields.
    expect(
      formatCanaryEvidence({
        receipt: { ...okRun.receipt, opaqueSeatHandle: "alice@example.com" },
        hubReleaseVersion: "hub-v1.0.0",
        harnessVersion: "harness-v1.0.0",
        cliVersion: "1.6.0",
        expectedResultSchema: "jig-worker-result/v1",
        remainingUncertainty: [],
      }).ok,
    ).toBe(false);
    expect(
      formatCanaryEvidence({
        receipt: {
          ...okRun.receipt,
          opaqueSeatHandle: '{"access_token":"raw_json_secret_123"}',
        },
        hubReleaseVersion: "hub-v1.0.0",
        harnessVersion: "harness-v1.0.0",
        cliVersion: "1.6.0",
        expectedResultSchema: "jig-worker-result/v1",
        remainingUncertainty: [],
      }).ok,
    ).toBe(false);
    expect(
      formatCanaryEvidence({
        receipt: {
          ...okRun.receipt,
          opaqueSeatHandle: "refresh_token=raw_opaque_secret_val",
        },
        hubReleaseVersion: "hub-v1.0.0",
        harnessVersion: "harness-v1.0.0",
        cliVersion: "1.6.0",
        expectedResultSchema: "jig-worker-result/v1",
        remainingUncertainty: [],
      }).ok,
    ).toBe(false);
  });
});
