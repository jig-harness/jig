import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import {
  artifactProblems,
  EXTRA_MODULES,
  installAndRun,
} from "./artifact-check.ts";

const root = join(import.meta.dirname, "..", "..");
const MANIFEST = {
  name: "@jig/probe",
  version: "0.0.0",
  type: "module",
  main: "main.js",
};
const GOOD = 'console.log(JSON.stringify({ package: "@jig/probe" }));\n';

let scratch: string;
let n = 0;
beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-artifact-")));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** An artifact directory: the good one, edited by `edit`. */
function artifact(
  edit?: (put: (file: string, text: string) => void) => void,
  program = GOOD,
  manifest: Record<string, unknown> = MANIFEST,
): string {
  const dir = join(scratch, `artifact-${n++}`);
  mkdirSync(dir);
  const put = (file: string, text: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  put("main.js", program);
  put("package.json", JSON.stringify(manifest));
  edit?.(put);
  return dir;
}

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "the scratch install paths and the empty PATH are POSIX forms",
  ),
)("artifacts", () => {
  test("a clean artifact passes the static check and the install test", () => {
    const dir = artifact();
    expect(artifactProblems(dir, { forbiddenPaths: [root] })).toEqual([]);
    const run = installAndRun(dir, root);
    expect(run.problems).toEqual([]);
    expect(JSON.parse(run.stdout)).toEqual({ package: "@jig/probe" });
  });

  test("an extra file is rejected", () => {
    const dir = artifact((put) => put("notes.txt", "x"));
    expect(artifactProblems(dir).join("\n")).toContain(
      "unexpected files: notes.txt",
    );
  });

  test("a missing file is rejected", () => {
    const dir = artifact();
    rmSync(join(dir, "main.js"));
    expect(artifactProblems(dir).join("\n")).toContain(
      "missing files: main.js",
    );
  });

  test("an installed harness cannot import a plugin module", () => {
    const dir = artifact(
      undefined,
      'await import("../plugin/shared/runtime.ts");',
      {
        ...MANIFEST,
        name: "@jig/harness",
      },
    );
    expect(
      artifactProblems(dir, { expectedPackage: "@jig/harness" }).join("\n"),
    ).toContain("imports ../plugin/shared/runtime.ts");
  });

  test("a third-party import is rejected; a built-in is not", () => {
    const bad = artifact(
      undefined,
      'import left from "left-pad";\nconsole.log(left);\n',
    );
    expect(artifactProblems(bad).join("\n")).toContain("imports left-pad");
    const fine = artifact(
      undefined,
      'import { sep } from "node:path";\nconsole.log(sep);\n',
    );
    expect(artifactProblems(fine)).toEqual([]);
  });

  test("only the Hub can import the SQLite types its storage uses", () => {
    const manifest = { ...MANIFEST, name: "@jig/hub" };
    const options = { expectedPackage: "@jig/hub" };
    const sqlite = 'import { Database as Db, SQLiteError } from "bun:sqlite";';
    const hub = artifact(undefined, sqlite + GOOD, manifest);
    expect(artifactProblems(hub, options)).toEqual([]);
    expect(artifactProblems(hub).join(" ")).toContain("bun:sqlite");
    expect(
      artifactProblems(artifact(undefined, sqlite + GOOD), options).join(" "),
    ).toContain("bun:sqlite");
    for (const program of [
      'import { Database, constants } from "bun:sqlite";',
      'import * as db from "bun:sqlite";',
      'export { Database } from "bun:sqlite";',
      'await import("bun:sqlite");',
    ]) {
      expect(
        artifactProblems(artifact(undefined, program, manifest), options).join(
          " ",
        ),
      ).toContain("bun:sqlite");
    }
  });

  test("only the Hub can import the two names of node:sqlite that its backup uses", () => {
    const hub = { ...MANIFEST, name: "@jig/hub" };
    const problems = (program: string, manifest = hub, expected = "@jig/hub") =>
      artifactProblems(artifact(undefined, program + GOOD, manifest), {
        expectedPackage: expected,
      }).join(" ");
    const names = 'import { backup, DatabaseSync } from "node:sqlite";';
    expect(problems(names)).toBe("");
    for (const name of ["@jig/harness", "@jig/dispatcher", "@jig/front"])
      expect(problems(names, { ...MANIFEST, name }, name)).toContain(
        "imports node:sqlite; only these built-in modules",
      );
    for (const program of [
      'import { StatementSync } from "node:sqlite";',
      'import { backup, constants } from "node:sqlite";',
      'import * as db from "node:sqlite";',
      'import db from "node:sqlite";',
      'export { backup } from "node:sqlite";',
      'await import("node:sqlite");',
      'import { backup } from "sqlite";',
    ])
      expect(problems(program)).toContain("sqlite");
  });

  test("the Hub artifact can import its listener while offline execution still denies binds", () => {
    const manifest = { ...MANIFEST, name: "@jig/hub" };
    const options = { expectedPackage: "@jig/hub" };
    const start = 'import { createServer } from "node:http";\n';
    const passive = artifact(undefined, start + GOOD, manifest);
    expect(artifactProblems(passive, options)).toEqual([]);
    const bundled = artifact(
      undefined,
      start.replace("node:http", "http") + GOOD,
      manifest,
    );
    expect(artifactProblems(bundled, options)).toEqual([]);
    expect(artifactProblems(passive).join("\n")).toContain("node:http");
    const network = artifact(
      undefined,
      `${start}try { createServer().listen(0, "127.0.0.1"); } catch {}\n${GOOD}`,
      manifest,
    );
    expect(installAndRun(network, root).problems.join("\n")).toContain(
      "http.Server.listen",
    );
    for (const program of [
      'import { request } from "node:http";',
      'import * as http from "node:http";',
      'export { createServer } from "node:http";',
      'await import("node:http");',
    ]) {
      expect(
        artifactProblems(artifact(undefined, program, manifest), options).join(
          "\n",
        ),
      ).toContain("node:http");
    }
  });

  test("a build tool is rejected, in an import and in the manifest", () => {
    const imported = artifact(undefined, 'import "typescript";\n');
    expect(artifactProblems(imported).join("\n")).toContain(
      "build or proof tool typescript",
    );
    const named = artifact(undefined, GOOD, {
      ...MANIFEST,
      dependencies: { turbo: "2.11.14" },
    });
    const text = artifactProblems(named).join("\n");
    expect(text).toContain("has `dependencies`");
    expect(text).toContain("names a build or proof tool");
  });

  test("scripts and a node_modules directory are rejected", () => {
    const scripts = artifact(undefined, GOOD, {
      ...MANIFEST,
      scripts: { postinstall: "x" },
    });
    expect(artifactProblems(scripts).join("\n")).toContain("has `scripts`");
    const modules = artifact((put) => put("node_modules/x/index.js", ""));
    expect(artifactProblems(modules).join("\n")).toContain("node_modules");
  });

  test("the checkout's path in the bytes is rejected", () => {
    const dir = artifact(undefined, `console.log("${root}");\n`);
    expect(
      artifactProblems(dir, { forbiddenPaths: [root] }).join("\n"),
    ).toContain("holds the checkout path");
  });

  test("a network call is denied, recorded and rejected", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        requests += 1;
        return new Response("hello");
      },
    });
    try {
      const dir = artifact(
        undefined,
        `try { await fetch("http://127.0.0.1:${server.port}/"); } catch {}\nconsole.log(JSON.stringify({ package: "@jig/probe" }));\n`,
      );
      const run = installAndRun(dir, root);
      expect(run.problems.join("\n")).toContain("tried to reach the network");
      expect(run.problems.join("\n")).toContain("fetch");
      expect(requests).toBe(0);
    } finally {
      await server.stop(true);
    }
  });

  const DENIED: Record<string, string> = {
    "Bun.dns.lookup": 'await Bun.dns.lookup("localhost")',
    "dns.promises.lookup":
      'await (await import("node:dns")).promises.lookup("localhost")',
    "dns/promises resolve4":
      'await (await import("node:dns/promises")).resolve4("localhost")',
    "dns.lookup": '(await import("node:dns")).lookup("localhost", () => {})',
    "Bun.RedisClient": 'new Bun.RedisClient("redis://127.0.0.1:1")',
    "Bun.redis": 'await Bun.redis.get("k")',
    "Bun.SQL": 'new Bun.SQL("postgres://127.0.0.1:1/x")',
    "Bun.sql": "await Bun.sql`select 1`",
    "Bun.S3Client": 'new Bun.S3Client({ endpoint: "http://127.0.0.1:1" })',
    "Bun.s3": 'await Bun.s3.file("k").text()',
    "Bun.$": "await Bun.$`true`",
    "Bun.spawn": 'Bun.spawn(["true"])',
    "Bun.connect":
      'await Bun.connect({ hostname: "127.0.0.1", port: 1, socket: { data() {} } })',
    Worker: 'new Worker("data:text/javascript,1")',
    "worker_threads.Worker":
      'new (process.getBuiltinModule("node:worker_threads").Worker)("1", { eval: true })',
    WebSocket: 'new WebSocket("ws://127.0.0.1:1")',
  };
  for (const [name, call] of Object.entries(DENIED))
    test(`${name} is denied, recorded and rejected`, () => {
      const dir = artifact(
        undefined,
        `try { ${call}; } catch {}\nconsole.log(JSON.stringify({ package: "@jig/probe" }));\n`,
      );
      const run = installAndRun(dir, root);
      expect(run.problems.join("\n")).toContain("tried to reach the network");
      expect(run.problems.join("\n")).toContain(
        name === "dns/promises resolve4" ? "dns.promises.resolve4" : name,
      );
    });

  describe("module allow-list", () => {
    const problems = (program: string) =>
      artifactProblems(artifact(undefined, program)).join("\n");

    for (const spec of [
      'import { fetch } from "bun";',
      'import { connect } from "bun:sqlite";',
      'import { request } from "undici";',
      'import WebSocket from "ws";',
      'import { createSocket } from "node:dgram";',
      'import { createServer } from "node:http";',
      'import { connect } from "node:net";',
      'import { execSync } from "node:child_process";',
      'import { createRequire } from "node:module";',
      'import "typescript";',
    ])
      test(`${spec} is rejected`, () => {
        expect(problems(`${spec}\n`)).toContain("only these built-in modules");
      });

    for (const spec of [
      'import { join } from "node:path";',
      'import fs from "fs";',
    ])
      test(`${spec} is allowed`, () => {
        expect(problems(`${spec}\nconsole.log(1);\n`)).toBe("");
      });

    for (const load of [
      'const m = "type" + "script"; await import(m);',
      'const m = "type" + "script"; require(m);',
      'import { createRequire } from "node:path"; createRequire("x");',
      'process.getBuiltinModule("node:net");',
    ])
      test(`a computed load is rejected: ${load.slice(0, 40)}`, () => {
        expect(problems(`${load}\n`)).toContain("computed name");
      });

    test("a literal dynamic import of a module off the list is rejected", () => {
      expect(problems('await import("undici");\n')).toContain(
        "only these built-in modules",
      );
    });
  });

  test("a missing module is an error, never a download", () => {
    // A computed name the static check would reject; the run itself must not fetch it.
    const dir = artifact(
      undefined,
      'const m = "type" + "script"; try { await import(m); console.log("loaded"); } catch (e) { console.log(JSON.stringify({ package: "@jig/probe" })); }\n',
    );
    const run = installAndRun(dir, root);
    expect(run.stdout).not.toContain("loaded");
  });

  test("a run that does not finish is reported as a timeout, not as an exit code", () => {
    const dir = artifact(undefined, "while (true) {}\n");
    const run = installAndRun(dir, root, { timeoutMs: 300 });
    expect(run.problems.join("\n")).toContain(
      "did not finish within 300 ms and was killed",
    );
    expect(run.problems.join("\n")).not.toContain("exited null");
  });

  test("importing worker_threads is rejected statically", () => {
    expect(
      artifactProblems(
        artifact(
          undefined,
          'import { Worker } from "node:worker_threads";\nnew Worker("1", { eval: true });\n',
        ),
      ).join("\n"),
    ).toContain("imports node:worker_threads");
  });

  test("Bun.fetch cannot be denied at run time, so the static check rejects it", () => {
    for (const use of ['Bun.fetch("http://x")', 'Bun["fetch"]("http://x")'])
      expect(
        artifactProblems(artifact(undefined, `${use};\n`)).join("\n"),
      ).toContain("uses Bun.fetch");
    for (const alias of [
      'const B = Bun;\nB.fetch("http://x");',
      'const B = globalThis.Bun;\nB["fetch"]("http://x");',
      'const f = Bun.fetch;\nf("http://x");',
    ])
      expect(
        artifactProblems(artifact(undefined, `${alias};\n`)).join("\n"),
      ).toMatch(/uses Bun\.fetch|uses it as a value/);
  });

  test("Bun read by a computed name or used as a value is rejected", () => {
    for (const reach of [
      'const k = "fetch";\nBun[k]("http://x")',
      'const k = "Bun";\nglobalThis[k].fetch("http://x")',
      'const B = Bun;\nconst k = "fetch";\nB[k]("http://x")',
      'Reflect.get(Bun, "fetch")("http://x")',
      "const all = { ...Bun }",
    ])
      expect(
        artifactProblems(artifact(undefined, `${reach};\n`)).join("\n"),
      ).toContain("reads Bun by a computed name");
    expect(
      artifactProblems(
        artifact(undefined, "console.log(typeof Bun, Bun.version);\n"),
      ),
    ).toEqual([]);
  });

  const hubProblems = (text: string) =>
    artifactProblems(
      artifact(undefined, text, { ...MANIFEST, name: "@jig/hub" }),
    ).join("\n");
  const THREADS = 'import { Worker } from "node:worker_threads";\n';

  test("the program of a worker is checked like the file that holds it", () => {
    const problems = (source: string, options = "{ eval: true }") =>
      hubProblems(`${THREADS}new Worker(${source}, ${options});\n`);
    const text = `${JSON.stringify(`${THREADS}String(1);`)}`;
    expect(problems(text)).toBe("");
    expect(problems(`\`${THREADS}String(1);\``)).toBe("");
    expect(
      problems(text, "{ eval: true, workerData: 1, transferList: [] }"),
    ).toBe("");
    expect(problems("'import \"node:dgram\"'")).toContain(
      "main.js's worker imports node:dgram",
    );
    expect(problems("`Bun.fetch('http://x')`")).toContain("uses Bun.fetch");
    for (const [source, options] of [
      ["process.argv[2]", "{ eval: true }"],
      ["`console.log($" + "{1})`", "{ eval: true }"],
      ["'./other.js'", "{}"],
      ["'console.log(1)'", "{ ...{ eval: true } }"],
      ["'./other.js'", "{ eval: true, eval: false }"],
      ["'./other.js'", "{ eval: true, ['eval']: false }"],
      ["'./other.js'", "{ eval: true, ...{ eval: false } }"],
      ["'./other.js'", "{ [eval]: true }"],
      ["'1'", "{ eval: true, preload: './other.js' }"],
      ["'1'", "{ eval: true, execArgv: ['--require', './other.js'] }"],
    ] as const)
      expect(problems(source, options)).toContain("starts a worker from");
  });

  test("a worker is found by its import, whatever its name", () => {
    const from = 'from "node:worker_threads";\n';
    expect(
      hubProblems(
        `import { Worker as W } ${from}new W(${JSON.stringify(THREADS)}, { eval: true });\n`,
      ),
    ).toBe("");
    expect(
      hubProblems(`import { MessageChannel } ${from}new MessageChannel();\n`),
    ).toBe("");
    for (const text of [
      `import { Worker as W } ${from}new W("./other.js");`,
      `import { "Worker" as W } ${from}new W("./other.js");`,
      `import { Worker } ${from}const W = Worker; new W("./other.js");`,
      `import { Worker } ${from}class W extends Worker {} new W("./other.js");`,
      `import { Worker } ${from}Reflect.construct(Worker, ["./other.js"]);`,
      `import { Worker } ${from}export { Worker };`,
      `import * as threads ${from}new threads.Worker("./other.js");`,
      `import * as threads ${from}const { Worker: W } = threads; new W("./o.js");`,
      `import threads ${from}const { Worker: W } = threads; new W("./o.js");`,
      `import { default as threads } ${from}const { Worker: W } = threads;`,
      `export { Worker } ${from}`,
      `export * ${from}`,
      'const { Worker: W } = await import("node:worker_threads");',
      'const { Worker: W } = import.meta.require("worker_threads");',
      'const W = Worker; new W("./other.js");',
      'new globalThis.Worker("./other.js");',
    ])
      expect({ text, found: hubProblems(text) }).toEqual({
        text,
        found: expect.stringContaining("starts a worker from"),
      });
  });

  test("a worker's program starts no worker of its own", () => {
    for (const nested of [
      `${THREADS}new Worker("./other.js");`,
      `${THREADS}new Worker("1", { eval: true });`,
    ])
      expect(
        hubProblems(
          `${THREADS}new Worker(${JSON.stringify(nested)}, { eval: true });\n`,
        ),
      ).toContain("main.js's worker starts a worker of its own");
  });

  test("a worker's program uses only what the check can read", () => {
    const problems = (program: string) =>
      hubProblems(
        `${THREADS}new Worker(${JSON.stringify(program)}, { eval: true });\n`,
      );
    const data = 'import { workerData } from "node:worker_threads";\n';
    expect(
      problems(
        `${data}class A { constructor(list) { this.first = list[0]; } }\nnew A(Object.entries(workerData));`,
      ),
    ).toBe("");
    expect(problems("Math.max(1);")).toContain("may not run as a module");
    for (const program of [
      "eval('Bun.fetch(\"http://x\")')",
      "(0, eval)('1')",
      "const run = eval; run('1')",
      "new Function('1')()",
      "globalThis.eval('1')",
      "(() => {}).constructor('1')()",
      "(() => {})['constructor']('1')()",
      "(() => {})[`constructor`]('1')()",
      "const name = 'constr' + 'uctor'; (() => {})[name]('1')()",
      "const { constructor: Make } = () => {}; Make('1')()",
      "const { 'constructor': Make } = () => {}; Make('1')()",
      "const { ['constr' + 'uctor']: Make } = () => {}; Make('1')()",
      "Reflect.get(() => {}, 'con' + 'structor')('1')()",
      "const { get } = Reflect; get(() => {}, 'con' + 'structor')('1')()",
      "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => {}), 'con' + 'structor')",
      "const O = Object; O.getPrototypeOf(() => {})",
      "import('data:text/javascript,1')",
      "import.meta.require('util')",
      "import { inspect } from 'node:util'; inspect(1)",
      "setTimeout('1')",
    ])
      expect({ program, found: problems(data + program) }).toEqual({
        program,
        found: expect.stringContaining("main.js's worker uses more than"),
      });
  });

  test("a comment or string holding a require-like example passes", () => {
    expect(
      artifactProblems(
        artifact(
          undefined,
          '// require("undici")\nconst example = \'require("ws")\';\nconsole.log(example);\n',
        ),
      ).join("\n"),
    ).toBe("");
  });

  test("overwriting an installed file in place is rejected", () => {
    const dir = artifact(
      undefined,
      `import { appendFileSync } from "node:fs";\nappendFileSync("package.json", " ");\nconsole.log(JSON.stringify({ package: "@jig/probe" }));\n`,
    );
    expect(installAndRun(dir, root).problems.join("\n")).toContain(
      "changed the installed files",
    );
  });

  test("a link or a directory in the artifact is rejected", () => {
    const linked = artifact((put) => put("notes.txt", "x"));
    rmSync(join(linked, "notes.txt"));
    symlinkSync(join(linked, "package.json"), join(linked, "notes.txt"));
    expect(artifactProblems(linked).join("\n")).toContain(
      "not regular files: notes.txt",
    );
    const empty = artifact();
    mkdirSync(join(empty, "node_modules"));
    expect(artifactProblems(empty).join("\n")).toContain("node_modules");
    const dir = artifact();
    mkdirSync(join(dir, "empty"));
    expect(artifactProblems(dir).join("\n")).toContain(
      "unexpected directories: empty",
    );
  });

  test("starting a process is denied and rejected", () => {
    const dir = artifact(
      undefined,
      `import { spawnSync } from "node:child_process";\ntry { spawnSync("true"); } catch {}\nconsole.log(JSON.stringify({ package: "@jig/probe" }));\n`,
    );
    expect(installAndRun(dir, root).problems.join("\n")).toMatch(/spawnSync/);
  });

  test("the hub can keep an operation name across awaits in its installed bundle", () => {
    const program =
      'import { AsyncLocalStorage } from "node:async_hooks";\nconsole.log(typeof AsyncLocalStorage);\n';
    const problems = (name: string) =>
      artifactProblems(
        artifact(undefined, program, { ...MANIFEST, name }),
      ).join("\n");
    expect(problems("@jig/hub")).toBe("");
    expect(problems("@jig/dispatcher")).toContain("imports node:async_hooks");
  });

  test("the harness and the dispatcher alone may import what starts a program, and nothing else more", () => {
    const problems = (name: unknown, program: string): string =>
      artifactProblems(
        artifact(undefined, program, { ...MANIFEST, name }),
      ).join("\n");
    const starts =
      'import { spawn } from "node:child_process";\nconsole.log(typeof spawn);\n';
    const loads = 'console.log(typeof require("child_process").spawn);\n';
    for (const program of [starts, loads]) {
      for (const name of ["@jig/harness", "@jig/dispatcher"])
        expect(problems(name, program)).toBe("");
      for (const name of [
        "@jig/probe",
        "@jig/hub",
        "@jig/harness-2",
        "constructor",
        undefined,
      ])
        expect(problems(name, program)).toContain("child_process; only these");
    }
    for (const module of ["node:tls", "node:dgram", "node:vm", "bun:ffi"])
      expect(
        problems(
          "@jig/harness",
          `import * as extra from "${module}";\nconsole.log(extra);\n`,
        ),
      ).toContain(`imports ${module}`);
    expect(EXTRA_MODULES.get("@jig/harness")?.modules).toEqual(
      expect.arrayContaining(["async_hooks", "bun:sqlite"]),
    );
    // The Hub holds its listening sockets, the harness an isolated agent's way
    // to its model, and the dispatcher an isolated install's way to the public
    // registry; no other package may open one.
    const listens =
      'import { createServer } from "node:net";\nconsole.log(createServer);\n';
    for (const name of ["@jig/hub", "@jig/harness", "@jig/dispatcher"])
      expect(problems(name, listens)).not.toContain("imports node:net");
    for (const name of ["@jig/probe", "@jig/front"])
      expect(problems(name, listens)).toContain("imports node:net");
    // In these two, the one file that is that way, and the doctor's probe,
    // which opens a connection and sends nothing.
    for (const [name, only, module] of [
      ["harness", ["connection-probe.ts", "model-gateway.ts"], "net"],
      ["harness", ["codex-gateway.ts", "held-hosts.ts"], "https?"],
      ["harness", ["held-hosts.ts"], "http2"],
      ["dispatcher", ["host/registry-gateway.ts"], "net"],
    ] as const) {
      const sources = resolve(import.meta.dir, `../../packages/${name}/src`);
      const users = [...new Bun.Glob("**/*.ts").scanSync(sources)].filter(
        (file) =>
          new RegExp(`from ["'](?:node:)?${module}["']`).test(
            readFileSync(join(sources, file), "utf8"),
          ),
      );
      expect(users.toSorted()).toEqual([...only]);
    }
    for (const { modules, reason } of EXTRA_MODULES.values()) {
      expect(modules.length).toBeGreaterThan(0);
      expect(reason).not.toBe("");
    }
  });

  test("a package that may import it still starts nothing in the install test", () => {
    const dir = artifact(
      undefined,
      `import { spawnSync } from "node:child_process";\ntry { spawnSync("true"); } catch {}\nconsole.log(JSON.stringify({ package: "@jig/harness" }));\n`,
      { ...MANIFEST, name: "@jig/harness" },
    );
    expect(installAndRun(dir, root).problems.join("\n")).toMatch(/spawnSync/);
  });

  test("a program that writes into its install directory is rejected", () => {
    const dir = artifact(
      undefined,
      `import { writeFileSync } from "node:fs";\nwriteFileSync("state.json", "{}");\nconsole.log(JSON.stringify({ package: "@jig/probe" }));\n`,
    );
    expect(installAndRun(dir, root).problems.join("\n")).toContain(
      "changed the installed files",
    );
  });

  test("a planted credential variable does not reach the installed program", () => {
    const dir = artifact(
      undefined,
      `console.log(JSON.stringify({ package: "@jig/probe", env: process.env }));\n`,
    );
    const driver = `import { installAndRun } from ${JSON.stringify(join(import.meta.dirname, "artifact-check.ts"))};
const run = installAndRun(${JSON.stringify(dir)}, ${JSON.stringify(root)});
console.log(JSON.stringify({ problems: run.problems, stdout: run.stdout }));`;
    const child = Bun.spawnSync([process.execPath, "-e", driver], {
      env: {
        PATH: process.env.PATH ?? "",
        GITHUB_TOKEN: "planted-token-value",
        AWS_SECRET_ACCESS_KEY: "planted-secret-value",
        JIG_DEPLOY_PASSWORD: "planted-password-value",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(child, 0, "the install driver");
    const result = JSON.parse(child.stdout.toString()) as {
      problems: string[];
      stdout: string;
    };
    expect(result.problems).toEqual([]);
    const seen = JSON.parse(result.stdout) as { env: Record<string, string> };
    expect(result.stdout).not.toContain("planted");
    expect(Object.keys(seen.env).sort()).toEqual(
      [
        "HOME",
        "JIG_NETWORK_DENIED_LOG",
        "NO_COLOR",
        "PATH",
        "TMP",
        "TMPDIR",
        "TEMP",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
      ].sort(),
    );
    expect(seen.env.HOME).not.toContain(process.env.HOME ?? "\0");
  });
});

describe("bundled loads", () => {
  const problems = (program: string) =>
    artifactProblems(artifact(undefined, program)).join("\n");

  for (const load of [
    'var __require = import.meta.require; __require("undici");',
    'require("undici");',
    'import.meta.require("ws");',
    '__require("node:net");',
  ])
    test(`${load} is rejected`, () => {
      expect(problems(`${load}\n`)).toContain(
        "only these built-in modules may be loaded",
      );
    });

  test("a bundled CommonJS dependency that requires an allowed built-in passes", () => {
    expect(
      problems(
        'var __require = import.meta.require;\nvar fs = __require("node:fs"), p = require("path");\nconsole.log(1);\n',
      ),
    ).toBe("");
  });

  for (const take of ["const { fetch } = Bun;", "let {\n spawn, $ } = Bun;"])
    test(`${take.replaceAll("\n", " ")} is rejected`, () => {
      expect(problems(`${take}\n`)).toContain("destructuring");
    });
});

describe("a global, a root or a loader taken as a value", () => {
  const problems = (program: string) =>
    artifactProblems(artifact(undefined, program)).join("\n");

  for (const take of [
    'const g = globalThis; await g.Bun.fetch("http://x");',
    'const g = self; g.Bun.fetch("http://x");',
    "const b = globalThis.Bun; b.version;",
    'const load = import.meta.require; load("node:worker_threads");',
    'const load = require; load("node:net");',
    "const meta = import.meta; meta.require;",
    "const p = process; p.env;",
    "const name = 'x'; globalThis[name];",
  ])
    test(`${take} is rejected`, () => {
      expect(problems(`${take}\n`)).toContain("uses it as a value");
    });

  for (const take of [
    "const m = require.main; m.id;",
    "let m; m = process.mainModule;",
    "const { require: load } = module;",
  ])
    test(`${take} is rejected`, () => {
      expect(problems(`${take}\n`)).toContain("uses it as a value");
    });

  test("a loader's name on any other object is an ordinary property", () => {
    expect(
      problems(
        "const config = { require: true, createRequire: 1 };\nconsole.log(config.require, config.createRequire, config.getBuiltinModule?.());\n",
      ),
    ).toBe("");
  });

  for (const load of [
    'require.main.require("node:net");',
    'process.mainModule.require("node:net");',
    'module.parent.require("node:net");',
    'require.main.children[0].require("node:net");',
    'require.cache["x"].require("node:net");',
    'module.parent.children[0].require("node:net");',
    'module.constructor._load("bun");',
    'require.main.constructor._load("bun");',
    'module.constructor.prototype.require("node:net");',
    'require.main.constructor.prototype.require("node:net");',
    'module.__proto__.require("node:net");',
    "const load = module.constructor.prototype.require;",
    'globalThis.process.getBuiltinModule("node:net");',
    'module.require("node:net");',
    "const get = process.getBuiltinModule;",
    "const b = process.binding;",
  ])
    test(`${load} is rejected`, () => {
      expect(problems(`${load}\n`)).toContain("loads a module");
    });

  test("a loader reached by a computed member is rejected", () => {
    expect(
      problems('const k = "main"; require[k].require("bun");\n'),
    ).toContain("reads Bun by a computed name");
  });

  test("a module object reached through a collection or constructor is not handed to a parameter", () => {
    for (const reach of [
      "require.main.children[0]",
      'require.cache["x"]',
      "module.children[0]",
      "module.parent.children[0]",
      "module.constructor",
    ])
      expect(
        problems(
          `function f(module) { const m = module; return m.require("bun"); }\nf(${reach});\n`,
        ),
      ).toContain("uses it as a value");
  });

  test("a collection's length and indices are not module objects", () => {
    expect(
      problems(
        "console.log(module.children.length, [...module.children.keys()]);\n",
      ),
    ).toBe("");
  });

  test("reaching through a module collection as a value is rejected", () => {
    expect(
      problems('module.children.find(Boolean).require("bun");\n'),
    ).toContain("uses it as a value");
    expect(problems("module.children;\n")).toContain("uses it as a value");
    expect(problems("Object.values(require.cache);\n")).toContain(
      "uses it as a value",
    );
  });

  for (const load of [
    'import p from "node:process"; p.getBuiltinModule("node:vm");',
    'import * as p from "process"; p.mainModule.require("node:vm");',
    'import { getBuiltinModule as get } from "node:process"; get("node:vm");',
    'require("node:process").getBuiltinModule("node:vm");',
    'const p = await import("process"); p.default;',
  ])
    test(`${load} is rejected: the process module is not on the list`, () => {
      expect(problems(`${load}\n`)).toContain("only these built-in modules");
    });

  test("a parameter named module is not the runtime's module", () => {
    expect(
      problems(
        "function f(module) { const copy = module; return () => { let again; again = module; return [copy, again]; }; }\nf(1);\n",
      ),
    ).toBe("");
    expect(
      problems("function f(module) { return module; }\nconst m = module;\n"),
    ).toContain("uses it as a value");
  });

  for (const param of [
    "module = {}",
    "...module",
    "{ module }",
    "[module]",
    "{ a: [...module] }",
  ])
    test(`a module bound by the parameter ${param} is not the runtime's`, () => {
      expect(
        problems(
          `function f(${param}) { const copy = module; return copy; }\nf({});\n`,
        ),
      ).toBe("");
    });

  test("a parameter's method or computed member is an ordinary read", () => {
    expect(
      problems(
        'function f(module, k) { return [module.require("field"), module.createRequire, module[k], module.parent.require(k)]; }\nf({});\n',
      ),
    ).toBe("");
  });

  test("comparing the runtime's module passes", () => {
    expect(problems("console.log(require.main === module);\n")).toBe("");
  });

  test("a default naming module does not make it a parameter", () => {
    expect(
      problems('function f(x = 1) { module.require("node:net"); }\n'),
    ).toContain("loads a module");
  });

  for (const hand of [
    "(function (module) { return module; })(module);",
    "new Thing(require.main);",
    "function f(module = require.main) { return module; }",
    "function get() { return require.main; } ((module) => module.require('node:vm'))(get());",
    "function f(module) { const m = module; return m.require('bun'); } f(require.main);",
    "const all = [module];",
    "const box = { at: process.mainModule };",
    "const either = module || {};",
  ])
    test(`${hand} hands the runtime's module to another name`, () => {
      expect(problems(`${hand}\n`)).toContain("uses it as a value");
    });

  for (const own of [
    "function f(list) { const module = list.find(Boolean); if (!module) return; return module; }",
    "function f(list) { var module = list[0]; return [module]; }",
    "for (const module of [1]) console.log(module);",
    "try { f(); } catch (module) { console.log(module); }",
    "{ let self = 1; console.log(self); }",
    "class A { m() { const global = 2; return global; } }",
    "const process = 3; console.log(process);",
    'import { join as self } from "node:path"; console.log(self);',
    "export {}; var module = 1; console.log(module);",
    "var Bun = { fetch() {} }; Bun.fetch();",
    "const module = 1; console.log({ module });",
    "const [self] = [1]; const { module = self } = {}; console.log({ module, self });",
    'import { self } from "node:path"; export { self };',
    "function f(process = 1) { var process; return process; }",
    "function Bun() {} Bun.fetch();",
  ])
    test(`${own} declares a name of its own`, () => {
      expect(problems(`${own}\n`)).toBe("");
    });

  for (const beside of [
    "function f() { const module = 1; return module; } const m = module;",
    "{ const module = 1; } const m = module;",
    "function f(process) { return process; } const p = globalThis.process;",
  ])
    test(`${beside} still hands over the runtime's object`, () => {
      expect(problems(`${beside}\n`)).toContain("uses it as a value");
    });

  test("a CommonJS var declaration retains the runtime's module", () => {
    const dir = artifact(undefined, "var module; const m = module;\n", {
      ...MANIFEST,
      type: "commonjs",
    });
    expect(artifactProblems(dir).join("\n")).toContain("uses it as a value");
  });

  for (const outside of [
    'function f(x = Bun.fetch("u")) { var Bun; return x; }',
    'function f(x = () => Bun.fetch("u")) { var Bun; return x; }',
    'function f() { class C { static { var Bun; } } return Bun.fetch("u"); }',
    'switch (await Bun.fetch("u")) { default: let Bun; }',
  ])
    test(`${outside} reads the runtime's Bun outside the declaration's scope`, () => {
      expect(problems(`${outside}\n`)).toContain("uses Bun.fetch");
    });

  test("negating the runtime's module passes", () => {
    expect(problems("if (!module) console.log(1);\n")).toBe("");
  });

  test("members read by their literal names pass", () => {
    expect(
      problems(
        "console.log(process.argv[2], process.env.X, globalThis.Bun.version, typeof require, import.meta.url);\n",
      ),
    ).toBe("");
  });
});
