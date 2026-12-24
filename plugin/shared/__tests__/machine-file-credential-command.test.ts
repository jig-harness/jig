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
import { delimiter, dirname, join, parse } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  credentialLaunch,
  isRelativeCommandPath,
  trustedCommandEnv,
  trustedSearchPath,
} from "../../../packages/harness/src/shared/machine-file/credential-command.ts";
import { resolveCredential } from "../../../packages/harness/src/shared/machine-file/provider-credential.ts";

const RESOLVER = join(
  import.meta.dir,
  "../../../packages/harness/src/shared/machine-file/provider-credential.ts",
);

const directoryLinkType = process.platform === "win32" ? "junction" : "dir";

// File symlinks on Windows require Developer Mode or the symlink privilege.
function canLinkFiles(): boolean {
  if (process.platform !== "win32") return true;
  const root = mkdtempSync(join(tmpdir(), "jig-credential-link-probe-"));
  try {
    const target = join(root, "file");
    writeFileSync(target, "");
    symlinkSync(target, join(root, "link"), "file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const fileSymlinksAvailable = canLinkFiles();

describe("the credential command's program and search path", () => {
  it("tells a relative command path from a bare name and an absolute path", () => {
    for (const word of ["./op", "bin/op", "../op"])
      expect(isRelativeCommandPath(word)).toBe(true);
    for (const word of ["op", process.execPath])
      expect(isRelativeCommandPath(word)).toBe(false);
  });

  it("keeps only absolute PATH entries outside the resolver's checkout, whatever the variable's letter case", () => {
    const abs = dirname(realpathSync(process.execPath));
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

  it("rejects PATH directories whose canonical targets enter the launch checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-credential-directory-links-"));
    try {
      const checkout = join(root, "checkout");
      const linkedDirectory = join(root, "linked-bin");
      mkdirSync(checkout);
      symlinkSync(checkout, linkedDirectory, directoryLinkType);
      expect(trustedSearchPath(linkedDirectory, checkout)).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!fileSymlinksAvailable)(
    "skips a file link into the checkout and resolves the next trusted match",
    () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), "jig-credential-file-links-")),
      );
      try {
        const checkout = join(root, "checkout");
        const first = join(root, "first");
        const second = join(root, "second");
        for (const dir of [checkout, first, second]) mkdirSync(dir);
        const program =
          process.platform === "win32" ? "jig-test.exe" : "jig-test";
        const excluded = join(checkout, program);
        const linked = join(first, program);
        const trusted = join(second, program);
        for (const file of [excluded, trusted])
          writeFileSync(file, "", { mode: 0o755 });
        symlinkSync(excluded, linked, "file");

        expect(
          credentialLaunch(linked, { PATH: first }, root, checkout),
        ).toMatchObject({ ok: false });
        expect(
          credentialLaunch(program, { PATH: first }, root, checkout),
        ).toMatchObject({ ok: false });
        expect(
          credentialLaunch(
            program,
            { PATH: [first, second].join(delimiter) },
            root,
            checkout,
          ),
        ).toMatchObject({ ok: true, value: { program: trusted } });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!fileSymlinksAvailable)(
    "preserves the invocation name of a trusted symlink",
    async () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), "jig-credential-invocation-")),
      );
      try {
        const name =
          process.platform === "win32"
            ? "credential-alias.exe"
            : "credential-alias";
        const alias = join(root, name);
        const checkout = join(root, "checkout");
        mkdirSync(checkout);
        symlinkSync(realpathSync(process.execPath), alias, "file");
        for (const program of [alias, name]) {
          const outcome = await resolveCredential(
            {
              credentialCommand: [
                program,
                "-e",
                "process.stdout.write(process.argv0)",
              ],
              credentialTimeoutMs: 10000,
              credentialEnv: [],
              providerHosts: {},
            },
            "ref",
            { PATH: root },
            checkout,
          );
          expect(outcome).toEqual({ ok: true, value: alias });
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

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
  it("uses the supplied checkout boundary from the home directory or filesystem root", () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "jig-credential-host-path-")),
    );
    try {
      const checkout = join(root, "checkout");
      const home = join(root, "home");
      const trusted = join(home, "bin");
      mkdirSync(checkout);
      mkdirSync(trusted, { recursive: true });
      const child = `
        import { trustedSearchPath } from ${JSON.stringify(join(dirname(RESOLVER), "credential-command.ts"))};
        const [path, checkout] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({
          cwd: process.cwd(),
          withCheckout: trustedSearchPath(path, checkout),
          withoutCheckout: trustedSearchPath(path),
        }));
      `;
      for (const cwd of [home, parse(root).root]) {
        const path = [checkout, trusted].join(delimiter);
        const done = Bun.spawnSync(
          [process.execPath, "-e", child, path, checkout],
          {
            cwd,
            env: { ...process.env, HOME: home, USERPROFILE: home },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expectSpawnExit(done, 0, "search-path child");
        expect(JSON.parse(done.stdout.toString())).toEqual({
          cwd: realpathSync(cwd),
          withCheckout: trusted,
          withoutCheckout: path,
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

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
            start: process.cwd(),
            relativeCommand: await resolveCredential(settings(["./op"]), "ref", { PATH: process.env.PATH }, checkout),
            relativePath: await resolveCredential(settings(["op"]), "ref", { PATH: rel }, checkout),
            trustedAfterRelative: await resolveCredential(settings(["op"]), "ref", { PATH: rel + ${JSON.stringify(delimiter)} + checkout + ${JSON.stringify(delimiter)} + ${JSON.stringify(trusted)} }, checkout),
            cwd: await resolveCredential(settings([process.execPath, "-e", "process.stdout.write('cwd:' + process.cwd())"]), "ref", { PATH: process.env.PATH }, checkout),
          };
          process.stdout.write(JSON.stringify(out));
        `;
      const done = Bun.spawnSync([process.execPath, "-e", child], {
        cwd: start,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(done, 0, "resolver child");
      const out = JSON.parse(done.stdout.toString());
      expect(out.start).toBe(realpathSync(start));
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
