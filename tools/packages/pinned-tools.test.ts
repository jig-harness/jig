import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  describePinnedTools,
  miseInstallsDir,
  parsePinnedTools,
  readPinnedTools,
  readPinnedToolsWith,
  resolvePinnedTools,
} from "../../packages/protocol/src/pinned-tools.ts";

describe("mise-pinned tools", () => {
  let scratch: string | undefined;
  const made = () => {
    scratch = mkdtempSync(join(tmpdir(), "jig-pinned-tools-"));
    return scratch;
  };
  afterEach(() => {
    if (scratch !== undefined)
      rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  test("reads the pinned tools of a mise file and ignores floating ones", () => {
    const parsed = parsePinnedTools(
      [
        "[tools]",
        'biome = "2.1.3"',
        '"github:fallow-rs/fallow" = "2.70.0"',
        'node = { version = "22.1.0" }',
        'bun = "latest"',
        "lefthook = false",
        "",
      ].join("\n"),
      ".mise.toml",
    );
    expect(parsed).toEqual({
      ok: true,
      tools: [
        { name: "biome", version: "2.1.3", source: ".mise.toml" },
        {
          name: "github:fallow-rs/fallow",
          version: "2.70.0",
          source: ".mise.toml",
        },
        { name: "node", version: "22.1.0", source: ".mise.toml" },
      ],
    });
    expect(parsePinnedTools("[tools\n")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not TOML"),
    });
    expect(parsePinnedTools("gates = 1\n")).toEqual({ ok: true, tools: [] });
  });

  test("refuses a tools table of another kind", () => {
    expect(parsePinnedTools("tools = 1")).toEqual({
      ok: false,
      reason: '"tools" is not a table',
    });
    expect(parsePinnedTools("tools = [1]")).toEqual({
      ok: false,
      reason: '"tools" is not a table',
    });
  });

  test("reads the mise files at a directory top, refusing a link or bad file", () => {
    const dir = made();
    mkdirSync(join(dir, "repo"));
    writeFileSync(
      join(dir, "repo", ".mise.toml"),
      '[tools]\nbiome = "2.1.3"\nfallow = "2.70.0"\n',
    );
    writeFileSync(
      join(dir, "repo", "mise.toml"),
      '[tools]\nfallow = "2.71.0"\nnode = "22"\n',
    );
    const read = readPinnedTools(join(dir, "repo"));
    expect(read).toEqual({
      ok: true,
      tools: [
        { name: "biome", version: "2.1.3", source: ".mise.toml" },
        { name: "fallow", version: "2.70.0", source: ".mise.toml" },
        { name: "node", version: "22", source: "mise.toml" },
      ],
    });
    const linked = join(dir, "linked");
    mkdirSync(linked);
    writeFileSync(join(dir, "outside.toml"), '[tools]\nbiome = "1"\n');
    symlinkSync(join(dir, "outside.toml"), join(linked, ".mise.toml"));
    expect(readPinnedTools(linked)).toEqual({
      ok: false,
      reason: ".mise.toml is not a regular file",
    });
  });

  test("a .mise.toml pin overrides a mise.toml pin", () => {
    const pins = readPinnedToolsWith((name) => ({
      text:
        name === ".mise.toml"
          ? '[tools]\nbun = "1.5.0"'
          : '[tools]\nbun = "1.4.5"',
    }));
    expect(pins).toMatchObject({
      ok: true,
      tools: [{ name: "bun", version: "1.5.0" }],
    });
  });

  test("all exact versions in a list are pinned, in order", () => {
    expect(
      parsePinnedTools('[tools]\nnode = ["24.24.0", "26.13.0"]'),
    ).toMatchObject({
      ok: true,
      tools: [
        { name: "node", version: "24.24.0" },
        { name: "node", version: "26.13.0" },
      ],
    });
  });

  test("a different installation with the same leaf is not a match for a backend-qualified pin", () => {
    const dir = made();
    const bin = join(dir, "checker", "1.0", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "checker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const tool = { name: "github:example/checker", version: "1.0" };
    expect(resolvePinnedTools([tool], { MISE_INSTALLS_DIR: dir })).toEqual({
      provided: [],
      missing: [tool],
    });
  });

  test("a version directory without the installation cannot provide the pin", () => {
    const dir = made();
    mkdirSync(join(dir, "checker", "1.0"), { recursive: true });
    const tool = { name: "checker", version: "1.0" };
    expect(resolvePinnedTools([tool], { MISE_INSTALLS_DIR: dir })).toEqual({
      provided: [],
      missing: [tool],
    });
  });

  test("finds the host's matching mise installations and names missing ones", () => {
    const dir = made();
    const data = join(dir, "mise");
    const install = (name: string, version: string) => {
      const bin = join(data, "installs", name, version, "bin");
      mkdirSync(bin, { recursive: true });
      const program = join(bin, name);
      writeFileSync(program, "#!/bin/sh\nexit 0\n");
      chmodSync(program, 0o755);
      return join(data, "installs", name, version);
    };
    install("biome", "2.1.3");
    install("github-fallow-rs-fallow", "2.70.0");
    install("bun", "1.5.0");
    const resolved = resolvePinnedTools(
      [
        { name: "biome", version: "2.1.3", source: ".mise.toml" },
        {
          name: "github:fallow-rs/fallow",
          version: "2.70.0",
          source: ".mise.toml",
        },
        { name: "bun", version: "1.5", source: ".mise.toml" },
        { name: "missing", version: "1.0.0", source: ".mise.toml" },
        { name: "bun", version: "9.9.9", source: ".mise.toml" },
      ],
      { MISE_DATA_DIR: data, HOME: dir },
    );
    expect(resolved.provided.map(({ tool }) => tool.name)).toEqual([
      "biome",
      "github:fallow-rs/fallow",
      "bun",
    ]);
    expect(
      resolved.missing.map(({ name, version }) => `${name} ${version}`),
    ).toEqual(["missing 1.0.0", "bun 9.9.9"]);
    const biome = realpathSync(join(data, "installs", "biome", "2.1.3"));
    expect(resolved.provided[0]).toMatchObject({
      installDir: biome,
      at: biome,
      pathDirs: [join(biome, "bin"), biome],
    });
    expect(resolved.provided[1]?.at).toBe(
      realpathSync(join(data, "installs", "github-fallow-rs-fallow", "2.70.0")),
    );
    expect(describePinnedTools(resolved.missing)).toBe(
      "missing 1.0.0 (.mise.toml), bun 9.9.9 (.mise.toml)",
    );
  });

  test("refuses a pin in a form it cannot read", () => {
    expect(parsePinnedTools('[tools]\nnode = ["22.1.0", 20]\n')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('"node"'),
    });
    expect(parsePinnedTools("[tools]\nnode = { os = ['linux'] }\n")).toEqual({
      ok: false,
      reason:
        'the version of "node" in "tools" is in a form that cannot be read',
    });
    expect(parsePinnedTools("[tools]\nnode = 22\n")).toMatchObject({
      ok: false,
    });
  });

  test("finds a backend tool under its kebab-cased name and a partial pin's newest release", () => {
    const dir = made();
    const data = join(dir, "mise");
    const install = (name: string, version: string) => {
      const dir = join(data, "installs", name, version);
      mkdirSync(join(dir, "bin"), { recursive: true });
      writeFileSync(join(dir, "bin", name), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      return realpathSync(dir);
    };
    const fallow = install("github-fallow-rs-fallow", "2.70.0");
    install("node", "22.9.0");
    const newest = install("node", "22.10.1");
    install("node", "20.5.0");
    const resolved = resolvePinnedTools(
      [
        { name: "github:fallow-rs/fallow", version: "2.70.0" },
        { name: "node", version: "22" },
      ],
      { MISE_DATA_DIR: data, HOME: dir },
    );
    expect(resolved.missing).toEqual([]);
    expect(resolved.provided.map(({ installDir }) => installDir)).toEqual([
      fallow,
      newest,
    ]);
  });

  test("keeps paths inside the host's mise installations", () => {
    const dir = made();
    const data = join(dir, "mise");
    mkdirSync(join(data, "installs"), { recursive: true });
    const resolved = resolvePinnedTools(
      [
        { name: "../outside", version: "1.0.0" },
        { name: "biome", version: "../../etc" },
      ],
      { MISE_DATA_DIR: data, HOME: dir },
    );
    expect(resolved.provided).toEqual([]);
    expect(resolved.missing).toHaveLength(2);
  });

  /** An installation of mise's identity layout, with its receipt and version link. */
  const identity = (
    installs: string,
    tool: string,
    hashed: string,
    version: string,
  ): string => {
    const dir = join(installs, hashed);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(installs, tool), { recursive: true });
    writeFileSync(join(dir, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(
      join(dir, ".mise-install.toml"),
      `format = 1\ndir = "${hashed}"\n\n[identity]\nversion = "${version}"\n`,
    );
    symlinkSync(join("..", hashed), join(installs, tool, version));
    return realpathSync(dir);
  };

  test("follows a version link of mise's identity layout to its installation", () => {
    const dir = made();
    const real = identity(dir, "biome", "biome-bfzw53pd", "2.6.11");
    symlinkSync("./2.6.11", join(dir, "biome", "2.6"));
    for (const version of ["2.6.11", "v2.6.11", "2.6", "2"]) {
      const tool = { name: "biome", version };
      expect(resolvePinnedTools([tool], { MISE_INSTALLS_DIR: dir })).toEqual({
        provided: [{ tool, installDir: real, at: real, pathDirs: [real] }],
        missing: [],
      });
    }
  });

  test("refuses a version link that leads to anything but the tool's own identity installation", () => {
    const dir = made();
    const installs = join(dir, "installs");
    identity(installs, "other", "other-abxxdxr3", "3.0.0");
    mkdirSync(join(installs, "checker"));
    const outside = identity(dir, "loose", "loose-hlencrst", "1.0.0");
    const legacy = join(installs, "legacy", "1.0.0");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "legacy"), "", { mode: 0o755 });
    const links = {
      "1.0.0": "../other-abxxdxr3",
      "1.0.1": outside,
      "1.0.2": "../legacy/1.0.0",
      "1.0.3": "../legacy",
      "1.0.4": "..",
    };
    for (const [version, target] of Object.entries(links))
      symlinkSync(target, join(installs, "checker", version));
    const tools = Object.keys(links).map((version) => ({
      name: "checker",
      version,
    }));
    expect(resolvePinnedTools(tools, { MISE_INSTALLS_DIR: installs })).toEqual({
      provided: [],
      missing: tools,
    });
  });

  test("finds a program in the directory that its release archive unpacked to", () => {
    const dir = made();
    const program = (...path: string[]): string => {
      const file = join(dir, ...path);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      return realpathSync(join(file, ".."));
    };
    const shellcheck = program("shellcheck", "0.12.0", "sc-v0.12.0", "sc");
    const gh = program("gh", "2.1.0", "gh_2.1.0_linux", "bin", "gh");
    const uv = program("uv", "0.14.0", "uv-linux", "uv");
    const bins = join(uv, "..", ".mise-bins");
    mkdirSync(bins);
    symlinkSync(join(uv, "uv"), join(bins, "uv"));
    const resolved = resolvePinnedTools(
      [
        { name: "shellcheck", version: "0.12.0" },
        { name: "gh", version: "2.1.0" },
        { name: "uv", version: "0.14.0" },
      ],
      { MISE_INSTALLS_DIR: dir },
    );
    expect(resolved.missing).toEqual([]);
    expect(resolved.provided.map(({ pathDirs }) => pathDirs)).toEqual([
      [shellcheck],
      [gh],
      [bins, join(uv, "..")],
    ]);
  });

  test("finds the installations from the host's environment", () => {
    expect(
      miseInstallsDir({
        MISE_INSTALLS_DIR: "/custom/installs",
        MISE_DATA_DIR: "/ignored",
        HOME: "/home/person",
      }),
    ).toBe(join("/custom/installs"));
    expect(
      miseInstallsDir({ MISE_DATA_DIR: "/data/mise", HOME: "/home/person" }),
    ).toBe(join("/data/mise", "installs"));
    expect(
      miseInstallsDir({
        XDG_DATA_HOME: "/home/person/.local/share",
        HOME: "/home/person",
      }),
    ).toBe(join("/home/person/.local/share", "mise", "installs"));
    expect(miseInstallsDir({ HOME: "/home/person" })).toBe(
      join("/home/person", ".local", "share", "mise", "installs"),
    );
  });
});
