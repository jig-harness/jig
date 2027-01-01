// Scope: what dispatcher-answer-room.test.ts runs on a file system of a few
// megabytes that is really full. The room for an answer is taken, then nothing
// is left, and the answer goes into it.
import {
  existsSync,
  readdirSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { diskRefusal } from "../../packages/dispatcher/src/disk-refusal.ts";
import { answerRoom } from "../../packages/dispatcher/src/publisher/answer-room.ts";
import type {
  Proposal,
  PublicationClaim,
} from "../../packages/dispatcher/src/publisher/proposal.ts";
import type { KeptResult } from "../../packages/dispatcher/src/publisher/publications.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import {
  keepResult,
  whileSaved,
} from "../../packages/dispatcher/src/publisher/recovery.ts";
import { requireSmallMount } from "./small-disk-fixture.ts";

const refusedAs = (write: () => void) => {
  try {
    write();
    return "taken";
  } catch (error) {
    return diskRefusal(error) ?? String(error);
  }
};

/** A result that no disk took while it was written, and a publication that
 * needs 400 KiB. Each try says for both runs of the publication whether the
 * result was saved then. */
async function lateResult(place: string, summary: string) {
  const claim = { workId: "issue:12", attempt: 1 } as PublicationClaim;
  const publication = openPublications(`${place}/late`).of("hub", claim);
  const result: KeptResult = {
    proposal: { ...claim, summary, artifacts: [] } as unknown as Proposal,
    files: place,
  };
  const spare = `${place}/late-spare`;
  const published = `${place}/late-published`;
  const { signal } = new AbortController();
  let tries = 0;
  return async (freeKiB: number) => {
    rmSync(spare, { force: true });
    const { bavail, bsize } = statfsSync(place);
    writeFileSync(spare, Buffer.alloc(bavail * bsize - (freeKiB << 10), 1));
    if (tries++ === 0) keepResult(claim, publication, result, true);
    const saved: boolean[] = [];
    const end = await whileSaved(result.proposal, signal, () => {
      saved.push(!!publication.answered());
      try {
        writeFileSync(published, Buffer.alloc(400 << 10, 1));
      } catch (error) {
        rmSync(published, { force: true });
        return Promise.reject(error);
      }
      rmSync(published);
      return Promise.resolve("published");
    }).catch((error: unknown) => diskRefusal(error) ?? String(error));
    return { end, saved, after: !!publication.answered() };
  };
}

if (import.meta.main) {
  const [place = ""] = process.argv.slice(2);
  requireSmallMount(place);

  const path = `${place}/answers/one`;
  const room = answerRoom(path);
  room.take();
  const spare = `${place}/spare`;
  writeFileSync(spare, Buffer.alloc(400 << 10, 1));
  let count = 0;
  const block = Buffer.alloc(4_096, 1);
  while (
    refusedAs(() => writeFileSync(`${place}/fill-${count}`, block)) === "taken"
  )
    count += 1;
  const other = answerRoom(`${place}/answers/two`);
  const cleared = () => {
    room.clear();
    other.clear();
    return readdirSync(`${place}/answers`);
  };
  const free = () => {
    const { bavail, bsize } = statfsSync(place);
    return bavail * bsize;
  };
  const full = {
    newFile: refusedAs(() => writeFileSync(`${place}/new`, block)),
    first: refusedAs(() => room.write({ says: "first" }, false)),
    readFirst: answerRoom(path).read(),
    again: refusedAs(() => room.write({ says: "again" }, true)),
    readAgain: answerRoom(path).read(),
    // Longer than the room: it needs a new file, and the answer there stays.
    long: refusedAs(() => room.write({ says: "x".repeat(1 << 20) }, true)),
    readLast: answerRoom(path).read(),
    longLeft: existsSync(`${path}.next`),
  };
  rmSync(spare);
  const freeBefore = free();
  const another = refusedAs(() => other.take());
  const freeAfter = free();
  const reserveLeft = existsSync(`${place}/answers/two.next`);
  const small = refusedAs(() =>
    other.write({ says: "without a reserve" }, false),
  );
  const readSmall = other.read();
  const left = cleared();
  // Room for the directories of the answers below.
  rmSync(`${place}/fill-0`);
  const short = await lateResult(place, "short");
  const long = await lateResult(`${place}`, "x".repeat(300 << 10));
  const late = {
    full: await short(0),
    roomForItAlone: await short(64),
    roomForOneOfBoth: await short(396),
    roomForBoth: await short(600),
  };
  rmSync(`${place}/late`, { recursive: true });
  const lateLong = { full: await long(0), roomForOneOfBoth: await long(600) };
  process.stdout.write(
    JSON.stringify({
      ...full,
      freeBefore,
      another,
      freeAfter,
      reserveLeft,
      small,
      readSmall,
      left,
      late,
      lateLong,
    }),
  );
}
