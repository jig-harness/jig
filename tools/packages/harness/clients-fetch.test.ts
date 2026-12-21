// Scope: publisher fetch, checksum/signature verification, half-finished
// download recovery, and exclusive timer locking for managed agent clients.
// Every download is verified against its publisher's checksum or signature
// and refused without it; an interrupted download or a concurrent timer
// leaves the client in use byte-identical.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { fileLockPath } from "../../../plugin/shared/file-lock.ts";
import { fetchClientCandidate } from "../../../packages/harness/src/clients/fetch.ts";
import {
  cleanStagingDirs,
  withClientLock,
} from "../../../packages/harness/src/clients/lock.ts";
import {
  clientsDir,
  lockPath,
  toolStagingDir,
  toolVersionsDir,
} from "../../../packages/harness/src/clients/types.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { thisProcess } from "../../../packages/harness/src/proc.ts";
import { now } from "../../../packages/harness/src/time.ts";

const sha256 = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");
const sha512 = (bytes: Buffer | string): string =>
  createHash("sha512").update(bytes).digest("hex");

function tarGzOf(
  dir: string,
  entries: readonly string[],
  outFile: string,
): Buffer {
  const ran = Bun.spawnSync(["tar", "-czf", outFile, "-C", dir, ...entries], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(ran, 0, "creating tar.gz fixture");
  return readFileSync(outFile);
}

function makeGpgKey(scratch: string): {
  readonly gnupghome: string;
  readonly fingerprint: string;
  readonly publicKey: Buffer;
} {
  const gnupghome = mkdtempSync(join(scratch, "gpg-"));
  chmodSync(gnupghome, 0o700);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: gnupghome,
    GNUPGHOME: gnupghome,
  };
  const batch = [
    "%echo Generating test key",
    "Key-Type: eddsa",
    "Key-Curve: ed25519",
    "Name-Real: Test Publisher",
    "Name-Email: test@example.invalid",
    "Expire-Date: 0",
    "%no-protection",
    "%commit",
  ].join("\n");
  const gen = Bun.spawnSync(
    ["gpg", "--batch", "--pinentry-mode", "loopback", "--gen-key"],
    {
      stdin: Buffer.from(batch),
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(gen, 0, "gpg --gen-key");
  const list = Bun.spawnSync(
    ["gpg", "--batch", "--with-colons", "--fingerprint"],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(list, 0, "gpg --fingerprint");
  const fprLine = list.stdout
    .toString("utf8")
    .split("\n")
    .find((line) => line.startsWith("fpr:"));
  const fingerprint = fprLine?.split(":")[9] ?? "";
  expect(fingerprint).toMatch(/^[0-9A-F]{40}$/);
  const pub = Bun.spawnSync(["gpg", "--batch", "--armor", "--export"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(pub, 0, "gpg --export");
  return { gnupghome, fingerprint, publicKey: Buffer.from(pub.stdout) };
}

function gpgSign(gnupghome: string, payload: Buffer, scratch: string): Buffer {
  const file = join(
    scratch,
    `msg-${now()}-${Math.random().toString(16).slice(2)}`,
  );
  const sig = `${file}.sig`;
  writeFileSync(file, payload);
  const ran = Bun.spawnSync(
    [
      "gpg",
      "--batch",
      "--yes",
      "--pinentry-mode",
      "loopback",
      "--detach-sign",
      "--armor",
      "-o",
      sig,
      file,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: gnupghome,
        GNUPGHOME: gnupghome,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(ran, 0, "gpg --detach-sign");
  return readFileSync(sig);
}

describe.skipIf(
  skipsOnWindows(
    "file-system",
    "managed clients and POSIX locks run on Linux/POSIX",
  ),
)("agent client fetch, verification and locking", () => {
  let scratch: string;
  let gpgKey: ReturnType<typeof makeGpgKey>;
  let routes = new Map<
    string,
    (req: IncomingMessage, res: ServerResponse) => void
  >();
  let server: ReturnType<typeof createServer>;
  let baseUrl: string;

  beforeAll(async () => {
    scratch = realpathSync.native(
      mkdtempSync(join(tmpdir(), "jig-clients-fetch-")),
    );
    gpgKey = makeGpgKey(scratch);
    server = createServer((req, res) => {
      const handler = routes.get(req.url ?? "");
      if (handler === undefined) {
        res.writeHead(404).end("not found");
        return;
      }
      handler(req, res);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    if (addr === null || typeof addr === "string")
      throw new Error("expected TCP server address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(() => {
    server?.close();
    if (scratch !== undefined)
      rmSync(scratch, { recursive: true, force: true });
  });

  function freshHome(name: string): string {
    const home = join(scratch, `home-${name}`);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return home;
  }

  test("claude-code: verifies GPG signature on manifest + SHA-256 on binary, and refuses missing signature or bad checksum", async () => {
    routes = new Map();
    const home = freshHome("claude");
    const binary = Buffer.from("#!/bin/sh\necho '2.1.400 (Claude Code)'\n");
    const manifest = Buffer.from(
      JSON.stringify({
        version: "2.1.400",
        platforms: {
          "linux-x64": {
            binary: "claude",
            checksum: sha256(binary),
            size: binary.length,
          },
        },
      }),
    );
    const sig = gpgSign(gpgKey.gnupghome, manifest, scratch);
    routes.set("/latest", (_req, res) => res.end("2.1.400"));
    routes.set("/keys/claude-code.asc", (_req, res) =>
      res.end(gpgKey.publicKey),
    );
    routes.set("/2.1.400/manifest.json", (_req, res) => res.end(manifest));
    routes.set("/2.1.400/manifest.json.sig", (_req, res) => res.end(sig));
    routes.set("/2.1.400/linux-x64/claude", (_req, res) => res.end(binary));

    const fetched = await fetchClientCandidate({
      tool: "claude-code",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: {
        claudeBaseUrl: baseUrl,
        claudeKeyUrl: `${baseUrl}/keys/claude-code.asc`,
        claudeKeyFingerprint: gpgKey.fingerprint,
      },
    });
    expect(fetched.ok).toBe(true);
    if (!fetched.ok) return;
    expect(fetched.value.version).toBe("2.1.400");
    expect(fetched.value.verification.signatureVerified).toBe(true);
    expect(readFileSync(fetched.value.program)).toEqual(binary);

    // Refuse the signed manifest of an older version served as a newer one
    routes.set("/2.1.500/manifest.json", (_req, res) => res.end(manifest));
    routes.set("/2.1.500/manifest.json.sig", (_req, res) => res.end(sig));
    routes.set("/2.1.500/linux-x64/claude", (_req, res) => res.end(binary));
    const replayed = await fetchClientCandidate({
      tool: "claude-code",
      home: freshHome("claude-replayed"),
      platform: "linux-x64",
      requestedVersion: "2.1.500",
      allowLoopbackSource: true,
      sources: {
        claudeBaseUrl: baseUrl,
        claudeKeyUrl: `${baseUrl}/keys/claude-code.asc`,
        claudeKeyFingerprint: gpgKey.fingerprint,
      },
    });
    expect(replayed).toMatchObject({
      ok: false,
      code: "authority-unverified",
      version: "2.1.500",
    });

    // Refuse when signature is missing (404)
    routes.delete("/2.1.400/manifest.json.sig");
    const noSig = await fetchClientCandidate({
      tool: "claude-code",
      home: freshHome("claude-nosig"),
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: {
        claudeBaseUrl: baseUrl,
        claudeKeyUrl: `${baseUrl}/keys/claude-code.asc`,
        claudeKeyFingerprint: gpgKey.fingerprint,
      },
    });
    expect(noSig.ok).toBe(false);
    if (!noSig.ok) expect(noSig.reason).toContain("signature");

    // Refuse when binary checksum mismatches
    routes.set("/2.1.400/manifest.json.sig", (_req, res) => res.end(sig));
    routes.set("/2.1.400/linux-x64/claude", (_req, res) =>
      res.end(Buffer.from("#!/bin/sh\necho tampered\n")),
    );
    const badHash = await fetchClientCandidate({
      tool: "claude-code",
      home: freshHome("claude-badhash"),
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: {
        claudeBaseUrl: baseUrl,
        claudeKeyUrl: `${baseUrl}/keys/claude-code.asc`,
        claudeKeyFingerprint: gpgKey.fingerprint,
      },
    });
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) expect(badHash.reason).toContain("checksum");
  });

  test("codex: verifies codex-package_SHA256SUMS + extracts helpers, and refuses without SHA256SUMS", async () => {
    routes = new Map();
    const home = freshHome("codex");
    const pkgSrc = join(scratch, "codex-pkg-src");
    mkdirSync(join(pkgSrc, "bin"), { recursive: true });
    writeFileSync(
      join(pkgSrc, "bin", "codex"),
      "#!/bin/sh\necho codex 0.180.0\n",
      { mode: 0o755 },
    );
    writeFileSync(
      join(pkgSrc, "bin", "codex-code-mode-host"),
      "#!/bin/sh\nexit 0\n",
      { mode: 0o755 },
    );
    writeFileSync(
      join(pkgSrc, "bin", "codex-exec-server"),
      "#!/bin/sh\nexit 0\n",
      { mode: 0o755 },
    );
    const archiveName = "codex-package-x86_64-unknown-linux-musl.tar.gz";
    const archive = tarGzOf(pkgSrc, ["bin"], join(scratch, archiveName));
    const archiveHash = sha256(archive);
    const sums = `${archiveHash}  ${archiveName}\n`;

    const releasePayload = (withSums: boolean) =>
      JSON.stringify({
        tag_name: "rust-v0.180.0",
        assets: [
          {
            name: archiveName,
            digest: `sha256:${archiveHash}`,
            browser_download_url: `${baseUrl}/codex/${archiveName}`,
          },
          ...(withSums
            ? [
                {
                  name: "codex-package_SHA256SUMS",
                  digest: `sha256:${sha256(sums)}`,
                  browser_download_url: `${baseUrl}/codex/codex-package_SHA256SUMS`,
                },
              ]
            : []),
        ],
      });

    routes.set("/repos/openai/codex/releases/latest", (_req, res) =>
      res.end(releasePayload(true)),
    );
    routes.set(`/codex/${archiveName}`, (_req, res) => res.end(archive));
    routes.set("/codex/codex-package_SHA256SUMS", (_req, res) => res.end(sums));

    const fetched = await fetchClientCandidate({
      tool: "codex",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { codexApiBaseUrl: baseUrl },
    });
    expect(fetched.ok).toBe(true);
    if (!fetched.ok) return;
    expect(fetched.value.version).toBe("0.180.0");
    const helperPath = join(fetched.value.program, "..", "codex-exec-server");
    expect(
      existsSync(join(fetched.value.program, "..", "codex-code-mode-host")),
    ).toBe(true);
    expect(existsSync(helperPath)).toBe(true);

    // If a helper in the canonical dir is tampered with, re-fetching must NOT reuse that dir
    chmodSync(helperPath, 0o755);
    writeFileSync(helperPath, "#!/bin/sh\necho tampered-helper\n", {
      mode: 0o555,
    });
    const refetched = await fetchClientCandidate({
      tool: "codex",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { codexApiBaseUrl: baseUrl },
    });
    expect(refetched.ok).toBe(true);
    if (!refetched.ok) return;
    expect(refetched.value.dir).not.toBe(fetched.value.dir);
    expect(
      readFileSync(
        join(refetched.value.program, "..", "codex-exec-server"),
        "utf8",
      ),
    ).toBe("#!/bin/sh\nexit 0\n");

    // Refuse without codex-package_SHA256SUMS
    routes.set("/repos/openai/codex/releases/latest", (_req, res) =>
      res.end(releasePayload(false)),
    );
    const noSums = await fetchClientCandidate({
      tool: "codex",
      home: freshHome("codex-nosums"),
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { codexApiBaseUrl: baseUrl },
    });
    expect(noSums.ok).toBe(false);
    if (!noSums.ok) expect(noSums.reason).toContain("SHA256SUMS");
  });

  test("antigravity: verifies SHA-512 checksum, refuses missing checksum, and half-finished download leaves active folder byte-identical", async () => {
    routes = new Map();
    const home = freshHome("agy");
    // Seed an active version folder in use
    const activeDir = join(toolVersionsDir(home, "antigravity"), "1.6.0");
    mkdirSync(activeDir, { recursive: true, mode: 0o755 });
    const activeBin = join(activeDir, "agy");
    writeFileSync(activeBin, "#!/bin/sh\necho 1.6.0\n", { mode: 0o555 });
    const digestBefore = digestOf(readFileSync(activeBin));

    const agySrc = join(scratch, "agy-pkg-src");
    mkdirSync(agySrc, { recursive: true });
    writeFileSync(join(agySrc, "antigravity"), "#!/bin/sh\necho 1.6.2\n", {
      mode: 0o755,
    });
    const archive = tarGzOf(
      agySrc,
      ["antigravity"],
      join(scratch, "cli_linux_x64.tar.gz"),
    );

    // 1. Half-finished / truncated download
    routes.set("/manifests/linux_amd64.json", (_req, res) =>
      res.end(
        JSON.stringify({
          version: "1.6.2",
          url: `${baseUrl}/agy/cli_linux_x64.tar.gz`,
          sha512: sha512(archive),
        }),
      ),
    );
    routes.set("/agy/cli_linux_x64.tar.gz", (_req, res) => {
      res.writeHead(200, { "content-length": String(archive.length) });
      res.write(archive.subarray(0, Math.floor(archive.length / 2)));
      res.destroy();
    });

    const half = await fetchClientCandidate({
      tool: "antigravity",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(half.ok).toBe(false);
    // Active folder is byte-identical and no partial version dir or staging dir remains
    expect(digestOf(readFileSync(activeBin))).toBe(digestBefore);
    expect(
      existsSync(join(toolVersionsDir(home, "antigravity"), "1.6.2")),
    ).toBe(false);
    const stagingLeft = existsSync(toolStagingDir(home, "antigravity"))
      ? readdirSync(toolStagingDir(home, "antigravity")).filter((n) =>
          n.startsWith(".staging-"),
        )
      : [];
    expect(stagingLeft).toEqual([]);

    // 2. Refuse without sha512 in manifest
    routes.set("/manifests/linux_amd64.json", (_req, res) =>
      res.end(
        JSON.stringify({
          version: "1.6.2",
          url: `${baseUrl}/agy/cli_linux_x64.tar.gz`,
        }),
      ),
    );
    const noHash = await fetchClientCandidate({
      tool: "antigravity",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(noHash.ok).toBe(false);
    expect(digestOf(readFileSync(activeBin))).toBe(digestBefore);

    // 3. Complete valid download lands in a NEW versioned folder, leaving 1.6.0 byte-identical
    routes.set("/manifests/linux_amd64.json", (_req, res) =>
      res.end(
        JSON.stringify({
          version: "1.6.2",
          url: `${baseUrl}/agy/cli_linux_x64.tar.gz`,
          sha512: sha512(archive),
        }),
      ),
    );
    routes.set("/agy/cli_linux_x64.tar.gz", (_req, res) => res.end(archive));
    const good = await fetchClientCandidate({
      tool: "antigravity",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(good.ok).toBe(true);
    if (!good.ok) return;
    expect(good.value.version).toBe("1.6.2");
    expect(good.value.dir).not.toBe(activeDir);
    expect(digestOf(readFileSync(activeBin))).toBe(digestBefore);
  });

  test("refuses untrusted GPG key, Codex digest disagreement, unsupported Antigravity major version, and path traversal archives", async () => {
    routes = new Map();
    const binary = Buffer.from("#!/bin/sh\necho 2.1.401\n");
    const manifest = Buffer.from(
      JSON.stringify({
        version: "2.1.401",
        platforms: {
          "linux-x64": { binary: "claude", checksum: sha256(binary) },
        },
      }),
    );
    const sig = gpgSign(gpgKey.gnupghome, manifest, scratch);
    routes.set("/latest", (_req, res) => res.end("2.1.401"));
    routes.set("/keys/claude-code.asc", (_req, res) =>
      res.end(gpgKey.publicKey),
    );
    routes.set("/2.1.401/manifest.json", (_req, res) => res.end(manifest));
    routes.set("/2.1.401/manifest.json.sig", (_req, res) => res.end(sig));
    routes.set("/2.1.401/linux-x64/claude", (_req, res) => res.end(binary));

    // Wrong pinned fingerprint must refuse
    const wrongKey = await fetchClientCandidate({
      tool: "claude-code",
      home: freshHome("wrong-gpg"),
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: {
        claudeBaseUrl: baseUrl,
        claudeKeyUrl: `${baseUrl}/keys/claude-code.asc`,
        claudeKeyFingerprint: "0".repeat(40),
      },
    });
    expect(wrongKey.ok).toBe(false);
    if (!wrongKey.ok) expect(wrongKey.reason).toContain("fingerprint");

    // Codex asset digest disagrees with codex-package_SHA256SUMS
    const archiveName = "codex-package-x86_64-unknown-linux-musl.tar.gz";
    routes.set("/repos/openai/codex/releases/latest", (_req, res) =>
      res.end(
        JSON.stringify({
          tag_name: "rust-v0.181.0",
          assets: [
            {
              name: archiveName,
              digest: `sha256:${"a".repeat(64)}`,
              browser_download_url: `${baseUrl}/codex/${archiveName}`,
            },
            {
              name: "codex-package_SHA256SUMS",
              browser_download_url: `${baseUrl}/codex/sums`,
            },
          ],
        }),
      ),
    );
    routes.set("/codex/sums", (_req, res) =>
      res.end(`${"b".repeat(64)}  ${archiveName}\n`),
    );
    const disagree = await fetchClientCandidate({
      tool: "codex",
      home: freshHome("codex-disagree"),
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { codexApiBaseUrl: baseUrl },
    });
    expect(disagree.ok).toBe(false);
    if (!disagree.ok) expect(disagree.reason).toContain("disagrees");

    // Antigravity major 2.0.0 must be refused before download
    routes.set("/manifests/linux_amd64.json", (_req, res) =>
      res.end(
        JSON.stringify({
          version: "2.0.0",
          url: `${baseUrl}/agy/v2.tar.gz`,
          sha512: "c".repeat(128),
        }),
      ),
    );
    const v2 = await fetchClientCandidate({
      tool: "antigravity",
      home: freshHome("agy-v2"),
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(v2.ok).toBe(false);
    if (!v2.ok) expect(v2.code).toBe("version-incompatible");

    // Path traversal inside tar.gz must be refused
    const evilArchive = join(scratch, "evil-traversal.tar.gz");
    const evilSrc = join(scratch, "evil-src");
    mkdirSync(join(evilSrc, "sub"), { recursive: true });
    writeFileSync(join(evilSrc, "escape.txt"), "bad");
    const tar = Bun.spawnSync(
      [
        "tar",
        "-Pczf",
        evilArchive,
        "-C",
        join(evilSrc, "sub"),
        "../escape.txt",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(tar, 0, "creating traversal tar");
    const evilBytes = readFileSync(evilArchive);
    routes.set("/manifests/linux_amd64.json", (_req, res) =>
      res.end(
        JSON.stringify({
          version: "1.6.9",
          url: `${baseUrl}/agy/evil.tar.gz`,
          sha512: sha512(evilBytes),
        }),
      ),
    );
    routes.set("/agy/evil.tar.gz", (_req, res) => res.end(evilBytes));
    const traversal = await fetchClientCandidate({
      tool: "antigravity",
      home: freshHome("agy-traversal"),
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.reason).toContain("unsafe paths");
  });

  test("exclusive timer lock refuses two concurrent runs and recovers after a killed holder", async () => {
    const home = freshHome("lock");
    mkdirSync(clientsDir(home), { recursive: true, mode: 0o700 });

    // Hold lock from a live child process to simulate two timers at once
    const holder = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { withClientLock } from "${join(process.cwd(), "packages/harness/src/clients/lock.ts")}";
         const res = await withClientLock(${JSON.stringify(home)}, async () => {
           console.log("LOCKED");
           await new Promise((r) => setTimeout(r, 15000));
           return "done";
         });
         if (!res.ok) process.exit(2);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    try {
      const reader = holder.stdout.getReader();
      const first = await reader.read();
      expect(Buffer.from(first.value ?? []).toString("utf8")).toContain(
        "LOCKED",
      );

      // Second timer must be refused immediately without touching anything
      let ranBody = false;
      const second = await withClientLock(home, async () => {
        ranBody = true;
        return "second";
      });
      expect(second.ok).toBe(false);
      expect(ranBody).toBe(false);
      if (!second.ok) expect(second.reason).toContain("another client update");

      // Leave an orphaned staging dir and SIGKILL the first timer
      const orphan = join(toolStagingDir(home, "codex"), ".staging-killed");
      mkdirSync(orphan, { recursive: true, mode: 0o700 });
      writeFileSync(join(orphan, "partial.bin"), "half-written");
      holder.kill("SIGKILL");
      await holder.exited;
      expect(existsSync(lockPath(home))).toBe(true);

      // Next timer takes over the dead lock and cleans orphaned staging dirs
      const recovered = await withClientLock(home, async () => {
        cleanStagingDirs(home);
        return "recovered";
      });
      expect(recovered.ok).toBe(true);
      if (recovered.ok) expect(recovered.value).toBe("recovered");
      expect(existsSync(orphan)).toBe(false);
    } finally {
      holder.kill("SIGKILL");
    }
  });

  test("refuses unauthorized redirects, reuses canonical version dir without duplicates, and recovers from dead takeover guard", async () => {
    routes = new Map();
    const home = freshHome("redirects-and-canonical");
    const agySrc = join(scratch, "agy-canon-src");
    mkdirSync(agySrc, { recursive: true });
    writeFileSync(join(agySrc, "antigravity"), "#!/bin/sh\necho 1.6.4\n", {
      mode: 0o755,
    });
    const archive = tarGzOf(
      agySrc,
      ["antigravity"],
      join(scratch, "canon.tar.gz"),
    );

    // 1. Redirect from download URL to disallowed host must be refused (never followed)
    routes.set("/manifests/linux_amd64.json", (_req, res) =>
      res.end(
        JSON.stringify({
          version: "1.6.4",
          url: `${baseUrl}/agy/redirect-out.tar.gz`,
          sha512: sha512(archive),
        }),
      ),
    );
    routes.set("/agy/redirect-out.tar.gz", (_req, res) => {
      res.writeHead(302, { location: "https://evil.invalid/payload.tar.gz" });
      res.end();
    });
    const redirOut = await fetchClientCandidate({
      tool: "antigravity",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(redirOut.ok).toBe(false);
    if (!redirOut.ok) expect(redirOut.code).toBe("authority-unverified");

    // 2. Redirect from metadata URL to a different loopback port must also be refused
    routes.set("/manifests/linux_amd64.json", (_req, res) => {
      res.writeHead(302, { location: "http://127.0.0.1:9/internal-meta.json" });
      res.end();
    });
    const redirMeta = await fetchClientCandidate({
      tool: "antigravity",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(redirMeta.ok).toBe(false);
    if (!redirMeta.ok) expect(redirMeta.code).toBe("authority-unverified");

    // 3. Re-fetching identical version + bytes reuses canonical versions/1.6.4 without creating -<hex> duplicate
    routes.set("/manifests/linux_amd64.json", (_req, res) =>
      res.end(
        JSON.stringify({
          version: "1.6.4",
          url: `${baseUrl}/agy/canon.tar.gz`,
          sha512: sha512(archive),
        }),
      ),
    );
    routes.set("/agy/canon.tar.gz", (_req, res) => res.end(archive));
    const first = await fetchClientCandidate({
      tool: "antigravity",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(first.ok).toBe(true);
    const second = await fetchClientCandidate({
      tool: "antigravity",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(second.ok).toBe(true);
    expect(readdirSync(toolVersionsDir(home, "antigravity"))).toEqual([
      "1.6.4",
    ]);

    // 3b. Stale helperDigests in existing metadata.json prevents canonical reuse
    const metaFile = join(
      toolVersionsDir(home, "antigravity"),
      "1.6.4",
      "metadata.json",
    );
    const origMeta = JSON.parse(readFileSync(metaFile, "utf8")) as Record<
      string,
      unknown
    >;
    chmodSync(metaFile, 0o644);
    writeFileSync(
      metaFile,
      JSON.stringify({
        ...origMeta,
        helperDigests: [
          {
            name: "stale-helper",
            digest: `sha256:${"a".repeat(64)}`,
          },
        ],
      }),
    );
    const third = await fetchClientCandidate({
      tool: "antigravity",
      home,
      platform: "linux-x64",
      allowLoopbackSource: true,
      sources: { antigravityBaseUrl: baseUrl },
    });
    expect(third.ok).toBe(true);
    if (third.ok) {
      expect(third.value.dir).not.toBe(
        join(toolVersionsDir(home, "antigravity"), "1.6.4"),
      );
      expect(third.value.helperDigests).toBeUndefined();
    }

    // 4. Dead lock + dead takeover guard must recover cleanly without manual intervention
    const deadHome = freshHome("dead-guard");
    mkdirSync(clientsDir(deadHome), { recursive: true, mode: 0o700 });
    const deadChild = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const deadPid = deadChild.pid;
    await deadChild.exited;
    const deadIdentity = JSON.stringify({
      ...thisProcess(),
      pid: deadPid,
      startTicks: 1,
    });
    writeFileSync(lockPath(deadHome), `${deadIdentity}\n`, { mode: 0o600 });
    writeFileSync(
      fileLockPath(lockPath(deadHome), clientsDir(deadHome), "client-takeover"),
      `${deadPid}\ndead-token\n`,
      { mode: 0o600 },
    );
    const taken = await withClientLock(deadHome, async () => "taken");
    expect(taken.ok).toBe(true);
    if (taken.ok) expect(taken.value).toBe("taken");
  });
});
