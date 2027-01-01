// Scope: the room on disk that a dispatcher takes for an agent's answer before
// the agent starts, and what the next process of the host does with an answer
// in it. The installed programs are killed in first-run-answer-kills.test.ts.
import { strict as assert } from "node:assert";
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EffectTry,
  Step,
} from "../../packages/dispatcher/src/effects/journal.ts";
import { answerRoom } from "../../packages/dispatcher/src/publisher/answer-room.ts";
import {
  openPublications,
  type Publication,
  publisherDirectory,
} from "../../packages/dispatcher/src/publisher/publications.ts";
import type { PublishRequest } from "../../packages/dispatcher/src/publisher/publish.ts";
import { keepResult } from "../../packages/dispatcher/src/publisher/recovery.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
} from "./publisher-fixture.ts";
import { hasSmallDisks, onSmallDisk } from "./small-disk-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "jig-answer-room-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PART = 256 << 10;
let rooms = 0;
function openRoom() {
  rooms += 1;
  const path = join(root, `room-${rooms}`, "answer");
  return { path, room: answerRoom(path) };
}

test("a room holds nothing until the answer is in it, and then the last whole one", () => {
  const { path, room } = openRoom();
  expect(room.read()).toBeUndefined();
  room.take();
  const { size, ino, mode } = statSync(path);
  expect([size, mode & 0o777]).toEqual([2 * PART, 0o600]);
  expect(room.read()).toBeUndefined();
  room.write({ says: "ü first" }, false);
  expect(room.read()).toEqual({ says: "ü first" });
  room.write({ says: "again" }, true);
  expect(room.read()).toEqual({ says: "again" });
  // The same file, so that a full disk takes them.
  expect([statSync(path).size, statSync(path).ino]).toEqual([size, ino]);
  room.clear();
  room.clear();
  expect(existsSync(path)).toBe(false);
});

test("an answer that was cut off anywhere does not count, and leaves the first", () => {
  const { path, room } = openRoom();
  room.take();
  const empty = readFileSync(path);
  room.write({ says: "first" }, false);
  const first = readFileSync(path);
  room.write({ says: "again" }, true);
  const again = readFileSync(path);
  /** The file when only so many bytes of a write arrived. */
  const cut = (before: Buffer, after: Buffer, from: number, bytes: number) =>
    writeFileSync(
      path,
      Buffer.concat([
        after.subarray(0, from + bytes),
        before.subarray(from + bytes),
      ]),
    );
  const length = first.indexOf("}") + 1;
  for (let bytes = 0; bytes < length; bytes += 1) {
    cut(empty, first, 0, bytes);
    expect(room.read()).toBeUndefined();
    cut(first, again, PART, bytes);
    expect(room.read()).toEqual({ says: "first" });
  }
});

test("an answer longer than the room gets a file of its own", () => {
  const { path, room } = openRoom();
  room.take();
  for (const length of [PART, 2 * PART, 1 << 20]) {
    room.write({ says: "x".repeat(length) }, false);
    expect(room.read()).toEqual({ says: "x".repeat(length) });
    expect(statSync(path).size).toBeGreaterThan(2 * PART);
    room.write({ says: "y".repeat(length) }, true);
    expect(room.read()).toEqual({ says: "y".repeat(length) });
  }
});

const small = join(root, "small");
const canFill = hasSmallDisks(small, 4 << 20);

test.skipIf(!canFill)(
  `the answer is taken on ${canFill ? "a really full disk" : "a really full disk (NOT RUN: bubblewrap can make no file system here)"}`,
  () => {
    const { exitCode, stdout, stderr } = onSmallDisk(small, 4 << 20, [
      process.execPath,
      join(import.meta.dir, "answer-room-inside.ts"),
      small,
    ]);
    assert.equal(exitCode, 0, stderr);
    expect(JSON.parse(stdout)).toEqual({
      newFile: "ENOSPC",
      first: "taken",
      readFirst: { says: "first" },
      again: "taken",
      readAgain: { says: "again" },
      long: "ENOSPC",
      readLast: { says: "again" },
      longLeft: false,
      freeBefore: 400 << 10,
      another: "ENOSPC",
      freeAfter: 400 << 10,
      reserveLeft: false,
      small: "taken",
      readSmall: { says: "without a reserve" },
      left: [],
      // Saved late, the result makes way for its own publication, and is saved
      // again when that has to wait.
      late: {
        full: { end: "ENOSPC", saved: [false], after: false },
        roomForItAlone: { end: "ENOSPC", saved: [true, false], after: true },
        roomForOneOfBoth: {
          end: "published",
          saved: [true, false],
          after: true,
        },
        roomForBoth: { end: "published", saved: [true], after: true },
      },
      lateLong: {
        full: { end: "ENOSPC", saved: [false], after: false },
        roomForOneOfBoth: {
          end: "published",
          saved: [true, false],
          after: true,
        },
      },
    });
  },
);

const kill = () => {
  throw new Killed();
};
const tried = (step: Step) =>
  [
    { step, request: { effectKind: "git.push", target: {} } },
  ] as unknown as EffectTry[];

/** Only the claim and the lease outlive the process, and the answer in its
 * room. */
function resumed(
  host: PublisherScratch,
  { proposal: _proposal, files: _files, ...request }: PublishRequest,
  proposed?: () => void,
) {
  return host.start().resume(
    { ...request, ...(proposed ? { proposed } : {}) },
    () => [],
    async () => undefined,
  );
}

function answered(host: PublisherScratch) {
  const request = host.request(host.propose(host.patch()));
  const { claim, proposal, files } = request;
  const publication: Publication = openPublications(
    publisherDirectory(host.state),
  ).of("hub", claim);
  publication.expect();
  expect(host.start().canResume(request, [])).toBe(false);
  keepResult(claim, publication, { proposal, files }, false);
  return { request, publication };
}

test("a pickup that the Hub never heard of goes on in the next process, once", async () => {
  await using host = publisherScratch();
  const { request, publication } = answered(host);
  // The process ends before anything of it is prepared.
  expect(host.start().canResume(request, [])).toBe(true);
  host.onWait(() => {
    const { id } = JSON.parse(host.cli("proposals").stdout);
    host.cli("approve", id);
  });
  const held: unknown[] = [];
  expect(
    await resumed(host, request, () => {
      held.push(host.reports.map(({ resultKind }) => resultKind));
      expect(host.effects.handOvers).toEqual([]);
    }),
  ).toEqual({ state: "published", pullRequest: 41 });
  // The Hub holds the result before anything is pushed.
  expect(held).toEqual([["proposal"]]);
  expect(host.forge.pulls).toMatchObject([{ draft: true, head: BRANCH }]);
  expect(host.effects.effects.map(({ effectKind }) => effectKind)).toEqual([
    "git.push",
    "forge.write",
  ]);
  publication.forget();
  expect(publication.answered()).toBeUndefined();
});

test("a pickup whose process ended before it noted the Hub's answer tells the same again", async () => {
  await using host = publisherScratch();
  const { request } = answered(host);
  const told: unknown[] = [];
  await expect(
    host
      .start({
        report: async (result) => {
          told.push(result);
          kill();
        },
      })
      .publish(request),
  ).rejects.toThrow(Killed);
  expect(host.start().canResume(request, [])).toBe(true);
  host.onWait(kill);
  await expect(resumed(host, request)).rejects.toThrow(Killed);
  expect(host.reports).toEqual(told as typeof host.reports);
});

test("a push that may have happened is never begun again from the answer", async () => {
  await using host = publisherScratch();
  const { request } = answered(host);
  const next = host.start();
  for (const step of ["reserving", "reserved", "consuming", "not-started"])
    expect(next.canResume(request, tried(step as Step))).toBe(true);
  for (const step of ["handed-over", "uncertain", "applied"])
    expect(next.canResume(request, tried(step as Step))).toBe(false);
});

test("an answer of another attempt is not published", async () => {
  await using host = publisherScratch();
  const { request, publication } = answered(host);
  const { claim, proposal, files } = request;
  publication.answer(
    { proposal: { ...proposal, attempt: claim.attempt + 1 }, files },
    true,
  );
  expect(host.start().canResume(request, [])).toBe(false);
});
