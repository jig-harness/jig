/**
 * Shared harness for the end-to-end study command test files: a loopback judge
 * provider, a throwaway Jig home with a scratch study bed, and helpers for
 * running `replay.ts` and reading what it leaves behind.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import { stored } from "../store/facts.ts";
import { type Provider, provider } from "../test-judge.ts";
import type { Packet } from "./packet.ts";
import {
  GRADER,
  type Prints,
  type Said,
  start,
  type StudyBed,
  studyBed,
} from "./test-study.ts";

export interface StudyCommandHarness {
  readonly server: Provider;
  readonly bed: StudyBed;
  replay: (...args: string[]) => Promise<Said>;
  done: <C extends keyof Prints>(
    command: C,
    ...args: string[]
  ) => Promise<Prints[C]>;
  attemptsMade: () => number;
  sealed: (seed: string, over?: object) => Promise<Prints["prepare"]>;
  privateFiles: () => string[];
}

export const readStored = <T>(path: string): T =>
  stored<T>(readFileSync(path, "utf8"));

/** Grades that call every item of `packet` by `verdict`. */
export function gradesFor(
  packet: Pick<Packet, "digest" | "observations" | "recommendations">,
  verdict: "confirmed" | "refuted",
  packetPath: string,
) {
  const started = Math.floor(statSync(packetPath).mtimeMs);
  const now = Math.max(currentMs(), started);
  const graded = (items: { item: string }[]) =>
    items.map(({ item }) => ({ item, verdict, evidence: ["the two commits"] }));
  return {
    version: 1,
    packet: packet.digest,
    grader: GRADER,
    produced_neither_report: true,
    started_at: isoFromMs(started),
    finished_at: isoFromMs(now),
    minutes: Math.ceil((now - started) / 60_000),
    observations: graded(packet.observations),
    recommendations: graded(packet.recommendations),
  };
}

/** Register `beforeAll`/`afterAll` for one study-command test file and return its helpers. */
export function studyCommandHarness(): StudyCommandHarness {
  let server: Provider;
  let bed: StudyBed;
  let started = false;

  beforeAll(async () => {
    server = provider();
    started = true;
    try {
      bed = await studyBed(server.url);
    } catch (error) {
      try {
        await server.stop();
      } catch (stopError) {
        swallow(stopError, "the provider could not be stopped");
      }
      started = false;
      throw error;
    }
  });
  afterAll(async () => {
    try {
      bed.host.cleanup();
    } finally {
      if (started) await server.stop();
    }
  });

  const replay = (...args: string[]) => start(bed.host, "replay.ts", args).said;

  async function done<C extends keyof Prints>(
    command: C,
    ...args: string[]
  ): Promise<Prints[C]> {
    const said = await replay(command, ...args);
    expectSpawnExit(said, 0, command);
    expect(said.stderr).toBe("");
    return said.out as Prints[C];
  }

  function attemptsMade(): number {
    const db = new Database(
      join(bed.host.dir, "procedures", "attempts.sqlite"),
      { readonly: true },
    );
    try {
      return db
        .query<{ n: number }, []>("SELECT count(*) AS n FROM attempt")
        .get()?.n as number;
    } finally {
      db.close();
    }
  }

  const sealed = (seed: string, over: object = {}) =>
    done("prepare", "--study", bed.study({ seed, ...over }));

  const privateFiles = (): string[] =>
    readdirSync(join(bed.host.dir, "procedures"), {
      recursive: true,
      encoding: "utf8",
    }).sort();

  return {
    get server() {
      return server;
    },
    get bed() {
      return bed;
    },
    replay,
    done,
    attemptsMade,
    sealed,
    privateFiles,
  };
}
