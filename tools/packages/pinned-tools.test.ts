import { afterAll, describe, expect, test } from "bun:test";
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
  resolvePinnedTools,
} from "../../packages/protocol/src/pinned-tools.ts";

describe("mise-pinned tools", () => {
  let scratch: string;
  const made = () => {
    scratch = mkdtempSync(join(tmpdir(), "jig-pinned-tools-"));
    return scratch;
  };
  afterAll(() => {
    if (scratch !== undefined)
      rmSync(scratch, { recursive: true, force: true });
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
      '[tools]\nfallow = "2.71.0"\n',
    );
    const read = readPinnedTools(join(dir, "repo"));
    expect(read).toEqual({
      ok: true,
      tools: [
        { name: "biome", version: "2.1.3", source: ".mise.toml" },
        { name: "fallow", version: "2.71.0", source: "mise.toml" },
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
    install("fallow", "2.70.0");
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
      realpathSync(join(data, "installs", "fallow", "2.70.0")),
    );
    expect(describePinnedTools(resolved.missing)).toBe(
      "missing 1.0.0 (.mise.toml), bun 9.9.9 (.mise.toml)",
    );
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
