// Scope: a running Hub whose marked issues a pickup test sets, read back as the
// pickup evaluation keeps them.
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { issueNames } from "../../packages/hub/src/program/pickup-input.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { ISSUE, openOffers, PARTITION } from "./hub-offers-fixture.ts";
import { issueAnswer, list } from "./hub-read-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

export const LABEL = "pickup";
export const MARKED = list([{ name: LABEL }]);
export const { signal } = new AbortController();
export const target = (number: number) =>
  issueTarget(String(REPO_ID), String(number));
export const workId = (number: number) => `issue:${FORGE}:${REPO_ID}:${number}`;
export const blockedBy = (...numbers: number[]) =>
  list(
    numbers.map((number) => ({
      number,
      repository: { databaseId: REPO_ID },
    })),
  );

type Fields = Record<string, unknown>;

/** A Hub whose issues a test sets. Each change has a later update time. */
export async function openPickups(join = true, readCapacity?: number) {
  const offers = await openOffers(
    readCapacity === undefined ? {} : { readCapacity },
  );
  const { hub, reads, scratch, source, inTurn } = offers;
  if (join) await offers.join();
  const issues = new Map<number, Fields>();
  const started = scratch.clock.now();
  let changes = 0;
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: variables.number,
      ...issues.get(variables.number as number),
    }),
  );
  const options = () => ({
    storage: hub.hub,
    clock: {
      wallMs: scratch.clock.now,
      sleep: async () => {
        await Bun.sleep(1);
        return "elapsed" as const;
      },
    },
    random: randomBytes,
    source,
    label: LABEL,
    inTurn,
  });
  const set = (number: number, fields: Fields) => {
    changes += 1;
    const updatedAt = Temporal.Instant.fromEpochMilliseconds(
      started + changes * 1_000,
    ).toString();
    issues.set(number, { labels: MARKED, updatedAt, ...fields });
  };
  return {
    ...offers,
    options,
    set,
    /** Change an issue at the source, and let the Hub read it. */
    async change(number: number, fields: Fields = {}) {
      set(number, fields);
      const result = await reads.refresher.refresh({
        partition: PARTITION,
        target: target(number),
      });
      expect(result).toEqual({ kind: "refreshed" });
    },
    evaluate: () => createPickups(options()).evaluate(signal),
    /** The open offers of the host, by work ID. */
    async offered() {
      const { events } = await offers.feed.poll(null);
      return events.map(({ payload }) =>
        "workId" in payload ? payload.workId : "",
      );
    },
    /** What is stored about a marked issue. */
    stored(number: number) {
      const { workIdOf } = issueNames(source);
      const issue = hub.hub
        .pickupWork({
          partition: PARTITION,
          repositoryIds: [String(REPO_ID)],
          label: LABEL,
          workIdOf,
        })
        .issues.find((found) => found.workId === workId(number));
      if (!issue) throw new HubFixtureError("the issue is not marked");
      return issue;
    },
    /** Why Work says that an issue is where it is. */
    async workReason(number: number) {
      const reads = createRecoveredWorkProjection({
        storage: hub.hub,
        repositories: [{ repositoryId: String(REPO_ID), repoId: ISSUE.repo }],
        now: scratch.clock.now,
      });
      const shown = await reads["work.show"]({ workId: workId(number) }, {
        access: { repositories: [ISSUE.repo], visibleHostIds: [] },
        signal,
      } as unknown as ViewerReadContext);
      if (!shown.ok) throw new HubFixtureError("the issue has no row");
      return shown.value.row.reason ?? "";
    },
    reasons(number: number) {
      return this.stored(number).record.waiting?.reasons.map(
        ({ code }) => code,
      );
    },
    [Symbol.asyncDispose]: () => offers[Symbol.asyncDispose](),
  };
}

export type Pickups = Awaited<ReturnType<typeof openPickups>>;
