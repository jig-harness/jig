// The dispatcher's admission and the harness that starts the agent agree on
// one record: what `admitAntigravityWorkload` hands over for an attempt is
// what the harness accepts for that attempt's order, and for no other. The
// two packages cannot import each other, so this is where they meet.
import { describe, expect, test } from "bun:test";
import type {
  AntigravityRoutePolicy,
  HostContext,
  WorkloadAdmissionRequest,
} from "../../../packages/dispatcher/src/antigravity-adapter.ts";
import { admitAntigravityWorkload } from "../../../packages/dispatcher/src/handlers/admit-antigravity-workload.ts";
import { ANTIGRAVITY_PROFILE_ENV } from "../../../packages/harness/src/antigravity.ts";
import {
  admissionProblem,
  ANTIGRAVITY_ADMISSION_ENV,
} from "../../../packages/harness/src/antigravity-admission.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";
import { hostAdmission } from "./antigravity-fixture.ts";

const NOW = 1_797_700_000_000;
const PROFILE = "/var/lib/jig/profiles/alice";
const MODEL = "gemini-4-neon-high";

const REQUEST: WorkloadAdmissionRequest = {
  workId: "w7",
  attempt: 3,
  idempotencyKey: "idem-w7-3",
  repo: "acme/app",
  stage: "review.respond",
  model: MODEL,
  requestedBillingRoute: "personal-seat",
  namedUser: "alice",
  expectedGrantRevision: 4,
  workspaceDir: "/srv/jig/work/w7/repo",
  outputDir: "/srv/jig/work/w7/out",
  snapshotPath: "/srv/jig/work/w7/snapshot.json",
  pluginRoot: "/opt/jig/plugin",
  deadlineAtMs: NOW + 60_000,
  nowMs: NOW,
  requireSelectedRoute: true,
};

const POLICY: AntigravityRoutePolicy = {
  enabled: true,
  previousPolicyName: "default-codex-review",
  approvedScopes: [
    { repo: "acme/app", stage: "review.respond", allowedModels: [MODEL] },
  ],
  eligibleHosts: ["host-linux-1"],
  seats: [
    {
      namedUser: "alice",
      opaqueSeatHandle: "seat-sha256:aaaaaaaaaaaaaaaa",
      profileDir: PROFILE,
      billingRoute: "personal-seat",
      consentRecordedAtMs: NOW - 1_000,
      grantRevision: 4,
      grantExpiresAtMs: REQUEST.deadlineAtMs,
    },
  ],
};

const HOST: HostContext = {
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
};

/** The fields of an order that the admission is bound to. */
function orderOf(
  edit: Record<string, unknown> = {},
  model = MODEL,
  deadlineAtMs = REQUEST.deadlineAtMs,
): Order {
  return {
    kind: "review.respond",
    payload: {
      workId: "w7",
      attempt: 3,
      repo: "acme/app",
      execution: { model, deadlineAtMs },
      ...edit,
    },
  } as unknown as Order;
}

function admitted(): string {
  const decision = admitAntigravityWorkload(REQUEST, POLICY, HOST);
  if (decision.decision !== "admit") throw new TypeError(decision.decision);
  return JSON.stringify(decision.launchSpec.admission);
}

const envOf = (admission: string, profile = PROFILE) => ({
  [ANTIGRAVITY_ADMISSION_ENV]: admission,
  [ANTIGRAVITY_PROFILE_ENV]: profile,
});

describe("the host admission a named-seat launch is bound to", () => {
  test("the dispatcher's admission is accepted for its own order while the grant runs", () => {
    const env = envOf(admitted());
    expect(admissionProblem(orderOf(), env, NOW)).toBeUndefined();
    const { deadlineAtMs } = REQUEST;
    expect(admissionProblem(orderOf(), env, deadlineAtMs - 1)).toBeUndefined();
    expect(admissionProblem(orderOf(), env, deadlineAtMs)).toMatchObject({
      code: "authority-unverified",
      reason: expect.stringContaining("expired"),
    });
  });

  test("neither side admits a run that could outlast the grant", () => {
    const late = REQUEST.deadlineAtMs + 1;
    expect(
      admissionProblem(orderOf({}, MODEL, late), envOf(admitted()), NOW),
    ).toMatchObject({
      code: "authority-unverified",
      reason: expect.stringContaining("before the order's deadline"),
    });
    expect(
      admitAntigravityWorkload(
        { ...REQUEST, deadlineAtMs: late },
        POLICY,
        HOST,
      ),
    ).toMatchObject({ decision: "hold", code: "expired-grant" });
  });

  test("it is refused for another work item, attempt, repository, stage, model or profile", () => {
    const env = envOf(admitted());
    const others: readonly (readonly [string, Order, typeof env])[] = [
      ["workId", orderOf({ workId: "w8" }), env],
      ["attempt", orderOf({ attempt: 4 }), env],
      ["repo", orderOf({ repo: "acme/other" }), env],
      [
        "stage",
        { ...orderOf(), kind: "conflict.resolve" } as unknown as Order,
        env,
      ],
      ["model", orderOf({}, "gemini-4-carbon-high"), env],
      ["profileDir", orderOf(), envOf(admitted(), `${PROFILE}-b`)],
    ];
    for (const [field, order, given] of others)
      expect(admissionProblem(order, given, NOW), field).toMatchObject({
        code: "authority-unverified",
        reason: expect.stringContaining(`another ${field} `),
      });
  });

  test("a record that is missing, unreadable, incomplete or of another billing route admits nothing", () => {
    const edits = [
      { billingRoute: "api-key" },
      { seatGrantRevision: 0 },
      { grantExpiresAtMs: null },
      { schema: "jig-antigravity-admission/v2" },
      { extra: true },
    ];
    for (const given of [
      "",
      "{",
      "[]",
      ...edits.map((edit) => hostAdmission(PROFILE, edit)),
    ])
      expect(admissionProblem(orderOf(), envOf(given), NOW)?.code, given).toBe(
        "authority-unverified",
      );
    expect(admissionProblem(orderOf(), {}, NOW)?.code).toBe(
      "authority-unverified",
    );
  });
});
