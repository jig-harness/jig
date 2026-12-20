import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import type { TrackerObservedRequest } from "@jig/protocol/contract";
import {
  poll,
  pollFailureOf,
  type PollDiagnostic,
  type PollOptions,
} from "../main.ts";
import { body, fixture, read, target, tracker } from "./poller-fixture.ts";

describe("a refused batch", () => {
  function refusal(
    name: string,
    replyTo: string | undefined,
    code: string,
  ): string {
    return body(name, {
      kind: "error",
      v: 1,
      id: "refusal",
      ...(replyTo === undefined ? {} : { replyTo }),
      payload: { code, reason: "private reason" },
    });
  }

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
        gapInProgress: true,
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

  test("drops one invalid page, then holds the next until the hub accepts again", async () => {
    await fixture(async (options) => {
      const sent: string[] = [];
      const bad = new Set(["item-1", "item-2", "item-4"]);
      const run: PollOptions = {
        ...options,
        source: {
          kind: "observations",
          readCost: 1,
          async readPage({ cursor }) {
            const page = Number(cursor ?? 1);
            return {
              kind: "tracker.observed",
              observations: [tracker(`item-${page}`)],
              nextCursor: String(page + 1),
              done: page === 4,
            };
          },
        },
        async send(wire, signal) {
          const request = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          const item = request.payload.observations[0]?.itemId ?? "";
          sent.push(item);
          if (bad.has(item))
            return refusal(request.kind, request.id, "invalid-request");
          return options.send(wire, signal);
        },
      };
      // A skewed clock or an older Hub refuses every page: only one is lost.
      expect(await poll(run)).toMatchObject({
        status: "invalid-request",
        refused: 1,
        pages: 1,
      });
      expect(await poll(run)).toMatchObject({
        status: "invalid-request",
        refused: 0,
      });
      expect(sent).toEqual(["item-1", "item-2", "item-2"]);

      bad.delete("item-2");
      // An acknowledgement in between lets the next invalid page be dropped.
      expect(await poll(run)).toMatchObject({
        status: "incomplete",
        refused: 1,
      });
      expect(sent.slice(3)).toEqual(["item-2", "item-3", "item-4"]);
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

  test("abandons an inventory scan and starts a new one on the next run", async () => {
    await fixture(async (options) => {
      let starts = 0;
      let submits = 0;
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
            const now = Date.now();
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
          submits += 1;
          return refusal(
            "intake.inventory.submit",
            request.id,
            "invalid-request",
          );
        },
      };
      const first = await poll(run);
      expect(first).toMatchObject({
        status: "invalid-request",
        incomplete: true,
        refused: 1,
        lastRefusal: { code: "invalid-request" },
        lastGapAtMs: expect.any(Number),
      });
      expect(submits).toBe(1);
      const stored = JSON.parse(await readFile(options.checkpointPath, "utf8"));
      expect(stored.scan).toBeUndefined();
      expect(stored.pending).toBeUndefined();
      await poll(run);
      expect(starts).toBe(2);
      expect(submits).toBe(2);
    });
  });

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
