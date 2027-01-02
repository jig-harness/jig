// The launcher of the standalone harness, run on an installation made in a
// scratch home: what it starts, what it refuses, and that a refusal starts
// nothing with the caller's arguments. The harness is a small shell program
// that records each start; `starts` names them in order.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type LaunchRequest, launch } from "../standalone-harness.ts";
import {
  developmentAdvice,
  SOURCE_VERSION,
} from "../standalone-harness-release.ts";
import { harnessEnvironment } from "../standalone-harness-session.ts";
import {
  type Installation,
  type InstallOptions,
  install as installWith,
  type ManifestBody,
  ON_WINDOWS,
  PLATFORM,
  READY,
  removeInstallations,
  sha256,
  signedManifest,
  signer,
  TRUSTED,
} from "./standalone-harness-fixture.ts";

const RUN: LaunchRequest = {
  required: ["harness.handshake"],
  args: ["run", "do-item", "12"],
};

afterEach(removeInstallations);

type Install = (options?: InstallOptions) => Installation;

/** The same tests on a release this launcher knows whole and on one that also lists a tool it does not know. */
function inEachRelease(name: string, tests: (install: Install) => void): void {
  describe.skipIf(ON_WINDOWS).each([
    [name, false],
    [`${name}, of a release with a tool unknown here`, true],
  ])("%s", (_name, isNewer) =>
    tests((options) => installWith({ ...options, isNewer })),
  );
}

/** Launches and expects the refusal, with its reason and exactly the starts it allows. */
async function expectRefusal(
  home: Installation,
  reason: RegExp,
  starts: string[] = [],
  request: LaunchRequest = RUN,
): Promise<void> {
  const outcome = await launch(request, home.place);
  expect(outcome).toMatchObject({
    ok: false,
    failure: {
      code: "version-incompatible",
      reason: expect.stringMatching(reason),
    },
  });
  expect(home.starts).toEqual(starts);
}

inEachRelease("an installed harness", (install) => {
  test("confirms itself, then runs with the arguments and gives its exit code", async () => {
    const home = install();
    expect(await launch(RUN, home.place)).toEqual({ ok: true, value: 7 });
    expect(home.starts).toEqual(["stdio", "run"]);
    expect(home.args).toEqual(["run", "do-item", "12"]);
  });

  test("gets arguments a shell would read exactly as they were given", async () => {
    const home = install();
    const args = [
      "run",
      "$(touch pwned)",
      "`id`; echo x && y | z > out",
      "*",
      "two words",
      "",
      "--",
      "line\nbreak",
      `"'\\`,
    ];
    expect(await launch({ ...RUN, args }, home.place)).toMatchObject({
      ok: true,
    });
    expect(home.args).toEqual(args);
  });

  test("runs without any variable that loads code into it", async () => {
    const home = install();
    const loaders = [
      "BUN_OPTIONS",
      "BUN_BE_BUN",
      "BUN_INSPECT_PRELOAD",
      "BUN_JSC_useJIT",
      "BUN_CONFIG_REGISTRY",
      "NODE_OPTIONS",
      "NODE_PATH",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "LD_AUDIT",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_LIBRARY_PATH",
    ];
    const env = {
      ...home.place.env,
      ...Object.fromEntries(loaders.map((name) => [name, ""])),
      KEPT: "yes",
    };
    expect(await launch(RUN, { ...home.place, env })).toMatchObject({
      ok: true,
    });
    for (const start of ["stdio", "run"] as const) {
      const names = home.variables(start);
      expect(names).toContain("KEPT");
      expect(names.filter((name) => loaders.includes(name))).toEqual([]);
    }
  });

  test("is found without PATH, whose jig, sh and bun never run", async () => {
    const home = install();
    const decoys = join(home.root, "decoys");
    mkdirSync(decoys);
    for (const name of ["jig", "sh", "bun", "env", "node"])
      writeFileSync(
        join(decoys, name),
        `#!/bin/sh\nprintf '${name}\\n' >> '${join(home.root, "decoy-ran")}'\n`,
        { mode: 0o755 },
      );
    const place = {
      ...home.place,
      env: { ...home.place.env, PATH: decoys },
    };
    expect(await launch(RUN, place)).toMatchObject({ ok: true });
    rmSync(home.recordPath);
    expect(await launch(RUN, place)).toMatchObject({ ok: false });
    expect(() => readFileSync(join(home.root, "decoy-ran"))).toThrow("ENOENT");
  });

  test("that a signal ended gives 128 and the signal's number", async () => {
    const home = install();
    const request = { ...RUN, args: ["run", "signal"] };
    expect(await launch(request, home.place)).toEqual({ ok: true, value: 143 });
  });
});

inEachRelease("a harness the caller names", (install) => {
  const named = (home: Installation) => ({
    path: home.binary,
    digest: sha256(readFileSync(home.binary)),
    manifestPath: home.manifestPath,
    trustedKey: TRUSTED.publicKey,
  });

  test("runs when it is the installed one", async () => {
    const home = install();
    const request = { ...RUN, named: named(home) };
    expect(await launch(request, home.place)).toEqual({ ok: true, value: 7 });
    expect(home.starts).toEqual(["stdio", "run"]);
  });

  test.each<[string, RegExp, (home: Installation) => object]>([
    [
      "another digest",
      /does not match the installation record/,
      () => ({ digest: sha256("x") }),
    ],
    [
      "another key",
      /does not match the installation record/,
      () => ({ trustedKey: signer().publicKey }),
    ],
    [
      "a byte-identical copy at a different path",
      /does not match the installation record/,
      (home) => {
        const path = join(home.root, "copy");
        writeFileSync(path, readFileSync(home.binary), { mode: 0o755 });
        return { path };
      },
    ],
  ])("is refused with %s", async (_what, reason, change) => {
    const home = install();
    const request = { ...RUN, named: { ...named(home), ...change(home) } };
    await expectRefusal(home, reason, [], request);
  });
});

inEachRelease("a file the harness is started from", (install) => {
  const FILES = [
    ["the installation record", "recordPath"],
    ["the release manifest", "manifestPath"],
    ["the harness", "binary"],
  ] as const;

  test.each(FILES)("%s that is missing is refused", async (what, file) => {
    const home = install();
    rmSync(home[file]);
    await expectRefusal(
      home,
      // Without the record nothing is installed, and this is the plugin of `main`.
      file === "recordPath"
        ? /development plugin.* channel stable/
        : new RegExp(`${what} .* does not exist`),
    );
  });

  test.each(FILES)(
    "%s that is a symbolic link is refused",
    async (what, file) => {
      const home = install();
      const elsewhere = `${home[file]}.real`;
      renameSync(home[file], elsewhere);
      symlinkSync(elsewhere, home[file]);
      await expectRefusal(home, new RegExp(`${what} .* is a symbolic link`));
    },
  );

  test.each(FILES)("%s its group may write is refused", async (what, file) => {
    const home = install();
    chmodSync(home[file], file === "binary" ? 0o770 : 0o660);
    await expectRefusal(
      home,
      new RegExp(`${what} .* can be written by its group`),
    );
  });

  test.each(FILES)("%s everyone may write is refused", async (what, file) => {
    const home = install();
    chmodSync(home[file], file === "binary" ? 0o707 : 0o606);
    await expectRefusal(home, new RegExp(`${what} .* or by everyone`));
  });

  test.each(FILES)("%s that is a directory is refused", async (what, file) => {
    const home = install();
    rmSync(home[file]);
    mkdirSync(home[file]);
    await expectRefusal(home, new RegExp(`${what} .* is not a regular file`));
  });

  test.skipIf(process.getuid?.() === 0)(
    "that belongs to another user is refused",
    async () => {
      const home = install();
      const other = (process.getuid?.() ?? 0) + 1;
      const uid = spyOn(process, "getuid").mockReturnValue(other);
      try {
        await expectRefusal(home, /record .* belongs to another user/);
      } finally {
        uid.mockRestore();
      }
    },
  );

  test("inside a checkout is refused", async () => {
    const home = install();
    mkdirSync(join(home.root, "home", ".git"));
    await expectRefusal(home, /record .* lies in the checkout/);
  });

  test("a folder above that its group can write is refused", async () => {
    const exposed = mkdtempSync(join(realpathSync("/tmp"), "jig-exposed-"));
    chmodSync(exposed, 0o775);
    try {
      const home = install({ parent: exposed });
      chmodSync(home.root, 0o775);
      await expectRefusal(
        home,
        /record .* has a folder that can be written by its group/,
      );
    } finally {
      rmSync(exposed, { recursive: true, force: true });
    }
  });

  test("a private folder below one its group can write is refused", async () => {
    const exposed = mkdtempSync(join(realpathSync("/tmp"), "jig-exposed-"));
    chmodSync(exposed, 0o775);
    try {
      const home = install({ parent: exposed });
      await expectRefusal(
        home,
        /record .* has a folder that can be written by its group/,
      );
    } finally {
      rmSync(exposed, { recursive: true, force: true });
    }
  });

  test.each([
    ["that stands in a checkout", "clone/linked", "home/.jig", "clone"],
    ["into a checkout", "linked", "home/.jig", "home"],
  ])("reached through a link %s is refused", async (_what, link, to, clone) => {
    const home = install();
    mkdirSync(join(home.root, clone, ".git"), { recursive: true });
    symlinkSync(join(home.root, to), join(home.root, link));
    const env = { ...home.place.env, JIG_HOME: join(home.root, link) };
    expect(await launch(RUN, { ...home.place, env })).toMatchObject({
      ok: false,
      failure: {
        reason: expect.stringMatching(/record .* lies in the checkout/),
      },
    });
    expect(home.starts).toEqual([]);
  });

  test("below the working directory is refused", async () => {
    const home = install();
    const place = { ...home.place, cwd: join(home.root, "home") };
    expect(await launch(RUN, place)).toMatchObject({
      ok: false,
      failure: {
        reason: expect.stringMatching(/lies in the working directory/),
      },
    });
    expect(home.starts).toEqual([]);
  });

  test("whose record names dependency directories is read as it is", async () => {
    const home = install({
      record: (body) => ({
        ...body,
        dependencyDirs: ["node_modules", ".venv"],
      }),
    });
    expect(await launch(RUN, home.place)).toEqual({ ok: true, value: 7 });
  });

  test.each([
    ["a path", ["a/b"]],
    ["a parent", [".."]],
    ["the git directory in any letter case", [".GiT"]],
    ["a name twice", ["node_modules", "node_modules"]],
    ["a name too long", ["a".repeat(65)]],
  ])(
    "whose record names %s as a dependency directory is refused",
    async (_name, dirs) => {
      const home = install({
        record: (body) => ({ ...body, dependencyDirs: dirs }),
      });
      await expectRefusal(home, /not in the form this launcher reads/);
    },
  );

  test("whose path in the record is relative is refused", async () => {
    const home = install({
      record: (body) => ({
        ...body,
        harness: { ...body.harness, path: "release/jig" },
      }),
    });
    await expectRefusal(home, /the path of the harness is not absolute/);
  });

  test("the harness swapped for another program is refused", async () => {
    const home = install();
    appendFileSync(home.binary, "# another program\n");
    await expectRefusal(home, /the harness .* has the digest/);
  });

  test("the manifest changed after the install is refused", async () => {
    const home = install();
    appendFileSync(home.manifestPath, "\n");
    await expectRefusal(home, /manifest .* has the digest/);
  });
});

inEachRelease("a release manifest", (install) => {
  const stranger = signer();
  /** The list with its harness's files changed. */
  const withFiles = (files: object[]) => (body: ManifestBody) => ({
    ...body,
    parts: { ...body.parts, jig: { ...body.parts.jig, files } },
  });
  const file = (name: string, platform: string) => ({
    name,
    platform,
    digest: sha256(name),
    size: 1024,
  });

  test.each<[string, RegExp, InstallOptions]>([
    [
      "altered under its old signature",
      /signature that does not verify/,
      {
        signed: (body) =>
          signedManifest(body).replace('"sequence":3', '"sequence":4'),
        record: (body) => ({ ...body, sequence: 4 }),
      },
    ],
    [
      "signed with a key this machine does not trust",
      /key this machine does not trust/,
      { signed: (body) => signedManifest(body, stranger) },
    ],
    [
      "signed with another key in the trusted key's name",
      /signature that does not verify/,
      { signed: (body) => signedManifest(body, stranger, TRUSTED) },
    ],
    ...["AAAA", "!", "A".repeat(128), `${"A".repeat(86)}==`].map(
      (value): [string, RegExp, InstallOptions] => [
        `whose signature is ${value.length} other characters`,
        /signature that does not verify|not in the form/,
        {
          signed: (body) =>
            signedManifest(body).replace(
              /"value":"[^"]*"/,
              `"value":"${value}"`,
            ),
        },
      ],
    ),
    [
      "without a build for this platform",
      /names no harness build for/,
      { manifest: withFiles([file("jig-plan9-mips", "plan9-mips")]) },
    ],
    [
      "with two builds for this platform",
      /does not name the files of the jig once each/,
      {
        manifest: withFiles([file("x", PLATFORM), file("y", PLATFORM)]),
      },
    ],
    [
      "whose build is another program",
      /names another harness build/,
      { manifest: withFiles([file("x", PLATFORM)]) },
    ],
    [
      "of another protocol version",
      /speaks protocol version 2/,
      { manifest: (body) => ({ ...body, protocolVersion: 2 }) },
    ],
    [
      "of another release than the record's",
      /name different releases/,
      { manifest: (body) => ({ ...body, sequence: 4 }) },
    ],
    [
      "numbered zero",
      /manifest .* is not in the form/,
      { manifest: (body) => ({ ...body, sequence: 0 }) },
    ],
    [
      "that is no JSON",
      /manifest .* is not JSON/,
      { signed: () => "sequence: 3" },
    ],
    [
      "without an operation its plugin needs",
      /its plugin needs review\.respond, which its harness does not offer/,
      {
        manifest: (body) => ({
          ...body,
          operations: body.operations.filter((n) => n !== "review.respond"),
          parts: {
            ...body.parts,
            plugin: { ...body.parts.plugin, requires: ["review.respond"] },
          },
        }),
      },
    ],
    [
      // A skill's own text starts it, and no code of the plugin names it.
      "without a script that this copy's skills start",
      /does not offer skill\.resolve-review-comments\.resolve-thread; run: jig upgrade --release <release folder>$/,
      {
        manifest: (body) => ({
          ...body,
          operations: body.operations.filter(
            (name) => name !== "skill.resolve-review-comments.resolve-thread",
          ),
        }),
      },
    ],
    [
      "that pins no plugin for the tool the record names",
      /pins no plugin for claude-code/,
      {
        manifest: (body) => ({
          ...body,
          parts: {
            ...body.parts,
            plugin: { ...body.parts.plugin, tools: ["codex"] },
          },
        }),
      },
    ],
  ])("%s is refused", async (_what, reason, options) => {
    await expectRefusal(install(options), reason);
  });

  test("without an operation the caller needs is refused", async () => {
    const request = { ...RUN, required: ["harness.handshake", "ci.repair"] };
    await expectRefusal(install(), /does not offer ci\.repair/, [], request);
  });

  test("with a field this launcher does not know, signed with the rest, starts the harness", async () => {
    const home = install({
      manifest: (body) => ({ ...body, extra: { of: ["a later release"] } }),
    });
    expect(await launch(RUN, home.place)).toMatchObject({ ok: true });
  });
});

describe.skipIf(ON_WINDOWS)("a plugin with no harness installed", () => {
  /** What a copy of the plugin that says `version` tells this person. */
  const told = (home: Installation, version: string): string | null => {
    const plugin = join(home.root, "plugin");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(plugin, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "jig", version }),
    );
    return developmentAdvice(home.place.env, plugin);
  };

  test("is told apart by its version: only the one on main names the way to stable", () => {
    const home = installWith();
    rmSync(home.recordPath);
    const advice = told(home, SOURCE_VERSION);
    expect(advice).toContain(
      "claude plugin install jig --marketplace https://github.com/jig-harness/jig.git#stable",
    );
    expect(advice).toContain(
      "codex plugin marketplace add https://github.com/jig-harness/jig.git --ref stable",
    );
    for (const version of ["0.500.0", `${SOURCE_VERSION}.g${"a".repeat(40)}`])
      expect(told(home, version)).toBeNull();
  });

  test("leaves a record that cannot be looked for to the reading that says why", async () => {
    const home = installWith();
    const jigHome = join(home.recordPath, "..", "..");
    rmSync(jigHome, { recursive: true });
    writeFileSync(jigHome, "a file where a folder belongs");
    expect(told(home, SOURCE_VERSION)).toBeNull();
    await expectRefusal(home, /cannot be read \(ENOTDIR\)/);
  });

  test("says nothing once a harness is installed", () => {
    expect(told(installWith(), SOURCE_VERSION)).toBeNull();
  });
});

describe.skipIf(ON_WINDOWS)(
  "an installation from before the first release",
  () => {
    test("is told to install anew, and that the enrollment stays", async () => {
      const home = installWith({
        signed: (body) =>
          JSON.stringify({
            schema: "jig-release-manifest/v1",
            manifest: { sequence: body.sequence },
          }),
      });
      await expectRefusal(
        home,
        /^this installation was made before .* remove .*installation\.json and install jig anew\. The machine stays enrolled with its hub$/,
      );
    });
  },
);

describe.skipIf(ON_WINDOWS)("a tool this launcher does not know", () => {
  const listing = (...tools: unknown[]) =>
    installWith({
      manifest: (body) => ({
        ...body,
        parts: { ...body.parts, plugin: { ...body.parts.plugin, tools } },
      }),
    });
  const recorded = (id: string, change: object = {}) =>
    installWith({
      isNewer: true,
      record: (body) => ({
        ...body,
        tools: body.tools.map((tool) => ({ ...tool, id, ...change })),
      }),
    });

  test.each(["x", "next-tool", "tool2-next", "a".repeat(64)])(
    "is passed over by the name %s, before and after the known one",
    async (id) => {
      for (const tools of [
        [id, "claude-code"],
        ["claude-code", id],
      ])
        expect(await launch(RUN, listing(...tools).place)).toEqual({
          ok: true,
          value: 7,
        });
    },
  );

  test.each([
    "",
    "Claude-Code",
    "next tool",
    "next_tool",
    "next.tool",
    "next/tool",
    "../codex",
    "2next",
    "-next",
    "next-",
    "next--tool",
    "next\n",
    "n\u0435xt",
    7,
    null,
    "claude-code",
  ])("with %j for a name is refused", async (id) => {
    await expectRefusal(
      listing("claude-code", id),
      /manifest .* is not in the form/,
    );
  });

  test("does not stand in for the one the record names", async () => {
    const home = listing("claude-code-next");
    await expectRefusal(home, /pins no plugin for claude-code$/);
  });

  test("is refused in one sentence when the harness was installed for no other", async () => {
    await expectRefusal(
      recorded("next-tool"),
      /^the harness was installed for next-tool, and this launcher knows only claude-code and codex$/,
    );
  });

  test("beside a known one in the record is passed over", async () => {
    const home = installWith({
      isNewer: true,
      record: (body) => ({
        ...body,
        tools: body.tools.flatMap((tool) => [
          { ...tool, id: "next-tool" },
          tool,
        ]),
      }),
    });
    expect(await launch(RUN, home.place)).toEqual({ ok: true, value: 7 });
  });

  test.each([
    ["a name that is none", "Next Tool", {}],
    ["a digest that is none", "next-tool", { programDigest: "sha256:1" }],
  ])("in the record with %s is refused", async (_what, id, change) => {
    await expectRefusal(recorded(id, change), /record .* is not in the form/);
  });
});

inEachRelease("an installation record", (install) => {
  /** The record after an update of the client, on the entry of a tool known here and of one that is not. */
  const updated =
    (change: object): NonNullable<InstallOptions["record"]> =>
    (body) => ({
      ...body,
      tools: body.tools.flatMap((tool) => [
        { ...tool, ...change },
        { ...tool, id: "next-tool", ...change },
      ]),
    });
  test.each<[string, InstallOptions["record"]]>([
    [
      "another schema",
      (body) => ({ ...body, schema: "jig-harness-installation/v3" }),
    ],
    ["no trusted key", ({ trustedKey: _, ...body }) => body],
    [
      "a digest that is none",
      (body) => ({ ...body, harness: { ...body.harness, digest: "sha256:1" } }),
    ],
    ["the number zero", (body) => ({ ...body, sequence: 0 })],
    ["an empty client version", updated({ clientVersion: "" })],
    ["a client version with a space", updated({ clientVersion: "2.1 beta" })],
    ["a client version that is a number", updated({ clientVersion: 2 })],
    ["no client version but the field", updated({ clientVersion: null })],
  ])("with %s is refused", async (_what, record) => {
    await expectRefusal(
      install(record === undefined ? {} : { record }),
      /record .* is not in the form/,
    );
  });

  // After a way back the record can be the work of a later release.
  test.each<[string, NonNullable<InstallOptions["record"]>]>([
    ["of its own", (body) => ({ ...body, note: "x" })],
    ["in a tool's entry", updated({ clientDigest: sha256("x") })],
    [
      "in the program's entry",
      (body) => ({ ...body, harness: { ...body.harness, builtAt: 1 } }),
    ],
  ])(
    "with a field %s that this launcher does not know starts the harness",
    async (_what, record) => {
      expect(await launch(RUN, install({ record }).place)).toEqual({
        ok: true,
        value: 7,
      });
    },
  );

  test("with the version of an updated client starts the harness", async () => {
    const home = install({ record: updated({ clientVersion: "2.1.300" }) });
    expect(await launch(RUN, home.place)).toEqual({ ok: true, value: 7 });
  });

  test("that is no JSON is refused without showing what it holds", async () => {
    const home = install();
    writeFileSync(home.recordPath, "token=s3cret");
    const outcome = await launch(RUN, home.place);
    expect(outcome).toMatchObject({
      ok: false,
      failure: {
        reason: expect.stringMatching(/record .* is not JSON$/),
        cause: expect.any(SyntaxError),
      },
    });
    expect(JSON.stringify(outcome)).not.toContain("s3cret");
    expect(home.starts).toEqual([]);
  });
});

inEachRelease("the handshake", (install) => {
  const padded = (bytes: number) => `${READY.replace(/printf .*$/, "")}
printf '%s' "$reply"
printf "%$((${bytes} - \${#reply} - 1))s\\n" ''`;

  test.each<[string, RegExp, string]>([
    [
      "that is not JSON",
      /did not answer .* with its reply/,
      "printf 'ready\\n'",
    ],
    [
      "that is another message",
      /did not answer .* with its reply/,
      `printf '{"kind":"harness.ready"}\\n'`,
    ],
    [
      "with a field the protocol does not have",
      /did not answer .* with its reply/,
      READY.replace('"v":1', '"v":1,"extra":1'),
    ],
    [
      "with no newline",
      /did not answer .* with its reply/,
      `${READY.replace("%s\\n", "%s")}\nexit 0`,
    ],
    [
      "with a second line",
      /did not answer .* with its reply/,
      `${READY}\nprintf 'hello\\n'`,
    ],
    ["of nothing", /did not answer .* with its reply/, "exit 0"],
    [
      "that never came because it failed",
      /ended the handshake with exit 134$/,
      "exit 134",
    ],
    [
      "that never came because a signal ended it",
      /ended the handshake by the signal SIGKILL$/,
      "kill -KILL $$",
    ],
    [
      "that a signal cut short",
      /ended the handshake by the signal SIGTERM$/,
      "printf '{\"kind\":'; kill -TERM $$",
    ],
    ["one byte past the limit", /more than 16384 bytes/, padded(16 * 1024 + 1)],
    [
      "to another message",
      /answered another message/,
      READY.replace("'$id'", "other"),
    ],
    [
      "of another program",
      /answered has the digest sha256:0/,
      READY.replace("'$digest'", `sha256:${"0".repeat(64)}`),
    ],
    [
      "of another protocol version",
      /speaks protocol version 2/,
      READY.replace('"protocolVersion":1', '"protocolVersion":2'),
    ],
    [
      "that is not ready",
      /not ready/,
      READY.replace('"ready":true', '"ready":false'),
    ],
    [
      "that ends with a failure",
      /ended the handshake with exit 3/,
      `${READY}\nexit 3`,
    ],
    [
      "that is the protocol's error",
      /refused the handshake \(version-incompatible\): reinstall/,
      `printf '{"kind":"error","v":1,"id":"e","payload":{"code":"version-incompatible","reason":"reinstall"}}\\n'; exit 4`,
    ],
  ])("answer %s is refused", async (_what, reason, reply) => {
    await expectRefusal(install({ reply }), reason, ["stdio"]);
  });

  test("answer of exactly the limit is read", async () => {
    const home = install({ reply: padded(16 * 1024) });
    expect(await launch(RUN, home.place)).toMatchObject({ ok: true });
  });

  test("sends the entire handshake input without waiting for a reply", async () => {
    const home = install({ reply: `IFS= read -r extra && exit 3\n${READY}` });
    expect(await launch(RUN, home.place)).toEqual({ ok: true, value: 7 });
    expect(home.starts).toEqual(["stdio", "run"]);
  });

  test("the default deadline allows a slow handshake to finish", async () => {
    // The fixture replies, then takes longer than two seconds to exit.
    const home = install({ reply: `${READY}\nexec /bin/sleep 3` });
    const { cwd, env } = home.place;
    expect(await launch(RUN, { cwd, env })).toEqual({ ok: true, value: 7 });
    expect(home.starts).toEqual(["stdio", "run"]);
  }, 15_000);

  test.each([
    ["does not answer", "exec /bin/sleep 600"],
    ["answers and does not end", `${READY}\nexec /bin/sleep 600`],
  ])("with a harness that %s ends at the limit", async (_what, reply) => {
    const home = install({ reply });
    const outcome = await launch(RUN, { ...home.place, handshakeMs: 200 });
    expect(outcome).toMatchObject({
      ok: false,
      failure: { reason: expect.stringMatching(/within 0\.2 s/) },
    });
    expect(home.starts).not.toContain("run");
  });

  test("with a file that cannot be started is refused", async () => {
    const home = install();
    chmodSync(home.binary, 0o600);
    await expectRefusal(home, /could not be started \(EACCES\)$/);
  });

  test("with a harness that cannot be started again for the work is refused", async () => {
    const home = install({ reply: `${READY}\n/bin/chmod 600 "$0"` });
    expect(await launch(RUN, home.place)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringMatching(/started \(EACCES\)$/) },
    });
    expect(home.starts).toEqual(["stdio"]);
  });
});

test("the loader's variables are found in any case on Windows", () => {
  const env = {
    Bun_Options: "a",
    node_options: "b",
    Ld_Preload: "c",
    Path: "d",
  };
  expect(harnessEnvironment(env, "win32")).toEqual({ Path: "d" });
  expect(harnessEnvironment(env, "linux")).toEqual(env);
});
