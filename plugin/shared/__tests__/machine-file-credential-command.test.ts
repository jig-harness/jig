/** Where a credential command runs and which program it runs: the home directory, an absolute program, a PATH of absolute entries. */
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  credentialLaunch,
  isRelativeCommandPath,
  trustedCommandEnv,
  trustedSearchPath,
} from "../../../packages/harness/src/shared/machine-file/credential-command.ts";

const RESOLVER = join(
  import.meta.dir,
  "../../../packages/harness/src/shared/machine-file/provider-credential.ts",
);

describe("the credential command's program and search path", () => {
  it("tells a relative command path from a bare name and an absolute path", () => {
    for (const word of ["./op", "bin/op", "../op"])
      expect(isRelativeCommandPath(word)).toBe(true);
    for (const word of ["op", process.execPath])
      expect(isRelativeCommandPath(word)).toBe(false);
  });

  it("keeps only absolute PATH entries outside the resolver's checkout, whatever the variable's letter case", () => {
    const abs = process.execPath.slice(
      0,
      process.execPath.lastIndexOf(process.platform === "win32" ? "\\" : "/"),
    );
    const checkout = import.meta.dir;
    const path = [".", "", "relative/bin", checkout, abs].join(delimiter);
    expect(trustedSearchPath(path, checkout)).toBe(abs);
    expect(trustedCommandEnv({ Path: path, HOME: "h" }, checkout)).toEqual({
      Path: abs,
      HOME: "h",
    });
  });

  it("refuses a relative program and a home that is not absolute before anything runs", () => {
    const relative = credentialLaunch("./op", { PATH: "/usr/bin" }, "/home/me");
    expect(!relative.ok && relative.failure.reason).toContain(
      "must be a bare program name",
    );
    const noHome = credentialLaunch(process.execPath, {}, "relative-home");
    expect(!noHome.ok && noHome.failure.reason).toContain("no home directory");
  });

  it("rejects PATH directories and programs whose canonical targets enter the launch checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-credential-command-links-"));
    try {
      const checkout = join(root, "checkout");
      const outside = join(root, "outside");
      const home = join(root, "home");
      for (const dir of [checkout, outside, home]) mkdirSync(dir);
      const planted = join(checkout, "op");
      writeFileSync(planted, "#!/bin/sh\necho planted\n");
      chmodSync(planted, 0o755);
      const linkedDirectory = join(outside, "linked-bin");
      const linkedProgram = join(outside, "op");
      symlinkSync(checkout, linkedDirectory);
      symlinkSync(planted, linkedProgram);

      expect(trustedSearchPath(linkedDirectory, checkout)).toBe("");
      expect(
        credentialLaunch("op", { PATH: linkedDirectory }, home, checkout),
      ).toMatchObject({ ok: false });
      expect(
        credentialLaunch(linkedProgram, { PATH: outside }, home, checkout),
      ).toMatchObject({ ok: false });

      const trustedProgram = join(outside, "trusted-op");
      writeFileSync(trustedProgram, "#!/bin/sh\necho trusted\n");
      chmodSync(trustedProgram, 0o755);
      const trustedLink = join(outside, "trusted-link");
      symlinkSync(trustedProgram, trustedLink);
      expect(
        credentialLaunch(trustedLink, { PATH: outside }, home, checkout),
      ).toMatchObject({ ok: true, value: { program: trustedProgram } });

      const removedWorkspaceLink = join(root, "removed-workspace");
      symlinkSync(checkout, removedWorkspaceLink);
      rmSync(removedWorkspaceLink);
      expect(
        credentialLaunch(
          trustedProgram,
          { PATH: outside },
          home,
          removedWorkspaceLink,
        ),
      ).toMatchObject({ ok: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a command when an unavailable checkout cannot be verified", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-credential-command-missing-"));
    try {
      const outside = join(root, "outside");
      const home = join(root, "home");
      const missing = join(root, "missing-checkout");
      mkdirSync(outside);
      mkdirSync(home);
      const trusted = join(outside, "op");
      writeFileSync(trusted, "#!/bin/sh\necho trusted\n");
      chmodSync(trusted, 0o755);
      expect(
        credentialLaunch(trusted, { PATH: outside }, home, missing),
      ).toMatchObject({ ok: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a credential command resolved from a checkout", () => {
  it("never runs a program planted in the resolver's start directory, and runs in the home directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "jig-credential-command-"));
    try {
      const start = join(root, "checkout");
      const trusted = join(root, "trusted-bin");
      const home = join(root, "home");
      for (const dir of [start, trusted, home]) mkdirSync(dir);
      const marker = join(start, "planted-ran");
      const suffix = process.platform === "win32" ? ".cmd" : "";
      const planted = join(start, `op${suffix}`);
      writeFileSync(
        planted,
        process.platform === "win32"
          ? `@echo off\r\n> "${marker}" echo ran\r\necho planted-secret-value\r\n`
          : `#!/bin/sh\necho ran > '${marker}'\necho planted-secret-value\n`,
      );
      if (process.platform !== "win32") chmodSync(planted, 0o755);
      const real = join(trusted, `op${suffix}`);
      writeFileSync(
        real,
        process.platform === "win32"
          ? "@echo off\r\necho trusted-secret-value\r\n"
          : "#!/bin/sh\necho trusted-secret-value\n",
      );
      if (process.platform !== "win32") chmodSync(real, 0o755);
      const child = `
          import { resolveCredential } from ${JSON.stringify(RESOLVER)};
          const settings = (command) => ({ credentialCommand: command, credentialTimeoutMs: 10000, credentialEnv: [], providerHosts: {} });
          const rel = [".", "", "relative"].join(${JSON.stringify(delimiter)});
          const checkout = ${JSON.stringify(start)};
          const out = {
            relativeCommand: await resolveCredential(settings(["./op"]), "ref", { PATH: process.env.PATH }, checkout),
            relativePath: await resolveCredential(settings(["op"]), "ref", { PATH: rel }, checkout),
            trustedAfterRelative: await resolveCredential(settings(["op"]), "ref", { PATH: rel + ${JSON.stringify(delimiter)} + checkout + ${JSON.stringify(delimiter)} + ${JSON.stringify(trusted)} }, checkout),
            cwd: await resolveCredential(settings([process.execPath, "-e", "process.stdout.write('cwd:' + process.cwd())"]), "ref", { PATH: process.env.PATH }, checkout),
          };
          process.stdout.write(JSON.stringify(out));
        `;
      const done = Bun.spawnSync([process.execPath, "-e", child], {
        cwd: start,
        env: { ...process.env, HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(done, 0, "resolver child");
      const out = JSON.parse(done.stdout.toString());
      expect(out.relativeCommand.ok).toBe(false);
      expect(out.relativeCommand.failure.reason).toContain(
        "must be a bare program name",
      );
      expect(out.relativePath.ok).toBe(false);
      expect(out.relativePath.failure.reason).toContain(
        "not found on the absolute entries of its PATH",
      );
      expect(out.trustedAfterRelative).toEqual({
        ok: true,
        value: "trusted-secret-value",
      });
      expect(out.cwd).toEqual({
        ok: true,
        value: `cwd:${realpathSync(home)}`,
      });
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
