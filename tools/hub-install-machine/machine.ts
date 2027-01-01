// Scope: one throwaway Ubuntu machine for the walk of the Hub installer. It
// starts from Ubuntu's own cloud image, checked against a pinned sum, and is
// reached only from this host over a loopback port with a key made for the
// run. Nothing on this host is changed outside the folder it is given.
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { runChecked } from "../plugin/artifact.ts";

/** To take a newer image: name its release here with the sum that its own
 * `SHA256SUMS` gives, and run the walk once. */
export const IMAGE = {
  url: "https://cloud-images.ubuntu.com/releases/noble/release-20261213/ubuntu-24.04-server-cloudimg-amd64.img",
  sha256: "ce8aacfc51dca2628edf87901336f21d0443bb9961d8523e727f33d76c2c77e2",
} as const;

/** The one person on the machine. */
export const PERSON = "alice";
const DISK_SIZE = "20G";
const MEMORY_MB = 4096;
const PROCESSORS = 4;
const START_MS = 5 * 60_000;
const STOP_MS = 2 * 60_000;
/** For the image, and for each copy into the machine. */
const FETCH_MS = 5 * 60_000;

/** Why the machine of the walk could not be used. */
export class MachineError extends Error {
  override name = "MachineError";
}

/** Without hardware support the walk would take hours, so it says so and ends. */
export function requireKvm(device = "/dev/kvm"): void {
  const look = Bun.spawnSync(["test", "-r", device, "-a", "-w", device]);
  if (look.exitCode !== 0)
    throw new MachineError(
      `This walk starts a virtual machine and needs ${device}, which is missing here or not open to this account.`,
    );
}

async function sumOf(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** The pinned image in `dir`, fetched when it is not there. Its sum is checked
 * on every use, and a file with another sum is never started. */
export async function checkedImage(
  dir: string,
  image: { readonly url: string; readonly sha256: string } = IMAGE,
): Promise<string> {
  const file = join(dir, "ubuntu.img");
  if (!existsSync(file)) {
    const pending = `${file}.part`;
    runChecked(
      "curl",
      [
        ...["--fail", "--silent", "--show-error", "--location"],
        ...["--retry", "3", "--output", pending, image.url],
      ],
      { timeout: FETCH_MS },
    );
    renameSync(pending, file);
  }
  const found = await sumOf(file);
  if (found !== image.sha256) {
    rmSync(file, { force: true });
    throw new MachineError(
      `The Ubuntu image has the sum ${found}, not the pinned ${image.sha256}. It was not started.`,
    );
  }
  return file;
}

/** A new disk that reads from `base` and keeps its own changes. */
export function newDisk(base: string, disk: string): string {
  runChecked("qemu-img", [
    ...["create", "-q", "-f", "qcow2", "-F", "qcow2"],
    ...["-b", base, disk, DISK_SIZE],
  ]);
  return disk;
}

/** The key of this run and the first-start settings that let it in. */
export function makeSeed(dir: string): { key: string; seed: string } {
  const key = join(dir, "key");
  runChecked("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  const settings = {
    hostname: "box",
    users: [
      {
        name: PERSON,
        groups: ["sudo", "adm"],
        shell: "/bin/bash",
        sudo: "ALL=(ALL) NOPASSWD:ALL",
        ssh_authorized_keys: [runChecked("cat", [`${key}.pub`]).trim()],
      },
    ],
    package_update: true,
    packages: ["bubblewrap", "git", "openssl"],
  };
  const user = join(dir, "user-data");
  const meta = join(dir, "meta-data");
  const seed = join(dir, "seed.img");
  // Every JSON document is a YAML one.
  writeFileSync(user, `#cloud-config\n${JSON.stringify(settings)}\n`);
  writeFileSync(meta, "instance-id: box\nlocal-hostname: box\n");
  runChecked("cloud-localds", [seed, user, meta]);
  return { key, seed };
}

function freePort(): number {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const { port } = probe;
  void probe.stop(true);
  if (port === undefined) throw new MachineError("This host has no free port");
  return port;
}

export interface MachineInput {
  readonly name: string;
  readonly disk: string;
  readonly key: string;
  /** Where the console and every script's output is kept. */
  readonly logs: string;
  /** Only for the first start of a disk. */
  readonly seed?: string;
}

export interface ScriptResult {
  readonly exitCode: number;
  readonly output: string;
}

/** Everything a program says. `hear` gets each piece of it as it comes. */
async function textOf(
  stream: ReadableStream<Uint8Array>,
  hear?: (piece: string) => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let all = "";
  for await (const chunk of stream) {
    const piece = decoder.decode(chunk, { stream: true });
    all += piece;
    hear?.(piece);
  }
  return all;
}

export class Machine {
  readonly #input: MachineInput;
  #port = 0;
  #program: Bun.Subprocess | undefined;

  constructor(input: MachineInput) {
    this.#input = input;
    mkdirSync(input.logs, { recursive: true });
  }

  /** Start the machine on its disk and wait until the person can sign in. */
  async start(): Promise<void> {
    const { name, disk, seed, logs } = this.#input;
    if (this.#program !== undefined)
      throw new MachineError(`${name} already runs`);
    this.#port = freePort();
    this.#program = Bun.spawn(
      [
        // The system ends the machine when this process ends, however it ends.
        ...["setpriv", "--pdeathsig", "KILL", "--"],
        "qemu-system-x86_64",
        ...["-enable-kvm", "-cpu", "host", "-display", "none"],
        ...["-monitor", "none", "-smp", String(PROCESSORS)],
        ...["-m", String(MEMORY_MB)],
        // What the machine has handed to its disk outlives a killed qemu,
        // since this host goes on. What it still held in memory is lost, as
        // in a power cut.
        ...["-drive", `file=${disk},if=virtio,format=qcow2,cache=unsafe`],
        ...(seed === undefined
          ? []
          : ["-drive", `file=${seed},if=virtio,format=raw`]),
        ...["-netdev", `user,id=n,hostfwd=tcp:127.0.0.1:${this.#port}-:22`],
        ...["-device", "virtio-net-pci,netdev=n"],
        ...["-chardev", `file,id=c,path=${join(logs, `${name}-console.log`)}`],
        ...["-serial", "chardev:c"],
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "inherit" },
    );
    const end = performance.now() + START_MS;
    while (performance.now() < end) {
      if (this.#program.exitCode !== null)
        throw new MachineError(`qemu ended with ${this.#program.exitCode}`);
      if ((await this.#ssh(["true"], 15_000)).exitCode === 0) return;
      await Bun.sleep(1000);
    }
    throw new MachineError(`${name} did not let ${PERSON} sign in`);
  }

  #options(): string[] {
    return [
      ...["-i", this.#input.key, "-o", "IdentitiesOnly=yes"],
      ...["-o", "BatchMode=yes", "-o", "LogLevel=ERROR"],
      // The address is this host's own loopback, and the machine is minutes old.
      ...["-o", "StrictHostKeyChecking=no"],
      ...["-o", "UserKnownHostsFile=/dev/null"],
      ...["-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15"],
      ...["-o", "ServerAliveCountMax=8"],
    ];
  }

  async #ssh(
    command: readonly string[],
    timeoutMs: number,
    hear?: (piece: string) => void,
  ): Promise<ScriptResult> {
    const child = Bun.spawn(
      [
        "ssh",
        "-n",
        ...["-p", String(this.#port), ...this.#options()],
        `${PERSON}@127.0.0.1`,
        ...command,
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      },
    );
    const [out, err, exitCode] = await Promise.all([
      textOf(child.stdout, hear),
      textOf(child.stderr, hear),
      child.exited,
    ]);
    return { exitCode, output: out + err };
  }

  /** Copy files or folders into the person's home folder. */
  copyIn(...paths: readonly string[]): void {
    runChecked(
      "scp",
      [
        "-q",
        "-r",
        ...["-P", String(this.#port), ...this.#options()],
        ...paths,
        `${PERSON}@127.0.0.1:`,
      ],
      { timeout: FETCH_MS },
    );
  }

  /** Run one of the scripts in `inside/` as the person, without a terminal.
   * Its output goes to the log folder as it comes, so that a walk that is cut
   * off still shows where it stood. */
  async run(
    script: string,
    minutes: number,
    ...args: readonly string[]
  ): Promise<ScriptResult> {
    const log = join(this.#input.logs, `${this.#input.name}.log`);
    const keep = (piece: string) => appendFileSync(log, piece);
    keep(`## ${[script, ...args].join(" ")}\n`);
    const result = await this.#ssh(
      ["bash", `inside/${script}`, ...args],
      minutes * 60_000,
      keep,
    );
    keep(`\n## ended with ${result.exitCode}\n`);
    return result;
  }

  async #ended(): Promise<void> {
    const program = this.#program;
    if (program === undefined) return;
    const ended = await Promise.race([
      program.exited.then(() => true),
      Bun.sleep(STOP_MS).then(() => false),
    ]);
    if (!ended) throw new MachineError(`${this.#input.name} did not stop`);
    this.#program = undefined;
  }

  /** Shut the machine down in order, with everything written. */
  async shutDown(): Promise<void> {
    await this.#ssh(["sudo", "systemctl", "poweroff"], 30_000);
    await this.#ended();
  }

  /** End the machine in an instant. Nothing in it gets to write or say anything. */
  async cutPower(): Promise<void> {
    this.#program?.kill("SIGKILL");
    await this.#ended();
  }
}
