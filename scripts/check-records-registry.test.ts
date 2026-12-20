import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readRegularFile, repoFiles } from "../lib/files.ts";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import type {
  NotARecord,
  RecordKind,
} from "../plugin/shared/records/registry.ts";
import {
  findings,
  inScope,
  namedIn,
  opensWithMarker,
  STATE_LIBRARY,
} from "./check-records-registry.ts";
import { mayContainSqlTable } from "./records-sql.ts";

const root = join(import.meta.dir, "..");

/** A template literal's splice of `name`, as source text. */
const splice = (name: string): string => ["$", "{", name, "}"].join("");
const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

/** A scratch repository holding `files`, outside any git work tree. */
function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "records-registry-"));
  temporary.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function gate(cwdRoot: string, arg?: string) {
  return Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "check-records-registry.ts"),
      ...(arg === undefined ? [] : [arg]),
    ],
    { cwd: cwdRoot, stdout: "pipe", stderr: "pipe" },
  );
}

describe("scope", () => {
  test("plugin and moved harness code, excluding tests, fixtures and vendored code", () => {
    expect(inScope("plugin/shared/records/writer.ts")).toBe(true);
    expect(inScope("plugin/shared/vendor/js-yaml.mjs")).toBe(false);
    expect(inScope("plugin/shared/records/__tests__/writer.test.ts")).toBe(
      false,
    );
    expect(inScope("plugin/skills/x/fixtures/a.ts")).toBe(false);
    expect(inScope("plugin/skills/drive-pr/SKILL.md")).toBe(false);
    expect(inScope("packages/harness/src/skills/reflect/store.ts")).toBe(true);
    expect(inScope("packages/harness/src/shared/conflicts/snapshot.ts")).toBe(
      true,
    );
    expect(inScope("packages/harness/src/plugin-tools/harness.ts")).toBe(true);
    expect(inScope("packages/harness/src/gc/receipts.ts")).toBe(false);
    expect(inScope("scripts/check-records-registry.ts")).toBe(false);
  });
});

describe("what the code names", () => {
  const texts = (path: string, text: string) =>
    namedIn(path, text).map((n) => `${n.what} ${n.line} ${n.text}`);

  test("a marker in a string, a template and a regular expression", () => {
    expect(
      texts(
        "plugin/a.ts",
        [
          'const A = "<!-- one-marker -->";',
          `const B = \`<!-- two-marker: ${splice("x")} -->\`;`,
          "const C = /<!--\\s*three-marker:\\s*(\\d+)/;",
          "const D = new RegExp(`<!--\\\\s*four-marker\\\\s*-->`);",
        ].join("\n"),
      ),
    ).toEqual([
      'marker 1 one-marker -->";',
      `marker 2 two-marker: ${splice("x")} -->\`;`,
      "marker 3 three-marker:\\s*(\\d+)/;",
      "marker 4 four-marker\\\\s*-->`);",
    ]);
  });

  test("a spliced name read through the file's string constant, and nothing assembled any other way", () => {
    expect(
      texts(
        "plugin/a.ts",
        [
          'const DATA = "spliced-data";',
          `lines.push(\`<!-- ${splice("DATA")}\`);`,
          `lines.push(\`<!-- ${splice("other")}\`);`,
          `const re = \`<!--\\\\s*${splice('SHA.replace(/x/, "")')}\`;`,
        ].join("\n"),
      ),
    ).toEqual(["marker 2 spliced-data`);"]);
  });

  test("no marker on a comment line, nor `<!--` with no name after it", () => {
    expect(
      texts(
        "plugin/a.ts",
        [
          "/*\n * <!-- in-a-doc-comment -->\n */",
          "// <!-- in-a-line-comment -->",
          'if (body.includes("<!--")) return;',
          "const strip = /<!--[\\s\\S]*?-->/g;",
          'const end = "<!-- /closing-marker -->";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("a state family only in the drive's state library, and a table anywhere", () => {
    const pattern =
      'const patterns = [{ re: /^x$/, key: "pr", family: "new-family" }];';
    expect(texts("plugin/a.ts", pattern)).toEqual([]);
    expect(texts(`${STATE_LIBRARY}patterns.ts`, pattern)).toEqual([
      "family 1 new-family",
    ]);
    expect(
      texts(
        "plugin/db.ts",
        'const sql = "CREATE TABLE IF NOT EXISTS board_seen (";',
      ),
    ).toEqual(["table 1 board_seen"]);
  });

  test("a Drizzle table declaration names its table; one it cannot read is a finding", () => {
    expect(
      texts(
        "plugin/storage/schema.ts",
        [
          'export const reads = sqliteTable("in_flight_reads", {});',
          "export const leases = sqliteTable(",
          '  "job_leases",',
          "  {},",
          ");",
          '// sqliteTable("in_a_comment", {})',
        ].join("\n"),
      ),
    ).toEqual(["table 1 in_flight_reads", "table 2 job_leases"]);
    // Text in a string, a template or a trailing comment declares nothing.
    expect(
      texts(
        "plugin/storage/schema.ts",
        [
          "const example = 'sqliteTable(\"job_leases\", {})';",
          'const note = `sqliteTable("in_flight_reads", {})`; // sqliteTable("x", {})',
          'export const t = d.sqliteTable("real_rows", {});',
        ].join("\n"),
      ),
    ).toEqual(["table 3 real_rows"]);
    // A backtick name is a literal name, not an unclassified table.
    expect(
      texts(
        "plugin/storage/schema.ts",
        "export const t = sqliteTable(`in_flight_reads`, {});",
      ),
    ).toEqual(["table 1 in_flight_reads"]);
    const unread = namedIn(
      "plugin/storage/schema.ts",
      "export const t = sqliteTable(NAME, {});",
    );
    expect(unread.map((n) => n.unclassified)).toEqual([true]);
    expect(
      findings(root, unread).some((f) => f.problem.includes("cannot classify")),
    ).toBe(true);
    const unregistered = namedIn(
      "plugin/storage/schema.ts",
      'export const t = sqliteTable("unregistered_rows", {});',
    );
    expect(findings(root, unregistered).map((f) => f.problem)).toContain(
      'the table "unregistered_rows" is in no registered record kind',
    );
  });

  test("SQL spelling, whitespace and identifier quoting cannot hide a table", () => {
    for (const declaration of [
      "CREATE\nTABLE new_records (id TEXT)",
      "create table new_records (id TEXT)",
      'CREATE TABLE "new_records" (id TEXT)',
      "CREATE TABLE `new_records` (id TEXT)",
      "CREATE TABLE [new_records] (id TEXT)",
      'create\n table if\n not exists "new_records" (id TEXT)',
    ]) {
      const named = namedIn(
        "plugin/db.ts",
        `const sql = \`\n${declaration.replaceAll("`", "\\`")}\n\`;`,
      );
      expect(named).toEqual([
        { what: "table", text: "new_records", file: "plugin/db.ts", line: 2 },
      ]);
      expect(findings(root, named, [], []).map((f) => f.problem)).toEqual([
        'the table "new_records" is in no registered record kind',
      ]);
    }
  });

  test("a marker matches only where the next character cannot continue its name", () => {
    expect(opensWithMarker("drive-pr-ledger -->", "drive-pr-ledger")).toBe(
      true,
    );
    expect(
      opensWithMarker(
        `drive-pr-merge-ready: ${splice("head")}`,
        "drive-pr-merge-ready",
      ),
    ).toBe(true);
    expect(opensWithMarker("drive-pr-ledger-data", "drive-pr-ledger")).toBe(
      false,
    );
    expect(
      opensWithMarker(
        "coderabbit-ai-generated:v1 -->",
        "coderabbit-ai-generated",
      ),
    ).toBe(false);
  });

  test("SQL trivia and source escapes cannot hide declarations or change locations", () => {
    for (const declaration of [
      "CREATE /* migration */ TABLE new_records (id TEXT)",
      "CREATE TEMP /* migration */ TABLE new_records (id TEXT)",
      "CREATE-- migration\nTABLE new_records (id TEXT)",
      "CREATE\n/* migration */ TABLE new_records (id TEXT)",
      "CREATE /* migration\n * details\n */ TABLE new_records (id TEXT)",
      "CREATE/*a*/TABLE/*b*/IF/*c*/NOT/*d*/EXISTS/*e*/new_records/*f*/(id TEXT)",
      String.raw`CREATE\nTABLE new_records (id TEXT)`,
      String.raw`CREATE\tTABLE\tnew_records (id TEXT)`,
      String.raw`CREATE\x20TABLE new_records (id TEXT)`,
      String.raw`CREATE\u0020TABLE new_records (id TEXT)`,
      String.raw`CREATE\u{20}TABLE new_records (id TEXT)`,
      String.raw`CREATE TABLE \"new_records\" (id TEXT)`,
    ]) {
      const named = namedIn(
        "plugin/db.ts",
        `const before = 1;\nconst sql = \`${declaration}\`;`,
      );
      expect(named).toEqual([
        { what: "table", text: "new_records", file: "plugin/db.ts", line: 2 },
      ]);
      expect(findings(root, named, [], [])).toHaveLength(1);
    }
    expect(
      namedIn(
        "plugin/db.ts",
        `const sql = ${JSON.stringify('CREATE TABLE "a/*literal*/b" (id TEXT)')};`,
      )[0]?.text,
    ).toBe("a/*literal*/b");
    expect(
      namedIn(
        "plugin/db.ts",
        'const sql = "CREATE /* TABLE fake ( */ TABLE real (id TEXT)";',
      ).map((n) => n.text),
    ).toEqual(["real"]);
  });

  const tableNames = (source: string) =>
    namedIn("plugin/db.ts", source).map((n) => n.text);

  test("regex expression and control-flow contexts cannot hide later SQL", () => {
    for (const before of [
      `const matches = () => /'/.test("");`,
      `if (enabled) /'/.test(value);`,
      `if (check(nested(value))) /["']/g.test(value);`,
      `while (enabled) /'/.test(value);`,
      `for (; enabled;) /'/.test(value);`,
      `const ratio = total / count;`,
      `const ratio = calculate(value) / count;`,
    ]) {
      expect(
        tableNames(`${before}\ndb.run("CREATE TABLE new_records (id TEXT)");`),
      ).toEqual(["new_records"]);
    }
  });

  test("unsupported TypeScript with statements cannot certify later SQL", () => {
    expect(() =>
      tableNames(
        `with (context) /'/.test(value);\ndb.run("CREATE TABLE new_records (id TEXT)");`,
      ),
    ).toThrow("'with' statements are not allowed");
  });

  test("statement, async and member-call syntax cannot hide later SQL", () => {
    for (const before of [
      `if (enabled) {} else /'/.test(value);`,
      `do /'/.test(value); while (enabled);`,
      `await /'/.test(value);`,
      `for await (const value of values) /'/.test(value);`,
      `const ratio = obj.catch(value) / denominator;`,
      `const ratio = obj.if(value) / denominator;`,
      `const ratio = obj?.while(value) / denominator;`,
      `const ratio = (value as number) / denominator;`,
      `const ratio = function () { return 1; } / denominator;`,
    ]) {
      const named = namedIn(
        "plugin/db.ts",
        `${before} db.run("CREATE TABLE new_records (id TEXT)"); // explanation`,
      );
      expect(named.map((n) => n.text)).toEqual(["new_records"]);
      expect(findings(root, named, [], [])).toHaveLength(1);
    }
    expect(
      tableNames(`const regex = /'CREATE TABLE phantom (id TEXT)'/;`),
    ).toEqual([]);
    expect(
      tableNames(`const regex = /CREATE TABLE phantom (id TEXT)/;`),
    ).toEqual([]);
  });

  test("SQL comments before CREATE stay inside the source literal", () => {
    expect(
      tableNames(
        "const sql = `\n/* migration */ CREATE TABLE new_records (id TEXT);\n`;",
      ),
    ).toEqual(["new_records"]);
  });

  test("String.raw SQL templates preserve escapes", () => {
    expect(
      tableNames(
        String.raw`const sql = String.raw\`CREATE /* \u002a/ TABLE launches ( */ TABLE new_records (id TEXT);\`;`.replaceAll(
          "\\`",
          "`",
        ),
      ),
    ).toEqual(["new_records"]);
  });

  test("computed raw tags preserve escapes and unknown SQL tags cannot certify names", () => {
    const sql = String.raw`CREATE /* \u002a/ TABLE launches ( */ TABLE new_records (id TEXT);`;
    for (const tag of [
      'String["raw"]',
      "String['raw']",
      "String[`raw`]",
      'String["r\\u0061w"]',
    ]) {
      const source = `db.run(${tag}\`${sql}\`);`;
      expect(tableNames(source)).toEqual(["new_records"]);
      const dir = scratch({ "plugin/db.ts": source });
      const result = gate(root, dir);
      expectSpawnExit(result, 1);
      expect(result.stderr.toString()).toContain('the table "new_records"');
    }
    for (const tag of ["raw", "String[key]", "custom.sql"]) {
      for (const text of [
        sql,
        "CREATE TABLE launches (id TEXT)",
        String.raw`CREATE\u0020TABLE launches (id TEXT)`,
      ]) {
        const named = namedIn("plugin/db.ts", `${tag}\`${text}\`;`);
        expect(named.some((n) => n.unclassified)).toBe(true);
        expect(
          findings(root, named).some((f) =>
            f.problem.includes("cannot classify"),
          ),
        ).toBe(true);
      }
    }
    expect(tableNames("message`ordinary CLI help`;")).toEqual([]);
  });

  test("shadowed String tags cannot certify cooked or raw SQL names", () => {
    const sql = String.raw`CREATE\u0020TABLE launches (id TEXT)`;
    for (const wrap of [
      (tag: string) => `function run(String) { ${tag} }`,
      (tag: string) => `const run = ({String}) => { ${tag} };`,
      (tag: string) => `const String = custom; ${tag}`,
      (tag: string) => `import String from "custom"; ${tag}`,
      (tag: string) => `try {} catch (String) { ${tag} }`,
      (tag: string) => `class String {} ${tag}`,
      (tag: string) => `namespace String { export const raw = custom; } ${tag}`,
      (tag: string) => `enum String { raw } ${tag}`,
      (tag: string) => `import String = Custom; ${tag}`,
      (tag: string) =>
        `class Runner { constructor(private String: any) { ${tag} } }`,
    ]) {
      for (const tag of ["String.raw", 'String["raw"]', "String[`raw`]"]) {
        const source = wrap(`${tag}\`${sql}\`;`);
        expect(
          namedIn("plugin/db.ts", source).some((n) => n.unclassified),
        ).toBe(true);
      }
    }
  });

  test("templates normalize literal CR and CRLF while keeping source lines", () => {
    for (const ending of ["\r", "\r\n", "\n"]) {
      for (const tag of ["", "String.raw", 'String["raw"]']) {
        const source = `const sql = ${tag}\`-- migration${ending}CREATE TABLE new_records (id TEXT);\`;`;
        const tables = namedIn("plugin/db.ts", source).filter(
          (n) => n.what === "table",
        );
        expect(tables).toHaveLength(1);
        expect(tables[0]?.line).toBe(2);
        expect(tableNames(source)).toEqual(["new_records"]);
      }
    }
  });

  test("SQL declaration starts exclude comments and quoted values", () => {
    for (const sql of [
      "SELECT 1; /* CREATE TABLE old_records (id TEXT); */",
      "SELECT 1; -- CREATE TABLE old_records (id TEXT);\n",
      "SELECT 'CREATE TABLE old_records (id TEXT);';",
      'SELECT "CREATE TABLE old_records (id TEXT);";',
    ]) {
      expect(tableNames(`const sql = ${JSON.stringify(sql)};`)).toEqual([]);
      expect(
        tableNames(
          `const sql = ${JSON.stringify(`${sql}\nCREATE TABLE real_records (id TEXT);`)};`,
        ),
      ).toEqual(["real_records"]);
    }
    expect(
      tableNames(
        "// CREATE TABLE old_records (id TEXT);\n/* const sql = `CREATE TABLE old_records (id TEXT);`; */",
      ),
    ).toEqual([]);
    expect(
      tableNames(
        'const sql = "CREATE TABLE one (id TEXT);"; const other = "CREATE TABLE two (id TEXT);";',
      ),
    ).toEqual(["one", "two"]);
  });

  test("table headers are accounted for even outside the supported name grammar", () => {
    for (const declaration of [
      'CREATE TABLE "new-records" (id TEXT)',
      "CREATE TEMP TABLE new_records (id TEXT)",
      "CREATE TEMPORARY TABLE new_records (id TEXT)",
      "CREATE VIRTUAL TABLE new_records USING fts5(id)",
      'CREATE TABLE "a""b" (id TEXT)',
      "CREATE TABLE main.new_records (id TEXT)",
      `CREATE TABLE ${splice("tableName")} (id TEXT)`,
    ]) {
      const named = namedIn("plugin/db.ts", `const sql = \`${declaration}\`;`);
      expect(named).toHaveLength(1);
      expect(findings(root, named, [], [])).toHaveLength(1);
    }
    expect(
      namedIn(
        "plugin/db.ts",
        `const sql = ${JSON.stringify('CREATE TABLE "new-records" (id TEXT)')};`,
      )[0]?.text,
    ).toBe("new-records");
    expect(
      namedIn(
        "plugin/db.ts",
        `const sql = ${JSON.stringify('CREATE TABLE "a""b" (id TEXT)')};`,
      )[0]?.text,
    ).toBe('a"b');
  });
});

describe("findings", () => {
  const kind: RecordKind = {
    name: "a-record",
    medium: "forge",
    owner: "a.ts",
    at: "a comment",
    markers: ["a-marker"],
    version: 0,
    meaning: "a record for the test",
  };
  const banner: NotARecord = { marker: "Generated by", why: "a banner" };
  const dir = scratch({ "plugin/a.ts": "" });

  test("an unregistered marker, named at its file and line", () => {
    const named = namedIn(
      "plugin/a.ts",
      'const A = "<!-- a-marker -->";\nconst B = "<!-- unregistered-marker -->";\nconst C = "<!-- Generated by x -->";',
    );
    const found = findings(dir, named, [kind], [banner]);
    expect(found).toEqual([
      expect.objectContaining({
        rule: "records-registry",
        file: "plugin/a.ts",
        line: 2,
        problem:
          'the hidden marker "unregistered-marker" is in no registered record kind',
      }),
    ]);
  });

  test("an owner may be a file of the standalone harness's source, and only of that", () => {
    const at = scratch({
      "plugin/a.ts": "",
      "packages/harness/src/skills/reflect/store.ts": "",
      "packages/harness/outside.ts": "",
    });
    const faults = (owner: string) =>
      findings(at, [], [{ ...kind, markers: [], owner }], []);
    expect(faults("harness:skills/reflect/store.ts")).toEqual([]);
    expect(faults("harness:../outside.ts")[0]?.problem).toContain(
      "is not a regular file under packages/harness/src/",
    );
    expect(faults("skills/reflect/store.ts")).toHaveLength(1);
  });

  test("an owner must be a regular file contained in plugin", () => {
    for (const owner of [".", "../outside.ts", "a.ts/../..", "absent.ts"]) {
      const dir = scratch({ "plugin/a.ts": "", "outside.ts": "" });
      const found = findings(dir, [], [{ ...kind, markers: [], owner }], []);
      expect(found).toHaveLength(1);
      expect(found[0]?.problem).toContain("owner");
    }
  });

  test("an owner in the harness is a file of a local skill's scripts", () => {
    const dir = scratch({
      "plugin/a.ts": "",
      "packages/harness/src/main.ts": "",
      "packages/harness/src/skills/do-item/a.ts": "",
    });
    const faults = (owner: string) =>
      findings(dir, [], [{ ...kind, markers: [], owner }], []);
    expect(faults("harness:skills/do-item/a.ts")).toEqual([]);
    for (const owner of [
      "harness:../main.ts",
      "harness:skills/do-item/gone.ts",
    ])
      expect(faults(owner)).toHaveLength(1);
  });

  test("a registry entry the code no longer names, and an owner that is gone", () => {
    const found = findings(
      dir,
      [],
      [{ ...kind, owner: "gone.ts", stateFamily: "old", table: "old_table" }],
      [banner],
    ).map((f) => f.problem);
    expect(found).toEqual([
      'a-record\'s marker "a-marker" is in no code under plugin/ or packages/harness/src/skills/ or packages/harness/src/shared/ or packages/harness/src/plugin-tools/',
      `a-record's state family "old" tags no pattern in ${STATE_LIBRARY}`,
      'a-record\'s table "old_table" is created by no code under plugin/ or packages/harness/src/skills/ or packages/harness/src/shared/ or packages/harness/src/plugin-tools/',
      expect.stringContaining(
        "a-record's owner plugin/gone.ts cannot be read:",
      ),
      'the marker "Generated by" listed as not a record is in no code under plugin/ or packages/harness/src/skills/ or packages/harness/src/shared/ or packages/harness/src/plugin-tools/',
    ]);
  });
});

describe("the gate", () => {
  test("cannot certify a file whose source cannot be parsed", () => {
    const dir = scratch({
      "plugin/db.ts":
        'const sql = "unterminated; CREATE TABLE new_records (id TEXT);',
    });
    const result = gate(dir);
    expectSpawnExit(result, 2);
    expect(result.stderr.toString()).toContain("plugin/db.ts");
  });

  test("fails for unregistered quoted and temporary tables and unsupported names", () => {
    for (const sql of [
      'CREATE TABLE "new-records" (id TEXT)',
      "CREATE TEMP TABLE new_records (id TEXT)",
      "CREATE TEMPORARY TABLE new_records (id TEXT)",
      "CREATE TABLE main.board_seen (id TEXT)",
      `CREATE TABLE ${splice("tableName")} (id TEXT)`,
      "CREATE /* migration */ TABLE new_records (id TEXT)",
      "CREATE TEMP /* migration */ TABLE new_records (id TEXT)",
      String.raw`CREATE\nTABLE new_records (id TEXT)`,
    ]) {
      const dir = scratch({ "plugin/db.ts": `const sql = \`${sql}\`;` });
      const result = gate(root, dir);
      expectSpawnExit(result, 1);
      expect(result.stderr.toString()).toContain(
        "plugin/db.ts:1: [records-registry]",
      );
    }
  });

  test("passes this repository", () => {
    const r = gate(root);
    expectSpawnExit(r, 0);
    expect(r.stdout.toString()).toContain("records-registry: OK");
  });

  test("fails on an unregistered marker, naming its file and line", () => {
    const dir = scratch({
      "plugin/shared/new.ts":
        '// A record nobody registered.\nexport const MARK = "<!-- jig-unregistered -->";\n',
    });
    const r = gate(root, dir);
    expectSpawnExit(r, 1);
    expect(r.stderr.toString()).toContain(
      'plugin/shared/new.ts:2: [records-registry] the hidden marker "jig-unregistered" is in no registered record kind',
    );
  });

  test("reads the local skills' scripts in the harness, and not the rest of it", () => {
    const source = 'export const MARK = "<!-- jig-unregistered -->";\n';
    const inSkills = "packages/harness/src/skills/do-item/new.ts";
    const r = gate(root, scratch({ [inSkills]: source, "plugin/a.ts": "" }));
    expectSpawnExit(r, 1);
    expect(r.stderr.toString()).toContain(
      `${inSkills}:1: [records-registry] the hidden marker "jig-unregistered"`,
    );
    const outside = gate(
      root,
      scratch({ "packages/harness/src/gc/new.ts": source, "plugin/a.ts": "" }),
    );
    expect(outside.stderr.toString()).not.toContain("jig-unregistered");
  });

  test("cannot check without a plugin directory", () => {
    const r = gate(root, scratch({ "README.md": "" }));
    expectSpawnExit(r, 2);
    expect(r.stdout.toString()).not.toContain("records-registry: OK");
  });
});

describe("prefilter", () => {
  test("still reports hex-, unicode-, line-continuation- and identity-escaped table declarations", () => {
    const cases: Array<[string, string]> = [
      [
        "hex_rows",
        String.raw`const sql = "\x43\x52\x45\x41\x54\x45 \x54\x41\x42\x4c\x45 hex_rows (id TEXT)";`,
      ],
      [
        "partial_hex_rows",
        String.raw`const sql = "\x43REATE \x54ABLE partial_hex_rows (id TEXT)";`,
      ],
      [
        "unicode_rows",
        String.raw`const sql = "\u0043REATE \u{54}ABLE unicode_rows (id TEXT)";`,
      ],
      [
        "split_rows",
        'const sql = "CRE\\\nATE TA\\\nBLE split_rows (id TEXT)";',
      ],
      [
        "identity_rows",
        String.raw`const sql = "CR\EATE TA\BLE identity_rows (id TEXT)";`,
      ],
    ];
    for (const [table, source] of cases) {
      expect(mayContainSqlTable(source)).toBe(true);
      const named = namedIn("plugin/db.ts", source);
      expect(named).toEqual([
        { what: "table", text: table, file: "plugin/db.ts", line: 1 },
      ]);
      const dir = scratch({ "plugin/db.ts": source });
      const result = gate(root, dir);
      expectSpawnExit(result, 1);
      expect(result.stderr.toString()).toContain(`the table "${table}"`);
    }
    expect(mayContainSqlTable('export const ok = "hello\\nworld";')).toBe(
      false,
    );
  });

  test("prefiltered findings equal unfiltered findings over the whole repository", () => {
    const paths = repoFiles(root).filter(inScope);
    const prefiltered = paths.flatMap((path) =>
      namedIn(path, readRegularFile(join(root, path))),
    );
    const unfiltered = paths.flatMap((path) =>
      namedIn(path, readRegularFile(join(root, path)), { prefilter: false }),
    );
    expect(prefiltered).toEqual(unfiltered);
    expect(findings(root, prefiltered)).toEqual(findings(root, unfiltered));
  });
});
