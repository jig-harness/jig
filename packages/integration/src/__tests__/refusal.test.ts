import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import type { TrackerObservedRequest } from "@jig/protocol/contract";
import {
  poll,
  pollFailureOf,
  type PollDiagnostic,
  type PollOptions,
} from "../main.ts";
import {
  ack,
  body,
  fixture,
  read,
  refusal,
  target,
  tracker,
} from "./poller-fixture.ts";

describe("a refused batch", () => {
  test("is dropped once when the hub refuses it for good, and the run goes on", async () => {
    await fixture(async (options) => {
      const sent: string[] = [];
      const diagnostics: PollDiagnostic[] = [];
      const run: PollOptions = {
        ...options,
        async send(wire, signal) {
          const request = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          sent.push(request.payload.observations[0]?.itemId ?? "");
          if (request.payload.observations[0]?.itemId === "item-1")
            return refusal(request.kind, request.id, "stale-revision");
          return options.send(wire, signal);
        },
        onDiagnostic(diagnostic) {
          diagnostics.push(diagnostic);
        },
      };
      const outcome = await poll(run);
      expect(outcome).toMatchObject({
        status: "incomplete",
        incomplete: true,
        pages: 2,
        refused: 1,
        lastRefusal: { code: "stale-revision", atMs: expect.any(Number) },
        lastGapAtMs: expect.any(Number),
      });
      expect(outcome.lastRefusal).not.toHaveProperty("cursor");
      expect(outcome.lastAcknowledgedAtMs).toBeDefined();
      expect(sent).toEqual(["item-1", "item-2"]);
      expect(diagnostics).toEqual([
        {
          code: "stale-revision",
          operation: "hub-refusal",
          cause: "private reason",
        },
      ]);
      expect(pollFailureOf(outcome)).toMatchObject({
        code: "stale-revision",
        operation: "hub-refusal",
      });
      const stored = JSON.parse(await readFile(options.checkpointPath, "utf8"));
      expect(stored).toMatchObject({
        gaps: [{ reason: "missing-page", from: null, to: "page-2" }],
        lastRefusal: { code: "stale-revision", cursor: null },
      });
      expect(stored.pending).toBeUndefined();

      const idle = await poll({
        ...run,
        source: {
          kind: "observations",
          readCost: 2,
          async readPage({ cursor }) {
            return {
              kind: "tracker.observed",
              observations: [],
              nextCursor: cursor,
              done: true,
            };
          },
        },
      });
      expect(idle).toMatchObject({
        status: "incomplete",
        refused: 0,
        lastRefusal: { code: "stale-revision" },
      });
      expect(pollFailureOf(idle)).toBeUndefined();
      expect(sent).toEqual(["item-1", "item-2"]);
    });
  });

  test("retries the same page after a correlated invalid-request without advancing", async () => {
    await fixture(async (options) => {
      const sent: string[] = [];
      let refuse = true;
      const run: PollOptions = {
        ...options,
        async send(wire, signal) {
          sent.push(wire.body);
          const { id, kind } = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          if (refuse) return refusal(kind, id, "invalid-request");
          return options.send(wire, signal);
        },
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const outcome = await poll(run);
        expect(outcome).toMatchObject({
          status: "invalid-request",
          pages: 0,
          refused: 0,
          openGaps: 0,
        });
        expect(pollFailureOf(outcome)).toMatchObject({
          code: "invalid-request",
          operation: "hub-refusal",
        });
      }
      expect(sent).toHaveLength(2);
      expect(sent[1]).toBe(sent[0]);
      expect(
        JSON.parse(await readFile(options.checkpointPath, "utf8")),
      ).toMatchObject({
        cursor: null,
        pending: { request: JSON.parse(sent[0] ?? "") },
      });

      const short = {
        ...run,
        limits: { ...run.limits, minReadIntervalMs: 200, timeoutMs: 100 },
      };
      expect(await poll(short)).toMatchObject({
        status: "rate-limited",
        pages: 0,
      });
      expect(sent).toHaveLength(2);

      refuse = false;
      expect(await poll(run)).toMatchObject({
        status: "complete",
        pages: 2,
        refused: 0,
        openGaps: 0,
      });
      expect(sent).toHaveLength(4);
      expect(sent[2]).toBe(sent[0]);
      expect(sent[3]).not.toBe(sent[0]);
    });
  });

  test("a repair rereads the range of an invalid page after the source is corrected", async () => {
    await fixture(async (options) => {
      let corrected = false;
      const revisions: number[] = [];
      const run: PollOptions = {
        ...options,
        source: {
          kind: "observations",
          readCost: 1,
          async readPage({ cursor }) {
            expect(cursor).toBeNull();
            return {
              kind: "tracker.observed",
              observations: [
                { ...tracker("item-1"), sourceRevision: corrected ? 2 : 1 },
              ],
              nextCursor: "end",
              done: true,
            };
          },
        },
        async send(wire, signal) {
          const request = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          const revision = request.payload.observations[0]?.sourceRevision ?? 0;
          revisions.push(revision);
          if (revision === 1)
            return refusal(request.kind, request.id, "invalid-request");
          return options.send(wire, signal);
        },
      };
      expect(await poll(run)).toMatchObject({
        status: "invalid-request",
        openGaps: 0,
      });
      corrected = true;
      const clock = options.clock;
      if (!clock) throw new Error("expected a controlled clock");
      const correctedClock = {
        ...clock,
        wallMs: () => clock.wallMs() - 60_000,
      };
      expect(
        await poll({ ...run, clock: correctedClock, repair: true }),
      ).toMatchObject({
        status: "complete",
        openGaps: 0,
        lastRepair: { method: "range-read" },
      });
      expect(revisions).toEqual([1, 2]);
    });
  });

  test("does not advance the acknowledgement time when its only page is dropped", async () => {
    await fixture(async (options) => {
      const outcome = await poll({
        ...options,
        source: {
          kind: "observations",
          readCost: 2,
          async readPage() {
            return {
              kind: "tracker.observed",
              observations: [tracker("item-1")],
              nextCursor: "end",
              done: true,
            };
          },
        },
        async send(wire) {
          const request = read(wire, "tracker.observed") as {
            id: string;
          };
          return refusal("tracker.observed", request.id, "key-reused");
        },
      });
      expect(outcome).toMatchObject({
        status: "incomplete",
        refused: 1,
        lastRefusal: { code: "key-reused" },
      });
      expect(outcome.lastAcknowledgedAtMs).toBeUndefined();
    });
  });

  test.each([
    ["outside-scope", true],
    ["grant-stale", true],
    ["credential-revoked", true],
    ["rate-limited", true],
    ["dependency-unavailable", true],
    ["payload-too-large", false],
    ["invalid-request", false],
    ["stale-revision", false],
  ] as const)(
    "stays pending and is resent when the hub refuses it with %s, naming the request=%s",
    async (code, named) => {
      await fixture(async (options) => {
        const sent: string[] = [];
        const run: PollOptions = {
          ...options,
          async send(wire) {
            const request = read(wire, "tracker.observed") as {
              id: string;
            };
            sent.push(wire.body);
            return refusal(
              "tracker.observed",
              named ? request.id : undefined,
              code,
            );
          },
        };
        expect(await poll(run)).toMatchObject({
          status: code,
          pages: 0,
          refused: 0,
        });
        expect(await poll(run)).toMatchObject({ status: code, refused: 0 });
        expect(sent).toHaveLength(2);
        expect(sent[1]).toBe(sent[0]);
        expect(
          JSON.parse(await readFile(options.checkpointPath, "utf8")),
        ).toMatchObject({ pending: expect.anything() });
      });
    },
  );

  test.each([
    ["invalid-request", false],
    ["invalid-request", true],
    ["key-reused", false],
  ] as const)(
    "settles an inventory page refused with %s and boundary expiry=%s",
    async (code, expires) => {
      await fixture(async (options) => {
        let starts = 0;
        let refuse = true;
        const submits: string[] = [];
        const run: PollOptions = {
          ...options,
          source: {
            kind: "inventory",
            readCost: 1,
            async readPage() {
              return {
                consistencyMode: "individually-confirmed",
                snapshotToken: "inventory",
                presentIds: ["item-1"],
                nextCursor: null,
                complete: true,
              };
            },
          },
          async send(wire) {
            if (wire.path.endsWith("/start")) {
              const request = read(wire, "intake.inventory.start") as {
                id: string;
              };
              starts += 1;
              const now = options.clock?.wallMs() ?? Date.now();
              return body("intake.inventory.start", {
                kind: "intake.inventory.boundary",
                v: 1,
                id: "boundary",
                replyTo: request.id,
                payload: {
                  scanBoundaryId: "a".repeat(32),
                  sourceInstanceId: target.sourceInstanceId,
                  scope: target.scope,
                  grantRevision: 2,
                  baselineEvidenceRevision: 1,
                  issuedAtMs: now,
                  expiresAtMs: now + 900_000,
                  maxPageItems: 1,
                },
              });
            }
            const request = read(wire, "intake.inventory.submit") as {
              id: string;
            };
            submits.push(wire.body);
            if (refuse)
              return refusal("intake.inventory.submit", request.id, code);
            return body("intake.inventory.submit", ack(request.id, 1));
          },
        };
        const first = await poll(run);
        const stored = JSON.parse(
          await readFile(options.checkpointPath, "utf8"),
        );
        expect(starts).toBe(1);
        expect(submits).toHaveLength(1);
        if (code === "invalid-request") {
          expect(first).toMatchObject({
            status: code,
            refused: 0,
            openGaps: 0,
          });
          expect(stored.pending).toBeDefined();
          expect(stored.scan).toBeDefined();
          if (expires) {
            await options.clock?.wait(900_000, new AbortController().signal);
            expect(await poll(run)).toMatchObject({
              status: "scan-boundary-expired",
              openGaps: 1,
            });
            const expired = JSON.parse(
              await readFile(options.checkpointPath, "utf8"),
            );
            expect(expired).toMatchObject({
              gaps: [expect.objectContaining({ reason: "incomplete-scan" })],
            });
            expect(expired.pending).toBeUndefined();
            expect(expired.scan).toBeUndefined();
            expect(submits).toHaveLength(1);
          }
          refuse = false;
          expect(await poll(run)).toMatchObject({
            status: "complete",
            openGaps: 0,
          });
          expect(starts).toBe(expires ? 2 : 1);
          if (!expires) expect(submits[1]).toBe(submits[0]);
        } else {
          expect(first).toMatchObject({
            status: code,
            incomplete: true,
            refused: 1,
            lastRefusal: { code },
            lastGapAtMs: expect.any(Number),
          });
          expect(stored.scan).toBeUndefined();
          expect(stored.pending).toBeUndefined();
          await poll(run);
          expect(starts).toBe(2);
        }
        expect(submits).toHaveLength(2);
      });
    },
  );

  test("loads a checkpoint written before refusals were recorded", async () => {
    await fixture(async (options) => {
      await writeFile(
        options.checkpointPath,
        JSON.stringify({
          version: 1,
          target: JSON.stringify([
            target.hubInstanceId,
            target.credentialId,
            target.sourceInstanceId,
            target.scope,
            target.factFamily,
            "observations",
          ]),
          cursor: null,
          incomplete: false,
          gapInProgress: false,
        }),
      );
      expect(await poll(options)).toMatchObject({ status: "complete" });
    });
  });

  test("rejects a malformed stored refusal", async () => {
    await fixture(async (options) => {
      await poll({ ...options, limits: { ...options.limits, maxPages: 1 } });
      const stored = JSON.parse(await readFile(options.checkpointPath, "utf8"));
      await writeFile(
        options.checkpointPath,
        JSON.stringify({
          ...stored,
          lastRefusal: { code: "outside-scope", atMs: 1, cursor: null },
        }),
      );
      expect(await poll(options)).toMatchObject({
        status: "invalid-checkpoint",
      });
    });
  });
});
