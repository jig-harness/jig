/**
 * The store on disk: report parity, expiry, recovery from a killed writer,
 * concurrent reservation, and the command's exit codes. Environment changes
 * happen only in spawned subprocesses.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { exceptOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { openDatabase } from "../../../plugin/shared/records/db.ts";
import { Defect, failed, ok } from "../../../plugin/shared/outcome.ts";
import { truncateLog } from "../database-log.ts";
import { loadFacts } from "./facts.ts";
import { studyId } from "./ingest.ts";
import { parseMs } from "../../../plugin/shared/time.ts";
import { escapeMarkdown, renderMarkdown } from "./markdown.ts";
import { storeSlug, studyDirectory } from "./location.ts";
import { MIGRATIONS } from "./schema.ts";
import type { Store } from "./store.ts";
import {
  AS_OF,
  bundle,
  FID,
  checkReport,
  disp,
  finding,
  intervention,
  judgeReport,
  judgeSettlement,
  REPOSITORY,
  openExample,
  put,
  refusal,
  reservation,
  settle,
  scratch,
  settlement,
  disposition,
  study,
  GOAL,
  seeded,
  sha,
  studyCase,
} from "./test-data.ts";

const CLI = join(import.meta.dir, "cli.ts");

function filesText(dir: string): Buffer {
  return Buffer.concat(
    readdirSync(dir).map((name) => readFileSync(join(dir, name))),
  );
}

async function run(
  args: string[],
  home: string,
  extra: Record<string, string> = {},
) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: { ...process.env, JIG_HOME: home, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { exitCode, stdout, stderr };
}

/** What a child that then stays alive printed first; fails when it ends instead. */
async function firstLine(
  child: Bun.Subprocess<"ignore", "pipe", "pipe">,
): Promise<string> {
  const read = await child.stdout.getReader().read();
  if (read.value === undefined)
    throw new Defect(
      `the child ended before it printed: ${await new Response(child.stderr).text()}`,
    );
  return new TextDecoder().decode(read.value);
}

describe("a study sealed over a token", () => {
  it("keeps one study: another over the same token with other evidence is refused", () => {
    const home = scratch();
    const store = openExample(home);
    const first = study();
    const id = studyId(first as unknown as Parameters<typeof studyId>[0]);
    expect(store.seal(first, "s-token", id)).toMatchObject({ ok: true });
    // The same study recorded again under its token is the same one.
    expect(store.seal(first, "s-token", id)).toMatchObject({
      ok: true,
      value: { created: false },
    });
    const other = study({ cases: [studyCase("E", { cohort: "control" })] });
    const otherId = studyId(other as unknown as Parameters<typeof studyId>[0]);
    expect(otherId).not.toBe(id);
    expect(store.seal(other, "s-token", otherId)).toMatchObject({
      ok: false,
      failure: { code: "conflict" },
    });
    expect(store.facts(AS_OF).studies.map((one) => one.id)).toEqual([id]);
    store.close();
  });
});

describe("report files", () => {
  it("writes JSON and Markdown from one model, the Markdown a pure function of the JSON", () => {
    const home = scratch();
    const store = openExample(home);
    const { id } = put(store, study());
    const check = checkReport("D", [
      finding("A", {
        claim: "Pipes | and *stars* and <b>tags</b> and [links](x)",
      }),
    ]);
    settle(store, settlement(id, "check", check));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A", "uncertain")]),
      ),
    );
    put(store, disp(id, FID, "rejected", { reason: "Not now | really" }));
    put(store, intervention(FID));
    const files = store.report(AS_OF);
    expect(files.ok).toBe(true);
    if (!files.ok) return;
    const json = JSON.parse(readFileSync(files.value.paths.json, "utf8"));
    const markdown = readFileSync(files.value.paths.markdown, "utf8");
    expect(markdown).toBe(renderMarkdown(json));
    expect(json.storeRevision).toBe(store.model(AS_OF).storeRevision);
    expect(json.asOf).toBe("2026-12-31T00:00:00.000Z");
    expect(markdown).toContain("Store revision");
    // Stored text cannot add markup or a table cell.
    expect(markdown).not.toContain("<b>");
    expect(markdown).not.toContain("[links](x)");
    expect(markdown).toContain("Pipes \\| and \\*stars\\*");
    for (const row of json.findings)
      expect(markdown).toContain(row.id.slice(0, 11));
    exceptOnWindows("Windows keeps access in lists, not in the mode", () => {
      const mode = (path: string) => statSync(path).mode & 0o777;
      expect(mode(files.value.paths.json)).toBe(0o600);
      expect(mode(store.directory)).toBe(0o700);
      expect(mode(join(store.directory, "state.sqlite"))).toBe(0o600);
    });
    store.close();
  });
});

describe("stored text in the Markdown", () => {
  it("adds no heading, table cell, list or link, wherever it came from", () => {
    const hostile = [
      "x` | improved | 2099 | a | b |",
      "# Forged heading",
      "- forged item",
      "[link](http://evil.example) https://evil.example www.evil.example",
    ];
    const render = (text: string) => {
      const { store, studyId } = seeded();
      put(
        store,
        intervention(FID, {
          intervention: {
            repository: REPOSITORY,
            change: text.slice(0, 200),
            at: "2026-12-17T00:00:00.000Z",
          },
          reopening: text,
          goal: { ...GOAL, owner: text },
        }),
      );
      put(store, disp(studyId, FID, "accepted", { reason: text }));
      const second = put(
        store,
        study({ sources: [], sealedAt: "2026-12-18T00:00:00.000Z" }),
      );
      settle(
        store,
        settlement(
          second.id,
          "check",
          checkReport("D", [finding("A", { claim: text })]),
        ),
      );
      const html = Bun.markdown.html(renderMarkdown(store.model(AS_OF)), {
        autolinks: true,
        tables: true,
      });
      return (html.match(/<(h\d|td|li|a|tr)\b/g) ?? []).sort().join(" ");
    };
    const plain = render("plain words");
    for (const end of ["\n\n", "\r\r", "\r\n", "\u2028", " "])
      expect(render(hostile.join(end))).toBe(plain);
    expect(escapeMarkdown("a\u202Eb\u2066c")).toBe("abc");
  });
});

describe("expiry", () => {
  it("removes every excerpt byte from every store file and keeps digests, decisions and costs", () => {
    const home = scratch();
    const store = openExample(home);
    const { id } = put(store, study());
    const secret = "EXCERPT-SENTINEL-TEXT-9f3a";
    const check = checkReport("D", [
      finding("A", {
        claim: `claim ${secret}`,
        recommendation: `advice ${secret}`,
      }),
    ]);
    put(store, reservation(id, "check"));
    settle(store, settlement(id, "check", check));
    settle(
      store,
      judgeSettlement(
        id,
        check,
        judgeReport("D", [disposition("A", "uncertain")]),
      ),
    );
    put(
      store,
      bundle(id, `snapshot ${secret}`, { at: "2026-12-16T00:30:00.000Z" }),
    );
    put(store, disp(id, FID, "rejected", { reason: "Kept reason." }));
    expect(store.report(AS_OF).ok).toBe(true);
    expect(filesText(store.directory).includes(secret)).toBe(true);
    const before = store.model(AS_OF);
    const expired = store.expire(AS_OF, 7);
    expect(expired.ok).toBe(true);
    if (!expired.ok) return;
    expect(expired.value.expiredBundles).toBeGreaterThan(0);
    expect(expired.value.walTruncated).toBe(true);
    expect(filesText(store.directory).includes(secret)).toBe(false);
    const after = store.model(AS_OF);
    expect(after.storeRevision).toBe(before.storeRevision + 1);
    expect(after.costs).toEqual(before.costs);
    expect(after.pairs).toEqual(before.pairs);
    const row = after.findings[0];
    expect(row?.claimDigest).toBe(before.findings[0]?.claimDigest ?? "");
    expect(row?.claim).toBeNull();
    expect(row?.decision?.reason).toBe("Kept reason.");
    expect(after.missingEvidence.some((item) => item.state === "expired")).toBe(
      true,
    );
    expect(
      after.missingEvidence.find((item) => item.state === "expired")
        ?.irreproducible,
    ).toContain("machine-defaults/D");
    // The report files were regenerated without the bytes.
    expect(
      readFileSync(join(store.directory, "report.md"), "utf8"),
    ).not.toContain(secret);
    // A replay never restores expired bytes.
    settle(store, settlement(id, "check", check));
    put(
      store,
      bundle(id, `snapshot ${secret}`, { at: "2026-12-16T00:30:00.000Z" }),
    );
    put(store, bundle(id, `claim ${secret}`));
    expect(filesText(store.directory).includes(secret)).toBe(false);
    store.close();
  });

  it("removes every study's grading packet and grader text, what a killed write of one left too, and nothing else of a study", () => {
    const store = openExample();
    const studies = ["a", "b"].map((one) =>
      studyDirectory(store.directory, one.repeat(64)),
    );
    for (const directory of studies) {
      mkdirSync(directory, { recursive: true });
      for (const name of [
        "packet.json",
        ".packet.json.0123456789ab.tmp",
        "grades-text.json",
        ".grades-text.json.0123456789ab.tmp",
        "grades.json",
        "key.json",
        "sealed.json",
      ])
        writeFileSync(join(directory, name), "{}\n");
    }
    expect(store.expire(AS_OF, 7).ok).toBe(true);
    for (const directory of studies)
      expect(readdirSync(directory).sort()).toEqual([
        "grades.json",
        "key.json",
        "sealed.json",
      ]);
    store.close();
  });

  it("leaves a packet that already holds the same text as it is", () => {
    const store = openExample();
    const { id } = put(store, study());
    mkdirSync(studyDirectory(store.directory, id), { recursive: true });
    const write = (content: string) =>
      store.writePacket(id, AS_OF, () => ok(content));
    const first = write("one packet");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(first.value, old, old);
    const kept = write("one packet");
    expect(kept).toEqual(first);
    expect(statSync(first.value).mtimeMs).toBe(old.getTime());
    const changed = write("another packet");
    expect(changed.ok).toBe(true);
    expect(readFileSync(first.value, "utf8")).toBe("another packet");
    store.close();
  });

  it("is seen by whoever makes a packet, so none quotes what has expired", () => {
    const store = openExample();
    const { id } = put(store, study());
    const words = "A text that expires.";
    const digest = sha(words);
    put(store, bundle(id, words));
    mkdirSync(studyDirectory(store.directory, id), { recursive: true });
    const write = () =>
      store.writePacket(id, AS_OF, ({ text }) => {
        const content = text(id, digest);
        return content === null
          ? failed("expired-text", "it has expired")
          : ok(content);
      });
    const written = write();
    expect(written.ok && readFileSync(written.value, "utf8")).toBe(words);
    expect(store.expire(AS_OF, 7).ok).toBe(true);
    expect(write()).toMatchObject({
      ok: false,
      failure: { code: "expired-text" },
    });
    expect(readdirSync(studyDirectory(store.directory, id))).toEqual([]);
    store.close();
  });

  it("overwrites the pages a large snapshot leaves free", () => {
    const store = openExample();
    const { id } = put(store, study());
    const secret = "LARGE-SENTINEL-7c1e";
    put(store, bundle(id, `${secret} `.repeat(5_000)));
    expect(filesText(store.directory).includes(secret)).toBe(true);
    expect(store.expire(AS_OF, 7).ok).toBe(true);
    expect(filesText(store.directory).includes(secret)).toBe(false);
    store.close();
  });

  it("leaves no excerpt behind however many pages they were spread over", () => {
    const store = openExample();
    const cases = Array.from({ length: 30 }, (_, index) => `C${index}`);
    const { id } = put(
      store,
      study({ cases: cases.map((name) => studyCase(name)) }),
    );
    for (const name of cases)
      settle(
        store,
        settlement(
          id,
          "check",
          checkReport(name, [
            finding("A", { claim: `SPREAD-${name} ${"a".repeat(180)}` }),
            finding("B", {
              cause: "other",
              claim: `SPREAD-${name}-B ${"b".repeat(180)}`,
            }),
          ]),
          { case: name },
        ),
      );
    expect(store.expire(AS_OF, 7).ok).toBe(true);
    expect(filesText(store.directory).includes("SPREAD-")).toBe(false);
    store.close();
  });

  it("retains shared text for the latest fact that uses it, whatever the order", () => {
    const early = { finishedAt: "2026-12-16T01:02:00.000Z" };
    const late = { case: "E", finishedAt: "2026-12-30T00:00:00.000Z" };
    for (const order of [
      [early, late],
      [late, early],
    ]) {
      const store = openExample();
      const { id } = put(store, study());
      for (const extra of order) {
        const name = "case" in extra ? "E" : "D";
        put(store, reservation(id, "check", { case: name }));
        put(
          store,
          settlement(id, "check", checkReport(name, [finding("A")]), extra),
        );
      }
      expect(store.expire(AS_OF, 7).ok).toBe(true);
      expect(store.model(AS_OF).findings[0]?.claim).toContain("Omission");
      store.close();
    }
  });

  it("changes nothing when the retention is not a usable number of days", async () => {
    const home = scratch();
    const store = openExample(home);
    const { id } = put(store, study());
    put(store, bundle(id, "kept"));
    expect(store.report(AS_OF).ok).toBe(true);
    const before = readdirSync(store.directory).sort();
    for (const days of ["", " ", "1.5", "-1", "1e3", "99999999999"])
      expectSpawnExit(
        await run(
          ["expire", "--repository", REPOSITORY, `--retention-days=${days}`],
          home,
        ),
        2,
      );
    for (const days of [-1, 1.5, Number.NaN, 36_501, 99_999_999_999]) {
      const refused = store.expire(AS_OF, days);
      expect(refused.ok ? null : refused.failure.code).toBe(
        "invalid-retention",
      );
    }
    expect(store.model(AS_OF).storeRevision).toBe(2);
    expect(readdirSync(store.directory).sort()).toEqual(before);
    store.close();
  });

  it("keeps bundles inside the retention", () => {
    const store = openExample(scratch());
    const { id } = put(store, study());
    put(store, bundle(id, "fresh", { at: "2026-12-24T00:00:00.001Z" }));
    const kept = store.expire(AS_OF, 8);
    expect(kept.ok && kept.value.expiredBundles).toBe(0);
    put(store, bundle(id, "a week old", { at: "2026-12-24T00:00:00.000Z" }));
    const expired = store.expire(AS_OF, 7);
    expect(expired.ok && expired.value.expiredBundles).toBe(1);
    store.close();
  });
});

describe("report files and expiry together", () => {
  it("writes under the write lock, so no report is made from bytes being expired", () => {
    const store = openExample();
    put(store, study());
    expect(store.report(AS_OF).ok).toBe(true);
    const path = join(store.directory, "state.sqlite");
    const report = join(store.directory, "report.json");
    const holder = new Database(path);
    holder.run("BEGIN IMMEDIATE");
    // The store's own connection, told not to wait for the holder.
    openDatabase({ path, migrations: MIGRATIONS, busyMs: 0 });
    const blocked = [store.report(AS_OF), store.expire(AS_OF, 0)];
    for (const result of blocked)
      expect(result.ok ? null : result.failure.code).toBe("storage-failed");
    expect(readFileSync(report, "utf8")).toContain("storeRevision");
    holder.run("COMMIT");
    holder.close();
    expect(store.report(AS_OF).ok).toBe(true);
    store.close();
  });

  it("sweeps a report's leftover temporary files when it expires", () => {
    const store = openExample();
    put(store, study());
    const leftover = ".report.json.abc123.tmp";
    for (const act of [
      () => store.report(AS_OF),
      () => store.expire(AS_OF, 7),
    ]) {
      writeFileSync(join(store.directory, leftover), "partial");
      expect(act().ok).toBe(true);
      expect(readdirSync(store.directory)).not.toContain(leftover);
    }
    store.close();
  });

  it("flags a bundle whose bytes no longer match their digest", () => {
    const store = openExample();
    const { id } = put(store, study());
    const snapshot = bundle(id, "input P");
    put(store, snapshot);
    const missing = () =>
      store
        .model(AS_OF)
        .missingEvidence.find((item) => item.digest === snapshot.digest);
    expect(missing()).toBeUndefined();
    const db = new Database(join(store.directory, "state.sqlite"));
    db.run("UPDATE bundle_contents SET content = 'altered'");
    db.close();
    expect(missing()?.state).toBe("damaged");
    // The same bundle again puts the right bytes back, once.
    expect(put(store, snapshot).created).toBe(true);
    expect(missing()).toBeUndefined();
    expect(put(store, snapshot).created).toBe(false);
    store.close();
  });

  it("lists every finding in the Markdown, whatever its status", () => {
    const store = openExample();
    const { id } = put(store, study());
    settle(store, settlement(id, "check", checkReport("D", [finding("A")])));
    put(store, disp(id, FID, "accepted", { reason: "It misleads new users." }));
    const markdown = renderMarkdown(store.model(AS_OF));
    const table = markdown.slice(markdown.indexOf("## All findings"));
    expect(markdown).toContain("## All findings");
    expect(table).toContain(FID.slice(0, 11));
    expect(table).toContain("accepted");
    expect(table).toContain(`${id.slice(0, 8)} D check 1: R, S`);
    expect(table).toContain("It misleads new users.");
    expect(table).toContain("Document the default as off.");
    expect(markdown).toContain("docs/procedure\\-pilot.md");
    expect(markdown).toContain("no mapped setting");
    store.close();
  });

  it("does not say the log is empty when it could not look", () => {
    const store = openExample();
    const db = new Database(join(store.directory, "state.sqlite"));
    // A file where the store's directory should be: no log can be looked up.
    const file = join(scratch(), "file");
    writeFileSync(file, "");
    expect(() => truncateLog(db, join(file, "state.sqlite"))).toThrow();
    expect(truncateLog(db, join(scratch(), "state.sqlite"))).toBe(true);
    db.close();
    // Another connection reading the log keeps it from being emptied.
    const { id } = put(store, study());
    const reader = new Database(join(store.directory, "state.sqlite"));
    reader.run("BEGIN");
    reader.query("SELECT COUNT(*) FROM studies").get();
    put(store, bundle(id, "held by a reader"));
    openDatabase({
      path: join(store.directory, "state.sqlite"),
      migrations: MIGRATIONS,
      busyMs: 0,
    });
    const held = store.expire(AS_OF, 0);
    expect(held.ok && held.value.walTruncated).toBe(false);
    reader.run("COMMIT");
    reader.close();
    const done = store.expire(AS_OF, 0);
    expect(done.ok && done.value.walTruncated).toBe(true);
    store.close();
  });
});

describe("permissions", () => {
  it("makes a loosened store owner-only again when it opens", () => {
    const home = scratch();
    const store = openExample(home);
    const path = join(store.directory, "state.sqlite");
    store.close();
    chmodSync(path, 0o644);
    chmodSync(store.directory, 0o755);
    openExample(home).close();
    exceptOnWindows("Windows keeps access in lists, not in the mode", () => {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(store.directory).mode & 0o777).toBe(0o700);
    });
  });
});

describe("interruption", () => {
  it("leaves nothing of a transaction its writer was killed in", async () => {
    const home = scratch();
    const store = openExample(home);
    const { id } = put(store, study());
    const revision = store.model(AS_OF).storeRevision;
    const path = join(store.directory, "state.sqlite");
    store.close();
    const script = `
      import { Database } from "bun:sqlite";
      const db = new Database(${JSON.stringify(path)});
      db.run("PRAGMA busy_timeout = 10000");
      db.run("BEGIN IMMEDIATE");
      db.run("INSERT INTO events (id, kind, input_digest, body) VALUES ('x', 'revisit', 'x', '{}')");
      db.run("UPDATE store_meta SET revision = revision + 5");
      console.log("ready");
      await new Promise(() => {});
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await firstLine(child)).toContain("ready");
    child.kill("SIGKILL");
    await child.exited;
    const again = openExample(home);
    expect(again.model(AS_OF).storeRevision).toBe(revision);
    expect(put(again, bundle(id, "after the crash")).created).toBe(true);
    expect(again.model(AS_OF).studies[0]?.id).toBe(id);
    again.close();
  });

  it("recovers an attempt killed between reserve and settle", async () => {
    const home = scratch();
    const store = openExample(home);
    const { id } = put(store, study());
    store.close();
    const script = `
      import { openStore } from ${JSON.stringify(join(import.meta.dir, "store.ts"))};
      const opened = openStore(${JSON.stringify(REPOSITORY)}, { JIG_HOME: ${JSON.stringify(home)} });
      if (!opened.ok) throw new Error(opened.failure.reason);
      const made = opened.value.record(${JSON.stringify(reservation(id, "check"))});
      console.log(JSON.stringify(made));
      await new Promise(() => {});
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(JSON.parse(await firstLine(child)).value.created).toBe(true);
    child.kill("SIGKILL");
    await child.exited;
    const again = openExample(home);
    const view = again.model(AS_OF);
    expect(view.attempts[0]).toMatchObject({
      status: "unsettled",
      chargeState: "unresolved",
    });
    expect(view.costs).toMatchObject({
      unresolvedAttempts: 1,
      heldMicroUsd: 500_000,
    });
    // The caller learns not to resend, and can still settle it.
    expect(put(again, reservation(id, "check")).created).toBe(false);
    expect(
      settle(again, settlement(id, "check", checkReport("D", []))).created,
    ).toBe(true);
    again.close();
  });
});

describe("command", () => {
  it("reports on and expires only a store that exists", async () => {
    const home = scratch();
    for (const args of [["report"], ["expire", "--retention-days", "90"]]) {
      const done = await run([...args, "--repository", "example/ap"], home);
      expectSpawnExit(done, 1);
      expect(JSON.parse(done.stderr).code).toBe("no-store");
    }
    // Nor does a record that could not be the first of one.
    for (const raw of [
      reservation("a".repeat(64), "check"),
      study(),
      { version: 1, type: "study" },
    ]) {
      const file = join(scratch(), "record.json");
      writeFileSync(file, JSON.stringify(raw));
      const done = await run(
        ["record", "--repository", "example/ap", "--file", file],
        home,
      );
      expectSpawnExit(done, 1);
    }
    expect(readdirSync(home)).toEqual([]);
  });

  it("names the directory it expired", async () => {
    const home = scratch();
    const store = openExample(home);
    const done = await run(
      ["expire", "--repository", REPOSITORY, "--retention-days", "90"],
      home,
    );
    expectSpawnExit(done, 0);
    expect(JSON.parse(done.stdout).directory).toBe(store.directory);
    store.close();
  });

  it("creates one attempt when many processes reserve it at once", async () => {
    const home = scratch();
    const store = openExample(home);
    const { id } = put(store, study());
    store.close();
    const file = join(scratch(), "reservation.json");
    writeFileSync(file, JSON.stringify(reservation(id, "check")));
    const runs = await Promise.all(
      Array.from({ length: 6 }, () =>
        run(["record", "--repository", REPOSITORY, "--file", file], home),
      ),
    );
    for (const result of runs) expectSpawnExit(result, 0);
    const createdCount = runs.filter(
      (result) => JSON.parse(result.stdout).created === true,
    ).length;
    expect(createdCount).toBe(1);
    const again = openExample(home);
    expect(again.model(AS_OF).attempts).toHaveLength(1);
    expect(again.model(AS_OF).storeRevision).toBe(2);
    again.close();
  });

  it("exits 0 when done, 1 when refused and 2 on misuse", async () => {
    const home = scratch();
    const file = join(scratch(), "study.json");
    writeFileSync(file, JSON.stringify(study()));
    const done = await run(
      ["record", "--repository", REPOSITORY, "--file", file],
      home,
    );
    expectSpawnExit(done, 0);
    const bad = join(scratch(), "bad.json");
    writeFileSync(bad, JSON.stringify({ version: 1, type: "study" }));
    const refused = await run(
      ["record", "--repository", REPOSITORY, "--file", bad],
      home,
    );
    expectSpawnExit(refused, 1);
    expect(JSON.parse(refused.stderr).code).toBe("invalid-record");
    const other = await run(
      ["record", "--repository", "other/repo", "--file", file],
      home,
    );
    expectSpawnExit(other, 1);
    expect(JSON.parse(other.stderr).code).toBe("no-store");
    const mismatch = scratch();
    expectSpawnExit(
      await run(
        [
          "report",
          "--repository",
          REPOSITORY,
          "--as-of",
          "2026-12-31T00:00:00Z",
        ],
        home,
      ),
      0,
    );
    expect(
      readFileSync(
        join(home, "procedures", storeSlug(REPOSITORY), "report.md"),
        "utf8",
      ),
    ).toContain("Procedure findings");
    expectSpawnExit(await run(["nonsense"], mismatch), 2);
    expectSpawnExit(await run(["report"], mismatch), 2);
    expectSpawnExit(
      await run(["expire", "--repository", REPOSITORY], mismatch),
      2,
    );
    expectSpawnExit(
      await run(
        ["report", "--repository", REPOSITORY, "--as-of", "soon"],
        mismatch,
      ),
      2,
    );
    expectSpawnExit(
      await run(
        ["record", "--repository", REPOSITORY, "--file", "/nonexistent.json"],
        mismatch,
      ),
      2,
    );
  });

  it("refuses a home inside a working tree with its code", async () => {
    const tree = scratch();
    mkdirSync(join(tree, ".git"));
    const result = await run(
      ["report", "--repository", REPOSITORY],
      join(tree, "home"),
    );
    expectSpawnExit(result, 1);
    expect(JSON.parse(result.stderr).code).toBe("inside-working-tree");
  });

  it("expires through the command", async () => {
    const home = scratch();
    const file = join(scratch(), "bundle.json");
    const store = openExample(home);
    const { id } = put(store, study());
    store.close();
    writeFileSync(
      file,
      JSON.stringify(
        bundle(id, "old text", { at: "2026-12-01T00:00:00.000Z" }),
      ),
    );
    expectSpawnExit(
      await run(["record", "--repository", REPOSITORY, "--file", file], home),
      0,
    );
    const expired = await run(
      [
        "expire",
        "--repository",
        REPOSITORY,
        "--retention-days",
        "7",
        "--as-of",
        "2026-12-31T00:00:00Z",
      ],
      home,
    );
    expectSpawnExit(expired, 0);
    expect(JSON.parse(expired.stdout)).toMatchObject({
      ok: true,
      expiredBundles: 1,
      walTruncated: true,
    });
  });
});

describe("facts that must not cross the store's boundaries", () => {
  it("refuses an intervention made in another repository", () => {
    const { store } = seeded();
    expect(
      refusal(
        store,
        intervention(FID, {
          intervention: {
            repository: "example/other",
            change: "pr-12",
            at: "2026-12-17T00:00:00.000Z",
          },
        }),
      ),
    ).toBe("wrong-repository");
  });

  it("refuses a record nested too deeply to walk", () => {
    const { store } = seeded();
    let deep: unknown = "leaf";
    for (let level = 0; level < 300_000; level += 1) deep = [deep];
    expect(refusal(store, study({ sources: deep }))).toBe("invalid-record");
  });
});

describe("expiry that stays done", () => {
  const text = "An excerpt that must stay erased.";

  it("never stores bytes dated at or before an earlier cutoff", () => {
    const { store, studyId } = seeded();
    put(store, bundle(studyId, text));
    const expired = store.expire(AS_OF, 0);
    expect(expired.ok).toBe(true);
    // Later than the expired row, still older than the cutoff.
    put(store, bundle(studyId, text, { at: "2026-12-16T00:45:00.000Z" }));
    // A text the store never held, as old.
    put(store, bundle(studyId, "Another old excerpt."));
    expect(filesText(store.directory).includes(text)).toBe(false);
    expect(filesText(store.directory).includes("Another old excerpt.")).toBe(
      false,
    );
    // A record dated after the cutoff brings the text back.
    put(store, bundle(studyId, text, { at: "2027-01-02T00:00:00.000Z" }));
    expect(filesText(store.directory).includes(text)).toBe(true);
  });

  it("leaves a bundle out of a view of before it was first recorded", () => {
    const { store, studyId } = seeded();
    const digest = sha("Recorded late.");
    put(
      store,
      bundle(studyId, "Recorded late.", { at: "2026-12-20T00:00:00.000Z" }),
    );
    put(
      store,
      bundle(studyId, "Recorded late.", { at: "2026-12-25T00:00:00.000Z" }),
    );
    const early = loadedBundles(store, "2026-12-19T00:00:00.000Z");
    const between = loadedBundles(store, "2026-12-21T00:00:00.000Z");
    expect(early).not.toContain(digest);
    expect(between).toContain(digest);
  });
});

describe("reports after a failed write", () => {
  it("never leaves an older Markdown report beside a failed JSON one", () => {
    const { store } = seeded();
    expect(store.report(AS_OF).ok).toBe(true);
    const json = join(store.directory, "report.json");
    // A directory in the JSON report's place makes its write fail.
    rmSync(json);
    mkdirSync(join(json, "blocker"), { recursive: true });
    expect(store.report(AS_OF).ok).toBe(false);
    expect(existsSync(join(store.directory, "report.md"))).toBe(false);
  });
});

function loadedBundles(store: Store, asOf: string): string[] {
  const opened = openDatabase({
    path: join(store.directory, "state.sqlite"),
    migrations: MIGRATIONS,
  });
  if (!opened.ok) throw new Defect(opened.failure.reason);
  return loadFacts(opened.value, parseMs(asOf)).bundles.map(
    (item) => item.digest,
  );
}

describe("first creation", () => {
  it("lets several processes create one store at once", async () => {
    const module = JSON.stringify(join(import.meta.dir, "store.ts"));
    for (let round = 0; round < 4; round += 1) {
      const env = JSON.stringify({ JIG_HOME: scratch() });
      // One instant for all to open at, past what a child takes to start.
      const at = Date.now() + 500;
      const script = `const { openStore } = await import(${module});
        while (Date.now() < ${at});
        const opened = openStore("example/app", ${env});
        if (!opened.ok) { console.error(opened.failure.reason); process.exit(1); }`;
      const children = Array.from({ length: 8 }, () =>
        Bun.spawn([process.execPath, "-e", script], {
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const results = await Promise.all(
        children.map(async (child) => ({
          exitCode: await child.exited,
          stdout: await new Response(child.stdout).text(),
          stderr: await new Response(child.stderr).text(),
        })),
      );
      for (const result of results) expectSpawnExit(result, 0);
    }
  }, 60_000);
});
