// The dependencies of an attempt's worktree, installed by the real package
// manager from a registry on a loopback address, the one place it may reach: private copies of what the
// lockfile names, with no script run, nothing of the host's user in reach and
// nothing left for another attempt. Anything else refuses the attempt.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { prepareWorkspace } from "../../packages/dispatcher/src/host/dependencies.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { runProgram } from "./harness/suite.ts";

const SLOW = 60_000;
/** A repository that says nothing, so its install is derived. */
const DERIVED = { minutes: 5, lockfiles: ["bun.lock"] };
const SECRET = "secret-of-the-person";
const programs = [dirname(realpathSync(process.execPath))];
const RAN = "require('node:fs').writeFileSync('ran', '')";
const script = `bun -e "${RAN}"`;

describe.skipIf(skipsIsolation("dependencies"))("an attempt's worktree", () => {
  let scratch: string;
  let registry: ReturnType<typeof Bun.serve>;
  const asked: { path: string; authorization: string | null }[] = [];
  const never = new AbortController().signal;
  const allowed = () => ({
    programs,
    registries: [`127.0.0.1:${registry.port}`],
  });

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "jig-installs-"));
    const certificate = Bun.spawnSync(
      [
        ..."openssl req -x509 -newkey rsa:2048 -nodes -days 2".split(" "),
        ..."-subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1".split(" "),
        ..."-keyout key.pem -out ca.pem".split(" "),
      ],
      { cwd: scratch },
    );
    expectSpawnExit(certificate, 0, "openssl req");
    const manifest = {
      name: "left",
      version: "1.0.0",
      scripts: { postinstall: script },
    };
    const tarball = await new Bun.Archive(
      {
        "package/package.json": JSON.stringify(manifest),
        "package/index.js": "module.exports = 'left';\n",
      },
      { compress: "gzip" },
    ).bytes();
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: {
        key: Bun.file(join(scratch, "key.pem")),
        cert: Bun.file(join(scratch, "ca.pem")),
      },
      fetch(request) {
        const { pathname, origin } = new URL(request.url);
        const authorization = request.headers.get("authorization");
        asked.push({ path: pathname, authorization });
        if (pathname.endsWith(".tgz")) return new Response(tarball);
        const dist = { tarball: `${origin}/left/-/left-1.0.0.tgz`, integrity };
        return Response.json({
          name: "left",
          "dist-tags": { latest: "1.0.0" },
          versions: { "1.0.0": { ...manifest, dist } },
        });
      },
    });
  });
  afterAll(async () => {
    await registry.stop(true);
    rmSync(scratch, { recursive: true, force: true });
  });

  /** A worktree whose lockfile names what `dependencies` did before `edit`. */
  async function worktree(
    name: string,
    dependencies: object,
    edit: object = {},
  ) {
    const root = join(scratch, name);
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const put = (file: string, text: string) =>
      writeFileSync(join(workspace, file), text);
    const manifest = {
      name: "app",
      scripts: { postinstall: script },
      trustedDependencies: ["left"],
      dependencies,
    };
    put("package.json", JSON.stringify(manifest));
    const { port } = registry;
    put(
      ".npmrc",
      `registry=https://127.0.0.1:${port}/\n//127.0.0.1:${port}/:_authToken=\${JIG_TEST_SECRET}\n`,
    );
    put("ca.pem", readFileSync(join(scratch, "ca.pem"), "utf8"));
    put("bunfig.toml", '[install]\ncafile = "ca.pem"\n');
    // This process is the registry, so it must not wait for the program.
    const locked = await runProgram(
      process.execPath,
      ["install", "--lockfile-only", "--ignore-scripts"],
      {
        cwd: workspace,
        env: { HOME: root, BUN_INSTALL_CACHE_DIR: join(root, "locking") },
      },
    );
    expectSpawnExit(locked, 0, "bun install --lockfile-only");
    expect(existsSync(join(workspace, "bun.lock"))).toBe(true);
    put("package.json", JSON.stringify({ ...manifest, ...edit }));
    asked.length = 0;
    return { root, workspace };
  }

  test(
    "gets private copies of what its lockfile names, and no script runs",
    async () => {
      process.env.JIG_TEST_SECRET = SECRET;
      try {
        for (const name of ["first", "second"]) {
          const { root, workspace } = await worktree(name, { left: "1.0.0" });
          const before = readFileSync(join(workspace, "bun.lock"), "utf8");
          await prepareWorkspace(root, workspace, DERIVED, never, allowed());
          const file = join(workspace, "node_modules", "left", "index.js");
          expect(readFileSync(file, "utf8")).toContain("left");
          expect(lstatSync(file).nlink).toBe(1);
          expect(readFileSync(join(workspace, "bun.lock"), "utf8")).toBe(
            before,
          );
          expect(readdirSync(workspace).sort()).toEqual([
            ".npmrc",
            "bun.lock",
            "bunfig.toml",
            "ca.pem",
            "node_modules",
            "package.json",
          ]);
          expect(existsSync(join(workspace, "node_modules/left/ran"))).toBe(
            false,
          );
          expect(readdirSync(root)).not.toContain("setup-home");
          // Fetched again: an attempt gets nothing that another one left.
          expect(asked.map(({ path }) => path)).toContain(
            "/left/-/left-1.0.0.tgz",
          );
          expect(JSON.stringify(asked)).not.toContain(SECRET);
        }
      } finally {
        delete process.env.JIG_TEST_SECRET;
      }
    },
    SLOW,
  );

  test(
    "gets nothing from outside itself",
    async () => {
      const outside = join(scratch, "home");
      mkdirSync(outside);
      writeFileSync(join(outside, "package.json"), '{"name":"home"}');
      writeFileSync(join(outside, "token"), SECRET);
      const { root, workspace } = await worktree("reaching", {
        home: `file:${outside}`,
      });
      await expect(
        prepareWorkspace(root, workspace, DERIVED, never, allowed()),
      ).rejects.toThrow("Could not find folder");
      expect(existsSync(join(workspace, "node_modules/home"))).toBe(false);
    },
    SLOW,
  );

  test(
    "reaches no other address, whatever its lockfile names",
    async () => {
      const { root, workspace } = await worktree("elsewhere", {
        left: "1.0.0",
      });
      const failure = await prepareWorkspace(root, workspace, DERIVED, never, {
        programs,
      }).then(
        () => "",
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      expect(failure).toContain("The dependencies were not installed");
      expect(failure).toContain(`127.0.0.1:${registry.port}`);
      expect(failure).toContain("registries");
      expect(failure).toContain("host.json");
      expect(asked).toEqual([]);
    },
    SLOW,
  );

  test(
    "names only the hosts refused to the step that failed",
    async () => {
      const { root, workspace } = await worktree("steps", { left: "1.0.0" });
      const setup = {
        ...DERIVED,
        commands: ["bun install --frozen-lockfile || true", "exit 3"],
      };
      const failure = await prepareWorkspace(root, workspace, setup, never, {
        programs,
      }).then(
        () => "",
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      expect(failure).toStartWith(
        'Setup command 2 of 2, "exit 3", failed with exit code 3',
      );
      expect(failure).not.toContain(`127.0.0.1:${registry.port}`);
      expect(failure).not.toContain("refused");
    },
    SLOW,
  );

  test(
    "is refused when its lockfile is stale",
    async () => {
      const { root, workspace } = await worktree(
        "stale",
        { left: "1.0.0" },
        { dependencies: {} },
      );
      await expect(
        prepareWorkspace(root, workspace, DERIVED, never, allowed()),
      ).rejects.toThrow(/lockfile/);
      expect(readdirSync(root)).not.toContain("setup-home");
    },
    SLOW,
  );

  test("is refused without the package manager, and when it is stopped", async () => {
    const { root, workspace } = await worktree("stopped", { left: "1.0.0" });
    await expect(
      prepareWorkspace(root, workspace, DERIVED, never, {
        ...allowed(),
        programs: ["/nowhere"],
      }),
    ).rejects.toThrow("bun: not found on this host, in /nowhere");
    await expect(
      prepareWorkspace(
        root,
        workspace,
        DERIVED,
        AbortSignal.abort(),
        allowed(),
      ),
    ).rejects.toThrow("The dependencies were not installed");
    expect(existsSync(join(workspace, "node_modules"))).toBe(false);
  });

  test("without a known lockfile stays as it is", async () => {
    const root = join(scratch, "plain");
    mkdirSync(root);
    writeFileSync(join(root, "package.json"), "{}");
    await prepareWorkspace(root, root, DERIVED, never, {
      ...allowed(),
      programs: ["/nowhere"],
    });
    expect(readdirSync(root)).toEqual(["package.json"]);
  });
});
