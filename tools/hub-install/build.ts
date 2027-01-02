import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { placeProblem } from "../../packages/harness/src/trusted-file.ts";
import { exitProblem } from "../packages/exit-status.ts";
import { gitEnv } from "../plugin/artifact.ts";
import { COMMIT_FILE, installedPrograms } from "./install.ts";
import { type Numbered, numberBuild } from "./sequence.ts";
import { HubInstallError, locked, removeStages } from "./staging.ts";

const COMMAND_MS = 120_000;

function run(
  command: string[],
  cwd: string,
  fd?: number,
  tmp?: string,
): string {
  const child = Bun.spawnSync(command, {
    cwd,
    env: gitEnv(tmp === undefined ? {} : { TMPDIR: tmp }),
    stdin: fd ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: COMMAND_MS,
  });
  const problem = exitProblem(command[0] ?? "Build command", child, COMMAND_MS);
  if (problem !== undefined)
    throw new HubInstallError(`${problem}\n${child.stderr.toString().trim()}`);
  return child.stdout.toString().trim();
}

function privateKeyDirectory(key: string, checkout: string): string {
  const parent = realpathSync(dirname(key));
  const uid = process.getuid?.();
  const stat = lstatSync(parent);
  const problem = placeProblem(parent, { cwd: checkout, uid });
  if (problem)
    throw new HubInstallError(
      `The signing key directory ${problem}: ${parent}`,
    );
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700)
    throw new HubInstallError(
      `${parent} must be a private directory you own (mode 0700)`,
    );
  return parent;
}

function prepareKey(key: string, stage: string): void {
  const stat = lstatSync(key, { throwIfNoEntry: false });
  if (stat !== undefined) {
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o777) !== 0o600
    )
      throw new HubInstallError(
        `${key} must be a private regular file you own (mode 0600)`,
      );
    if (createPrivateKey(readFileSync(key)).asymmetricKeyType !== "ed25519")
      throw new HubInstallError(`${key} is not an Ed25519 signing key`);
    return;
  }
  const { privateKey } = generateKeyPairSync("ed25519");
  const pending = join(stage, "release.key");
  writeFileSync(pending, privateKey.export({ format: "pem", type: "pkcs8" }), {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(pending, key);
}

/** Build only committed source. Copy the already installed dependencies into
 * the snapshot so the package builders see their inputs inside that checkout. */
function build(
  checkout: string,
  commit: string,
  key: string,
  { sequence, date }: Numbered,
  stage: string,
  fd: number,
): string {
  const snapshot = join(stage, "source");
  run(
    [
      "git",
      "clone",
      "--shared",
      "--no-checkout",
      "--quiet",
      "--template=",
      "--",
      checkout,
      snapshot,
    ],
    stage,
    fd,
  );
  run(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "checkout",
      "--detach",
      "--quiet",
      commit,
    ],
    snapshot,
    fd,
  );
  if (
    !readFileSync(join(snapshot, "bun.lock")).equals(
      readFileSync(join(checkout, "bun.lock")),
    )
  )
    throw new HubInstallError(
      "Install the dependencies from the commit's unchanged bun.lock first",
    );
  const modules = join(snapshot, "node_modules");
  mkdirSync(modules);
  run(
    [
      "cp",
      "-a",
      "--reflink=auto",
      `${join(checkout, "node_modules")}/.`,
      modules,
    ],
    stage,
    fd,
  );

  const out = join(stage, "programs");
  run(
    [
      process.execPath,
      "--no-env-file",
      "--no-install",
      join(snapshot, "tools/hub-install/programs.ts"),
      out,
      key,
      String(sequence),
      date,
    ],
    snapshot,
    fd,
    stage,
  );
  writeFileSync(join(out, COMMIT_FILE), `${commit}\n`);
  return out;
}

export async function buildAndInstall(
  checkout: string,
  keyFile: string,
  installRoot: string,
  copy: (fd: number, commit: string, built?: string) => Promise<string>,
): Promise<string> {
  const root = realpathSync(checkout);
  const commit = run(["git", "rev-parse", "--verify", "HEAD^{commit}"], root);
  const parent = privateKeyDirectory(resolve(keyFile), root);
  return locked(parent, async (fd) => {
    removeStages(parent, ".jig-build-");
    if (installedPrograms(installRoot, commit) !== undefined)
      return await copy(fd, commit);
    const stage = mkdtempSync(join(parent, ".jig-build-"));
    try {
      const key = join(parent, basename(keyFile));
      prepareKey(key, stage);
      const numbered = numberBuild(key, stage, {
        commit,
        bun: Bun.revision,
        today: Temporal.Now.plainDateISO("UTC").toString(),
      });
      return await copy(
        fd,
        commit,
        build(root, commit, key, numbered, stage, fd),
      );
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  });
}
