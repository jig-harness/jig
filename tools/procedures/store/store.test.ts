/**
 * The store on disk: report parity, expiry, recovery from a killed writer,
 * concurrent reservation, and the command's exit codes. Environment changes
 * happen only in spawned subprocesses.
 */
import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { exceptOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { openDatabase } from "../../../plugin/shared/records/db.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { truncateLog } from "./expiry.ts";
import { escapeMarkdown, renderMarkdown } from "./markdown.ts";
import { storeSlug } from "./location.ts";
import { MIGRATIONS } from "./schema.ts";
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
  reservation,
  settle,
  scratch,
  settlement,
  disposition,
  study,
  GOAL,
  seeded,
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
    const kept = store.expire(AS_OF, 7);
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
    db.run("UPDATE bundles SET content = 'altered'");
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
    expect(() => truncateLog(db, file)).toThrow();
    expect(truncateLog(db, scratch())).toBe(true);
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
