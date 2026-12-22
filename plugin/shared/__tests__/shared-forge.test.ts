/**
 * The follow-up marker on the forge (`records/shared-forge.ts`) against the
 * drive's fake forge (`ledger-forge-fixtures.ts`), each forge call in a
 * subprocess of its own: a person's marker claimed behind an earlier trusted
 * one, a frozen dispatcher's tick marker read and weighed as before, the
 * read-back answering a listing that lags, a marker's end written onto its own
 * comment, and the release of a marker that lost.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type FakeForge,
  fakeForge,
  forgeComment,
} from "./ledger-forge-fixtures.ts";
import {
  manualMarker,
  tickClaim,
  tickMarker,
} from "./followup-marker-fixtures.ts";
import { claimBody } from "../../../packages/harness/src/shared/records/forge-claims.ts";
import { FOLLOWUP_CLAIM } from "../../../packages/harness/src/shared/records/followup-claims.ts";

const SHARED = join(
  import.meta.dir,
  "../../../packages/harness/src/shared/records/shared-forge.ts",
);
const WRITER = { host: "sha256:0123456789abcdef" };
const POST = { pr: 999, writer: WRITER };
const RECORD = "20261105T090000Z-aaaaaaaa";

const forges: FakeForge[] = [];
afterEach(() => {
  for (const f of forges.splice(0)) f.close();
});
function forgeWith(comments: unknown[]): FakeForge {
  const forge = fakeForge(comments, { login: "drive-bot" });
  forges.push(forge);
  return forge;
}

/** Run `body` with the shared records on the forge as `shared`, signed in as drive-bot, and read what it returns. */
async function probe(
  forge: FakeForge,
  body: string,
): Promise<Record<string, unknown>> {
  const code = `const s = await import(${JSON.stringify(SHARED)});
const shared = s.forgeShared({ login: "drive-bot" });
const pr = { repo: "{owner}/{repo}", pr: 999 };
const writer = ${JSON.stringify(WRITER)};
const fast = { retries: 2, delayMs: 20 };
const brief = (a) => a.ok ? { kind: a.value.kind, id: a.value.id ?? null, by: a.value.by?.id ?? null } : { failed: a.failure.code, reason: a.failure.reason };
console.log(JSON.stringify(await (async () => { ${body} })()));`;
  const proc = Bun.spawn([process.execPath, "-e", code], {
    cwd: forge.repo,
    env: forge.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0);
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "null");
}

const CLAIM = `return brief(await shared.claim(pr, { pr: 999, writer }, fast));`;

describe("claiming the follow-up", () => {
  it("posts a person's marker and holds the follow-up when none is earlier", async () => {
    const forge = forgeWith([]);
    const out = await probe(forge, CLAIM);
    expect(out).toEqual({ kind: "holds", id: 101, by: null });
    expect(forge.comments()).toHaveLength(1);
  });

  it("names an earlier trusted marker as the winner, whatever its record says", async () => {
    const forge = forgeWith([
      forgeComment(50, manualMarker(false, POST), "maintainer"),
    ]);
    const out = await probe(forge, CLAIM);
    expect(out).toEqual({ kind: "earlier", id: 101, by: 50 });
  });

  it("is held by a tick's marker in the form the dispatcher wrote", async () => {
    const forge = forgeWith([
      forgeComment(50, tickMarker(RECORD, POST), "dispatcher-bot"),
    ]);
    expect(await probe(forge, CLAIM)).toMatchObject({
      kind: "earlier",
      by: 50,
    });
  });

  it("is held by a marker that does not read, until a person settles it", async () => {
    const damaged = claimBody(FOLLOWUP_CLAIM, {
      ...tickClaim(RECORD, POST),
      payload: { pr: 999, run: "tick", record: "not-a-record" },
    });
    const forge = forgeWith([forgeComment(50, damaged, "maintainer")]);
    expect(await probe(forge, CLAIM)).toMatchObject({
      kind: "earlier",
      by: 50,
    });
  });

  it("is held by an app bot's marker, though its author's permission cannot be read", async () => {
    const forge = forgeWith([
      forgeComment(50, manualMarker(false, POST), "drive-app[bot]", "NONE"),
    ]);
    expect(await probe(forge, CLAIM)).toMatchObject({
      kind: "earlier",
      by: 50,
    });
  });

  it("ignores a marker from an author the forge does not vouch for", async () => {
    const forge = forgeWith([
      forgeComment(50, manualMarker(false, POST), "passer-by", "NONE"),
    ]);
    expect(await probe(forge, CLAIM)).toMatchObject({ kind: "holds" });
  });

  it("hide-ids: reads again while the listing does not show the marker, then holds it", async () => {
    const forge = forgeWith([]);
    writeFileSync(
      join(forge.dir, "hide-ids"),
      JSON.stringify({ ids: [101], until: 2 }),
    );
    expect(await probe(forge, CLAIM)).toMatchObject({
      kind: "holds",
      id: 101,
    });
  });

  it("hide-ids: answers missing once the bounded reads never list the marker", async () => {
    const forge = forgeWith([]);
    writeFileSync(
      join(forge.dir, "hide-ids"),
      JSON.stringify({ ids: [101], until: 99 }),
    );
    expect(await probe(forge, CLAIM)).toMatchObject({
      kind: "missing",
      id: 101,
    });
  });
});

describe("checking and ending the marker", () => {
  it("re-checks that the marker still holds, and reports the earlier marker once one holds the follow-up", async () => {
    const forge = forgeWith([manualComment(60)]);
    const out = await probe(
      forge,
      `const held = await shared.check(pr, 60);
const lost = await shared.check(pr, 70);
return { held: held.ok && held.value.verdict, lost: lost.ok && lost.value.verdict, winner: lost.ok && lost.value.winner?.id };`,
    );
    expect(out).toMatchObject({ held: "holds", lost: "lost-to", winner: 60 });
  });

  it("writes done onto the person's marker's own comment, keeping its place", async () => {
    const forge = forgeWith([manualComment(60)]);
    const out = await probe(
      forge,
      `const r = await shared.end(pr, 60); return r.ok ? { kind: "ended" } : { code: r.failure.code };`,
    );
    expect(out).toMatchObject({ kind: "ended" });
    const [comment] = forge.comments() as { id: number; body: string }[];
    expect(comment?.id).toBe(60);
    expect(comment?.body).toContain('"outcome":"done"');
    expect(comment?.body.split("\n").at(-1)).toBe(
      "jig dispatch follow-up · run: manual · outcome: done",
    );
  });

  it("refuses to end a comment that is no trusted marker that reads", async () => {
    const forge = forgeWith([forgeComment(60, "not a marker", "drive-bot")]);
    const out = await probe(
      forge,
      `const r = await shared.end(pr, 60); return r.ok ? {} : { code: r.failure.code };`,
    );
    expect(out).toEqual({ code: "not-own" });
  });

  it("releases the caller's own marker", async () => {
    const forge = forgeWith([manualComment(60)]);
    await probe(forge, `return await shared.release(pr, 60);`);
    expect(forge.comments()).toHaveLength(0);
  });
});

/** A person's marker comment written by the caller itself. */
function manualComment(id: number) {
  return forgeComment(id, manualMarker(false, POST), "drive-bot");
}
