import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  integration,
  readRequest,
  type Wire,
  writeReply,
} from "@jig/protocol/bindings/integration";
import type {
  IntakeAcceptedReply,
  IntakeInventoryBoundaryReply,
  IntakeInventorySubmitRequest,
  TrackerObservedRequest,
} from "@jig/protocol/contract";
import {
  poll,
  pollFailureOf,
  type PollDiagnostic,
  type PollOptions,
} from "../main.ts";

const peer = { versions: [1] };
const target = {
  hubInstanceId: "local-hub",
  credentialId: "private-reader",
  sourceInstanceId: "tracker-1",
  factFamily: "tracker",
  scope: "scope-a",
} as const;

const tracker = (itemId: string) => ({
  sourceInstanceId: target.sourceInstanceId,
  namespace: target.scope,
  itemId,
  sourceRevision: 1,
  observedAtMs: Date.now(),
  state: "open",
});

function ack(replyTo: string, acceptedCount: number): IntakeAcceptedReply {
  return {
    kind: "intake.accepted",
    v: 1,
    id: "ack",
    replyTo,
    payload: {
      acceptedCount,
      ignoredStaleCount: 0,
      assignedEvidenceRevisions: Array.from(
        { length: acceptedCount },
        (_, index) => ({
          subjectId: `item-${index + 1}`,
          evidenceRevision: index + 1,
        }),
      ),
      recordedAtMs: Date.now(),
    },
  };
}

function body(name: string, reply: unknown): string {
  const result = writeReply(integration, name, reply);
  if (!result.ok) throw new Error(result.reason);
  return result.body;
}

function read(wire: Wire, name: string) {
  const result = readRequest(integration, wire, peer);
  if (!result.ok) throw new Error(result.reason);
  expect(result.name).toBe(name);
  return result.message;
}

async function fixture(use: (options: PollOptions) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "jig-integration-"));
  const checkpointPath = join(dir, "checkpoint.json");
  try {
    await use({
      target,
      checkpointPath,
      limits: {
        maxPages: 4,
        pageItems: 2,
        minReadIntervalMs: 1,
        timeoutMs: 1000,
        maxSpend: 10,
      },
      source: {
        kind: "observations",
        readCost: 2,
        async readPage({ cursor }) {
          return {
            kind: "tracker.observed",
            observations: [tracker(cursor === null ? "item-1" : "item-2")],
            nextCursor: cursor === null ? "page-2" : "high-water-mark",
            done: cursor !== null,
          };
        },
      },
      async send(wire) {
        const request = read(
          wire,
          "tracker.observed",
        ) as TrackerObservedRequest;
        return body(
          request.kind,
          ack(request.id, request.payload.observations.length),
        );
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("private reporting poller", () => {
  test("keeps both causes when the diagnostic callback throws", async () => {
    await fixture(async (options) => {
      const cause = new Error("private adapter detail");
      const callbackError = new Error("private callback detail");
      const outcome = await poll({
        ...options,
        source: {
          kind: "observations",
          readCost: 2,
          async readPage() {
            throw cause;
          },
        },
        onDiagnostic() {
          throw callbackError;
        },
      });
      expect(outcome).toMatchObject({
        status: "dependency-unavailable",
        pages: 0,
        reads: 1,
      });
      const failure = pollFailureOf(outcome);
      expect(failure).toMatchObject({
        code: "dependency-unavailable",
        operation: "source-read",
      });
      expect(failure?.cause).toBe(cause);
      expect(failure?.diagnosticErrors).toEqual([callbackError]);
      expect(JSON.stringify(outcome)).not.toContain(cause.message);
      expect(JSON.stringify(outcome)).not.toContain(callbackError.message);
    });
  });

  test("keeps a completed poll free of a private failure", async () => {
    await fixture(async (options) => {
      const outcome = await poll(options);
      expect(outcome.status).toBe("complete");
      expect(pollFailureOf(outcome)).toBeUndefined();
    });
  });

  test.each(["source-read", "hub-send"] as const)(
    "keeps the original %s failure in private diagnostics",
    async (operation) => {
      await fixture(async (options) => {
        const cause = new Error("private adapter detail");
        const fail = async () => {
          throw cause;
        };
        const diagnostics: PollDiagnostic[] = [];
        const outcome = await poll({
          ...options,
          ...(operation === "source-read"
            ? {
                source: {
                  kind: "observations",
                  readCost: 2,
                  readPage: fail,
                } as const,
              }
            : { send: fail }),
          onDiagnostic(diagnostic) {
            diagnostics.push(diagnostic);
          },
        });
        expect(outcome).toMatchObject({
          status: "dependency-unavailable",
          pages: 0,
          reads: 1,
        });
        expect(JSON.stringify(outcome)).not.toContain(cause.message);
        expect(diagnostics).toEqual([
          { code: "dependency-unavailable", operation, cause },
        ]);
        expect(diagnostics[0]?.cause).toBe(cause);
      });
    },
  );

  test("distinguishes malformed checkpoint JSON from filesystem errors", async () => {
    await fixture(async (options) => {
      const diagnostics: unknown[] = [];
      const scoped: PollOptions = {
        ...options,
        onDiagnostic(diagnostic) {
          diagnostics.push(diagnostic);
        },
      };
      await writeFile(options.checkpointPath, "{broken");
      expect(await poll(scoped)).toMatchObject({
        status: "invalid-checkpoint",
        reads: 0,
      });
      expect(diagnostics).toEqual([
        {
          code: "invalid-checkpoint",
          operation: "checkpoint-parse",
          cause: expect.any(SyntaxError),
        },
      ]);
      diagnostics.length = 0;
      await writeFile(options.checkpointPath, "{}");
      expect(await poll(scoped)).toMatchObject({
        status: "invalid-checkpoint",
        reads: 0,
      });
      expect(diagnostics).toEqual([
        {
          code: "invalid-checkpoint",
          operation: "checkpoint-validate",
          cause: expect.any(String),
        },
      ]);
      diagnostics.length = 0;
      expect(
        await poll({
          ...scoped,
          checkpointPath: join(
            options.checkpointPath,
            "missing-directory",
            "checkpoint",
          ),
        }),
      ).toMatchObject({ status: "checkpoint-unavailable", reads: 0 });
      expect(diagnostics).toEqual([
        {
          code: "checkpoint-unavailable",
          operation: "checkpoint-open",
          cause: expect.any(Error),
        },
      ]);
    });
  });

  test("retains the generated binding reason when a hub reply is malformed", async () => {
    await fixture(async (options) => {
      const diagnostics: unknown[] = [];
      const outcome = await poll({
        ...options,
        async send() {
          return "{}";
        },
        onDiagnostic(diagnostic) {
          diagnostics.push(diagnostic);
        },
      });
      expect(outcome).toMatchObject({ status: "invalid-reply", pages: 0 });
      expect(diagnostics).toEqual([
        {
          code: "invalid-reply",
          operation: "reply-validation",
          cause: expect.stringContaining("none of its replies"),
        },
      ]);
      expect(JSON.stringify(outcome)).not.toContain("none of its replies");
    });
  });

  test("keeps a generated outbound request refusal private", async () => {
    await fixture(async (options) => {
      const diagnostics: PollDiagnostic[] = [];
      let sends = 0;
      const outcome = await poll({
        ...options,
        source: {
          kind: "observations",
          readCost: 2,
          async readPage() {
            return {
              kind: "tracker.observed",
              observations: [{ ...tracker("item-1"), state: "" }],
              nextCursor: "page-2",
              done: false,
            };
          },
        },
        async send() {
          sends += 1;
          return "{}";
        },
        onDiagnostic(diagnostic) {
          diagnostics.push(diagnostic);
        },
      });
      expect(outcome).toMatchObject({ status: "invalid-request", pages: 0 });
      expect(diagnostics).toEqual([
        {
          code: "invalid-request",
          operation: "request-validation",
          cause: expect.stringContaining("fails its schema"),
        },
      ]);
      expect(JSON.stringify(outcome)).not.toContain("fails its schema");
      expect(sends).toBe(0);
    });
  });

  test("stops at the page cap and resumes at the acknowledged cursor", async () => {
    await fixture(async (options) => {
      const first = await poll({
        ...options,
        limits: { ...options.limits, maxPages: 1 },
      });
      expect(first).toMatchObject({
        status: "page-limit",
        pages: 1,
        reads: 1,
        spend: 2,
      });
      expect(first.lastAcknowledgedAtMs).toBeNumber();
      const checkpoint = JSON.parse(
        await readFile(options.checkpointPath, "utf8"),
      );
      expect(checkpoint.cursor).toBe("page-2");

      const second = await poll(options);
      expect(second).toMatchObject({
        status: "complete",
        pages: 1,
        reads: 1,
        spend: 2,
      });
      expect(second.lastCompletedAtMs).toBeNumber();
    });
  });

  test("resends the exact pending request after losing the acknowledgement", async () => {
    await fixture(async (options) => {
      const sent: string[] = [];
      const appended = new Map<string, string>();
      const run: PollOptions = {
        ...options,
        limits: { ...options.limits, maxPages: 1 },
        async send(wire, signal) {
          const request = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          sent.push(wire.body);
          const prior = appended.get(request.id);
          if (prior !== undefined) return prior;
          const answer = await options.send(wire, signal);
          appended.set(request.id, answer);
          if (sent.length === 1) throw new Error("reply lost");
          return answer;
        },
      };
      expect(await poll(run)).toMatchObject({
        status: "dependency-unavailable",
        pages: 0,
        reads: 1,
      });
      expect(
        JSON.parse(await readFile(options.checkpointPath, "utf8")).cursor,
      ).toBeNull();
      expect(await poll(run)).toMatchObject({
        status: "page-limit",
        pages: 1,
        reads: 0,
        spend: 0,
      });
      expect(sent).toHaveLength(2);
      expect(sent[1]).toBe(sent[0]);
      expect(appended.size).toBe(1);

      let nextRequest: TrackerObservedRequest | undefined;
      await poll({
        ...run,
        async send(wire, signal) {
          nextRequest = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          return options.send(wire, signal);
        },
      });
      expect(nextRequest?.payload.observations[0]?.itemId).toBe("item-2");
      expect(nextRequest?.id).not.toBe(JSON.parse(sent[0] ?? "{}").id);
    });
  });

  test("keeps the replay record when a valid acknowledgement cannot be persisted", async () => {
    await fixture(async (options) => {
      const aside = `${options.checkpointPath}.pending`;
      const attempts: string[] = [];
      const diagnostics: PollDiagnostic[] = [];
      const limits = { ...options.limits, maxPages: 1 };
      try {
        expect(
          await poll({
            ...options,
            limits,
            onDiagnostic(diagnostic) {
              diagnostics.push(diagnostic);
            },
            async send(wire, signal) {
              attempts.push(wire.body);
              const reply = await options.send(wire, signal);
              await rename(options.checkpointPath, aside);
              // A directory cannot be replaced by the checkpoint file.
              await Bun.write(join(options.checkpointPath, "unavailable"), "");
              return reply;
            },
          }),
        ).toMatchObject({ status: "checkpoint-unavailable", pages: 0 });
        expect(diagnostics).toEqual([
          {
            code: "checkpoint-unavailable",
            operation: "checkpoint-write",
            cause: expect.any(Error),
          },
        ]);
      } finally {
        await rm(options.checkpointPath, { recursive: true, force: true });
        await rename(aside, options.checkpointPath);
      }
      expect(
        await poll({
          ...options,
          limits,
          async send(wire, signal) {
            attempts.push(wire.body);
            return options.send(wire, signal);
          },
        }),
      ).toMatchObject({ status: "page-limit", pages: 1, reads: 0 });
      expect(attempts[1]).toBe(attempts[0]);
    });
  });

  test("keeps an uncorrelated or incomplete acknowledgement pending", async () => {
    await fixture(async (options) => {
      const uncorrelated = await poll({
        ...options,
        async send() {
          return body("tracker.observed", ack("different-request", 1));
        },
      });
      expect(uncorrelated).toMatchObject({ status: "invalid-reply", pages: 0 });
      const incomplete = await poll({
        ...options,
        async send(wire) {
          const request = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          return body(request.kind, ack(request.id, 0));
        },
      });
      expect(incomplete).toMatchObject({
        status: "invalid-reply",
        pages: 0,
        reads: 0,
      });
      expect(
        JSON.parse(await readFile(options.checkpointPath, "utf8")).cursor,
      ).toBeNull();
    });
  });

  test("stops before spending more than the remaining budget", async () => {
    await fixture(async (options) => {
      expect(
        await poll({
          ...options,
          limits: { ...options.limits, maxSpend: 3 },
        }),
      ).toMatchObject({ status: "spend-limit", pages: 1, reads: 1, spend: 2 });
    });
  });

  test("preserves source pacing across poll runs", async () => {
    await fixture(async (options) => {
      const limits = {
        ...options.limits,
        maxPages: 1,
        minReadIntervalMs: 10_000,
      };
      expect(await poll({ ...options, limits })).toMatchObject({ reads: 1 });
      expect(await poll({ ...options, limits })).toMatchObject({
        status: "rate-limited",
        reads: 0,
      });
    });
  });

  test("aborts a hung read by the deadline", async () => {
    await fixture(async (options) => {
      let signal: AbortSignal | undefined;
      expect(
        await poll({
          ...options,
          limits: { ...options.limits, timeoutMs: 100 },
          source: {
            kind: "observations",
            readCost: 2,
            readPage(context) {
              signal = context.signal;
              return new Promise(() => {
                // Simulate an adapter that never settles.
              });
            },
          },
        }),
      ).toMatchObject({
        status: "deadline-passed",
        pages: 0,
        reads: 1,
        spend: 2,
      });
      expect(signal?.aborted).toBe(true);
    });
  });

  test("refuses a page that crosses partitions before sending", async () => {
    await fixture(async (options) => {
      let sent = false;
      expect(
        await poll({
          ...options,
          source: {
            kind: "observations",
            readCost: 2,
            async readPage() {
              return {
                kind: "tracker.observed",
                observations: [
                  tracker("item-1"),
                  { ...tracker("item-2"), namespace: "scope-b" },
                ],
                nextCursor: "invalid",
                done: true,
              };
            },
          },
          async send() {
            sent = true;
            return "";
          },
        }),
      ).toMatchObject({ status: "invalid-request", pages: 0 });
      expect(sent).toBe(false);
    });
  });

  test("keeps a gap unresolved after its scan ends", async () => {
    await fixture(async (options) => {
      const firstPass: PollOptions = {
        ...options,
        limits: { ...options.limits, maxPages: 1 },
        source: {
          kind: "observations",
          readCost: 1,
          async readPage() {
            return {
              kind: "tracker.observed",
              observations: [tracker("item-1")],
              nextCursor: "page-2",
              done: false,
              gap: true,
            };
          },
        },
      };
      expect(await poll(firstPass)).toMatchObject({
        status: "page-limit",
        incomplete: true,
        lastGapAtMs: expect.any(Number),
      });
      const completed = await poll(options);
      expect(completed).toMatchObject({ status: "incomplete" });
      expect(completed.lastCompletedAtMs).toBeUndefined();
      const empty: PollOptions = {
        ...options,
        source: {
          kind: "observations",
          readCost: 1,
          async readPage({ cursor }) {
            return {
              kind: "tracker.observed",
              observations: [],
              nextCursor: cursor,
              done: true,
              gap: false,
            };
          },
        },
      };
      const later = await poll(empty);
      expect(later).toMatchObject({ status: "incomplete", incomplete: true });
      expect(later.lastCompletedAtMs).toBeUndefined();
    });
  });

  test("keeps a gap from an earlier page through the end of the run", async () => {
    await fixture(async (options) => {
      const firstPass: PollOptions = {
        ...options,
        limits: { ...options.limits, maxPages: 1 },
        source: {
          kind: "observations",
          readCost: 1,
          async readPage() {
            return {
              kind: "tracker.observed",
              observations: [tracker("item-1")],
              nextCursor: "page-2",
              done: false,
              gap: true,
            };
          },
        },
      };
      expect(await poll(firstPass)).toMatchObject({
        status: "page-limit",
        incomplete: true,
        lastGapAtMs: expect.any(Number),
      });
      const second = await poll(options);
      expect(second).toMatchObject({
        status: "incomplete",
        pages: 1,
        incomplete: true,
      });
      expect(second.lastCompletedAtMs).toBeUndefined();
    });
  });

  test("refuses an expired inventory boundary before reading a page", async () => {
    await fixture(async (options) => {
      const now = Date.now();
      const run: PollOptions = {
        ...options,
        source: {
          kind: "inventory",
          readCost: 1,
          readPage() {
            throw new Error("expired scan must not read");
          },
        },
        async send(wire) {
          const request = read(wire, "intake.inventory.start") as {
            id: string;
          };
          return body("intake.inventory.start", {
            kind: "intake.inventory.boundary",
            v: 1,
            id: "expired-boundary",
            replyTo: request.id,
            payload: {
              scanBoundaryId: "b".repeat(32),
              sourceInstanceId: target.sourceInstanceId,
              scope: target.scope,
              grantRevision: 1,
              baselineEvidenceRevision: 1,
              issuedAtMs: now - 900_001,
              expiresAtMs: now - 1,
              maxPageItems: 1,
            },
          });
        },
      };
      expect(await poll(run)).toMatchObject({
        status: "scan-boundary-expired",
        reads: 0,
        pages: 0,
        incomplete: true,
        lastGapAtMs: expect.any(Number),
      });
    });
  });

  test("uses a hub boundary for consecutive inventory pages across runs", async () => {
    await fixture(async (options) => {
      const scanBoundaryId = "a".repeat(32);
      const submitted: IntakeInventorySubmitRequest[] = [];
      let starts = 0;
      const run: PollOptions = {
        ...options,
        limits: { ...options.limits, maxPages: 1 },
        source: {
          kind: "inventory",
          readCost: 1,
          async readPage({ cursor, pageItems, boundary, pageSeq }) {
            expect(boundary.scanBoundaryId).toBe(scanBoundaryId);
            expect(pageItems).toBe(1);
            expect(pageSeq).toBe(cursor === null ? 1 : 2);
            return {
              consistencyMode: "individually-confirmed",
              snapshotToken: "inventory",
              presentIds: [cursor === null ? "item-1" : "item-2"],
              nextCursor: cursor === null ? "next" : null,
              complete: cursor !== null,
            };
          },
        },
        async send(wire) {
          if (wire.path.endsWith("/start")) {
            const request = read(wire, "intake.inventory.start") as {
              id: string;
            };
            starts += 1;
            const now = Date.now();
            const reply: IntakeInventoryBoundaryReply = {
              kind: "intake.inventory.boundary",
              v: 1,
              id: "boundary",
              replyTo: request.id,
              payload: {
                scanBoundaryId,
                sourceInstanceId: target.sourceInstanceId,
                scope: target.scope,
                grantRevision: 2,
                baselineEvidenceRevision: 1,
                issuedAtMs: now,
                expiresAtMs: now + 900_000,
                maxPageItems: 1,
              },
            };
            return body("intake.inventory.start", reply);
          }
          const request = read(
            wire,
            "intake.inventory.submit",
          ) as IntakeInventorySubmitRequest;
          submitted.push(request);
          return body(
            request.kind,
            ack(request.id, request.payload.presentIds.length),
          );
        },
      };
      expect(await poll(run)).toMatchObject({ status: "page-limit", pages: 1 });
      expect(await poll(run)).toMatchObject({ status: "complete", pages: 1 });
      expect(starts).toBe(1);
      expect(submitted.map((page) => page.payload)).toEqual([
        expect.objectContaining({
          scanBoundaryId,
          pageSeq: 1,
          grantRevision: 2,
          complete: false,
        }),
        expect.objectContaining({
          scanBoundaryId,
          pageSeq: 2,
          grantRevision: 2,
          complete: true,
          totalPages: 2,
        }),
      ]);
    });
  });
});
