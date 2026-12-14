/** What an exported telemetry line may carry: codes, ids, counts, target names and versions, never text or a secret. */
import { expect, test } from "bun:test";
import {
  MAX_VALUE,
  safeFields,
  safeLabels,
  scrubText,
} from "../telemetry-safe.ts";

test("codes, ids, counts, target names and versions pass unchanged", () => {
  const fields = {
    source: "github",
    target: "pull:7",
    partition: "repo:acme/widgets",
    delivery: "6b1f8a3e-1c0d-4a2b-9f00-123456789abc",
    head: "a".repeat(40),
    count: 3,
    marked: true,
  };
  expect(safeFields(fields, "export")).toEqual(fields);
});

test("a field that holds text or a secret is dropped, and prose becomes [text]", () => {
  expect(
    safeFields(
      {
        body: "x",
        comment: "x",
        headers: "x",
        token: "x",
        cause: "x",
        stack: "x",
        note: "two words",
      },
      "export",
    ),
  ).toEqual({ note: "[text]" });
});

test("a reason stays in the local log only, scrubbed", () => {
  const fields = {
    job: "trim",
    reason: "the store answered with ghp_abcdefghijklmnopqrstuvwxyz0123",
  };
  expect(safeFields(fields, "export")).toEqual({ job: "trim" });
  expect(safeFields(fields, "local")).toEqual({
    job: "trim",
    reason: "the store answered with [redacted]",
  });
});

test("tokens, bearer credentials, JSON Web Tokens, URL credentials and random runs are redacted", () => {
  expect(
    scrubText(`github${"_pat_"}11ABCDEFG0123456789_abcdefghijklmnop`),
  ).toBe("[redacted]");
  expect(scrubText("lin_api_ABCDEFGHIJKLMNOPQRSTUVWX")).toBe("[redacted]");
  expect(scrubText("Bearer abc.def-ghi_jkl")).toBe("[redacted]");
  expect(
    scrubText(
      ["eyJhbGciOiJIUzI1", "eyJzdWIiOiIxMjM0", "SflKxwRJSMeKKF2QT4fw"].join(
        ".",
      ),
    ),
  ).toBe("[redacted]");
  expect(scrubText("https://user:pass@example.com/x")).toBe(
    "https://[redacted]@example.com/x",
  );
  expect(scrubText("Ab".repeat(22))).toBe("[redacted]");
  expect(scrubText("x".repeat(MAX_VALUE + 10))).toHaveLength(MAX_VALUE);
});

test("a label that names a secret is dropped", () => {
  expect(
    safeLabels({ source: "github", authorization: "Bearer x", text: "hello" }),
  ).toEqual({
    source: "github",
  });
});

test("the claim signals' fields and labels pass unchanged, and a claim's launch metadata or end under a text name is dropped", () => {
  const quarantine = { database: "restored", until: 1_800_000_360_000 };
  expect(safeFields(quarantine, "export")).toEqual(quarantine);
  const grant = { stage: "pickup", outcome: "slots-full" };
  expect(safeLabels(grant)).toEqual(grant);
  expect(
    safeLabels({
      stage: "drive",
      outcome: "restored",
      payload: '{"note":"a comment"}',
      body: "x",
    }),
  ).toEqual({ stage: "drive", outcome: "restored" });
});

test("owner telemetry keeps outcomes and drops the host claim and challenge payloads", () => {
  const fields = {
    outcome: "undo-requested",
    ownerChallenges: "4492f7d1-6f83-420d-89ec-ab4df5012d62",
    ownerClaims: "acme/widgets",
    token: "a-request-token",
  };
  expect(safeFields(fields, "export")).toEqual({ outcome: "undo-requested" });
  expect(safeFields(fields, "local")).toEqual({ outcome: "undo-requested" });
  expect(safeLabels(fields)).toEqual({ outcome: "undo-requested" });
  expect(safeLabels({ call: "renew", outcome: "renewed" })).toEqual({
    call: "renew",
    outcome: "renewed",
  });
});
