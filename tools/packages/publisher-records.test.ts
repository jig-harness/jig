// Scope: publication records discovered by the owner's dispatcher commands.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import { publisherScratch } from "./publisher-fixture.ts";

test("a damaged publication is named while other results can be approved", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  host.onWait(() => host.stop.abort());
  expect(await host.start().publish(request)).toBeUndefined();
  const { id } = JSON.parse(host.cli("proposals").stdout);
  const records = openPublications(join(host.state, "publisher"));
  const healthy = records.of("hub", request.claim);
  const first = healthy.prepared();
  assert(first);
  const { id: _id, version: _version, ...content } = first;
  for (const name of ["prepared", "ended", "approval", "waiting"]) {
    const workId = `issue:damaged-${name}`;
    const broken = records.of("hub", { ...request.claim, workId });
    broken.prepare({ ...content, workId });
    writeFileSync(join(broken.folder, `${name}.json`), "{");
  }

  const missing = records.of("hub", {
    ...request.claim,
    workId: "issue:missing-prepared",
  });
  const lost = missing.prepare({
    ...content,
    workId: "issue:missing-prepared",
  });
  missing.propose(lost.id);
  const missingPath = join(missing.folder, "prepared.json");
  rmSync(missingPath);

  const firstWrite = records.of("hub", {
    ...request.claim,
    workId: "issue:first-write",
  });
  mkdirSync(firstWrite.folder);
  writeFileSync(join(firstWrite.folder, "prepared.123.next"), "{");

  const listed = host.cli("proposals");
  expectSpawnExit(listed, 0);
  expect(JSON.parse(listed.stdout)).toMatchObject({ id, approved: false });
  expect(listed.stderr).toContain(missingPath);
  expect(listed.stderr).not.toContain(firstWrite.folder);
  for (const name of ["prepared", "ended", "approval", "waiting"]) {
    const broken = records.of("hub", {
      ...request.claim,
      workId: `issue:damaged-${name}`,
    });
    expect(listed.stderr).toContain(join(broken.folder, `${name}.json`));
  }
  const approval = host.cli("approve", id);
  expectSpawnExit(approval, 0);
  expect(approval.stderr).toContain(missingPath);
  expect(healthy.approved(id)).toBe(true);
});
