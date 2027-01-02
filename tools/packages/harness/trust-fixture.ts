// Scope: a machine that follows a channel, and the channel: a folder served on
// this machine in the place of GitHub. Every key is made for the test. The
// server can cut an answer off, change it or not answer, so each way that a
// download goes wrong is seen by the real command line.
import assert from "node:assert/strict";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import {
  claimOf,
  type ReleasedFile,
} from "../../../packages/harness/src/manifest.ts";
import {
  KEY_CHANGE,
  type NamedRelease,
  WITHDRAWAL,
} from "../../../packages/harness/src/trust/keys.ts";
import type { Seen } from "../../../packages/harness/src/trust/seen.ts";
import {
  type Form,
  lineOf,
  signedBytesOf,
} from "../../../packages/harness/src/trust/signed-line.ts";
import { currentMs } from "../../../plugin/shared/time.ts";
import {
  type ReleaseEdit,
  type SwitchMachine,
  switchMachine,
} from "./switch-fixture.ts";
import type { Rig } from "./switch-program.ts";

export interface Keys {
  readonly privateKey: KeyObject;
  /** As a record, a key file and a key change write it. */
  readonly text: string;
  readonly id: string;
}

/** A pair of keys as the fixtures use it. */
export function keysOf({
  privateKey,
  publicKey,
}: {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}): Keys {
  const der = publicKey.export({ format: "der", type: "spki" });
  return { privateKey, text: der.toString("base64"), id: digestOf(der) };
}
export const makeKeys = (): Keys => keysOf(generateKeyPairSync("ed25519"));

/** A line of `form` with `body`, signed by `key`. */
export const signLine = (
  form: Form<unknown>,
  body: object,
  key: Keys,
): string =>
  lineOf(form, body, {
    keyId: key.id,
    value: sign(null, signedBytesOf(form, body), key.privateKey).toString(
      "base64",
    ),
  });

/** A key change from `main` to two new keys, as the spare signs it. */
export const keyChange = (
  number: number,
  main: Keys,
  next: { readonly main: Keys; readonly spare: Keys },
  signedBy: Keys,
  releases: readonly NamedRelease[] = [],
  edit: object = {},
): string =>
  signLine(
    KEY_CHANGE,
    {
      number,
      date: "2027-03-01",
      withdraws: main.id,
      mainKey: next.main.text,
      spareKey: next.spare.text,
      releases,
      reason: "The main key leaked.",
      ...edit,
    },
    signedBy,
  );

export const withdrawal = (
  releases: readonly NamedRelease[],
  signedBy: Keys,
  reason = "It loses results.",
): string =>
  signLine(WITHDRAWAL, { date: "2027-02-01", releases, reason }, signedBy);

/** What the server does with the answer to the first path that ends so. */
export type Fault =
  | { readonly path: string; readonly cutAfter: number }
  | { readonly path: string; readonly change: (bytes: Buffer) => Buffer }
  | { readonly path: string; readonly status: number }
  /** Says when it was asked, and answers after `until`, or never. */
  | {
      readonly path: string;
      readonly asked: () => void;
      readonly until?: Promise<void>;
    }
  | { readonly path: string; readonly to: string };

const RAW = "raw.githubusercontent.com/jig-harness/jig";
const RELEASES = "github.com/jig-harness/jig/releases/download";

export type Channel = "stable" | "latest";

/** What a channel shows. What is left out stays as it was. */
export interface Shown {
  readonly release?: string;
  readonly keyChanges?: readonly string[];
  readonly withdrawals?: readonly string[];
}

/** A machine with nothing installed, and two channels that show nothing yet. */
export function trustMachine() {
  const m: SwitchMachine = switchMachine();
  const main = keysOf(m.signer);
  const spare = makeKeys();
  const spareFile = m.at("spare.pub");
  writeFileSync(spareFile, `${spare.text}\n`);
  const web = m.at("web");
  const asked: string[] = [];
  let faults: readonly Fault[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      const fault = faults.find(({ path }) => pathname.endsWith(path));
      if (fault !== undefined && "status" in fault)
        return new Response("no", { status: fault.status });
      if (fault !== undefined && "asked" in fault) {
        fault.asked();
        await (fault.until ?? new Promise<void>(() => undefined));
        return new Response(Bun.file(join(web, pathname)));
      }
      if (fault !== undefined && "to" in fault)
        return new Response(null, {
          status: 302,
          headers: { location: fault.to },
        });
      const file = join(web, pathname);
      if (!existsSync(file)) return new Response("none", { status: 404 });
      const bytes = readFileSync(file);
      if (fault !== undefined && "change" in fault)
        return new Response(new Uint8Array(fault.change(bytes)));
      if (fault === undefined) return new Response(new Uint8Array(bytes));
      // The length of the whole, and then the connection ends.
      const part = new Uint8Array(bytes.subarray(0, fault.cutAfter));
      return new Response(
        new ReadableStream({
          async pull(controller) {
            controller.enqueue(part);
            await Bun.sleep(20);
            controller.error(new Error("cut"));
          },
        }),
        { headers: { "content-length": String(bytes.length) } },
      );
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const rig = (edit: Partial<Rig> = {}) => m.setRig({ web: origin, ...edit });
  rig();

  const write = (path: string, text: string | Buffer) => {
    mkdirSync(dirname(join(web, path)), { recursive: true });
    writeFileSync(join(web, path), text);
  };

  /** What `release` is called in a key change or a withdrawal. */
  const named = (release: string): NamedRelease => {
    const bytes = readFileSync(join(release, "manifest.json"));
    const claimed = claimOf(bytes);
    assert(claimed.ok, "the list of a release that a test made");
    return { sequence: claimed.value.sequence, digest: digestOf(bytes) };
  };

  /** Makes a release and publishes its list and files, each under its address. */
  function publish(
    name: string,
    sequence: number,
    edit: ReleaseEdit = {},
  ): string {
    const at = (file: ReleasedFile) => ({
      ...file,
      url: `https://${RELEASES}/v${name}/${file.name}`,
    });
    const release = m.makeRelease(name, sequence, {
      ...edit,
      list(list) {
        const { plugin, jig, dispatcher } = list.parts;
        const whole = {
          ...list,
          parts: {
            ...list.parts,
            plugin: { ...plugin, files: plugin.files.map(at) },
            jig: { ...jig, files: jig.files.map(at) },
            dispatcher: { ...dispatcher, files: dispatcher.files.map(at) },
          },
        };
        return edit.list?.(whole) ?? whole;
      },
    });
    const files = readdirSync(release).filter(
      (file) => file !== "manifest.json",
    );
    for (const file of files)
      write(`${RELEASES}/v${name}/${file}`, readFileSync(join(release, file)));
    write(
      `${RELEASES}/release-${sequence}/manifest.json`,
      readFileSync(join(release, "manifest.json")),
    );
    return release;
  }

  /** Moves a channel to what `shown` says. */
  function show(channel: Channel, shown: Shown): void {
    const at = `${RAW}/${channel}/release`;
    if (shown.release !== undefined)
      write(
        `${at}/manifest.json`,
        readFileSync(join(shown.release, "manifest.json")),
      );
    if (shown.keyChanges !== undefined)
      write(`${at}/key-changes.jsonl`, shown.keyChanges.join(""));
    if (shown.withdrawals !== undefined)
      write(`${at}/withdrawals.jsonl`, shown.withdrawals.join(""));
  }
  for (const channel of ["stable", "latest"] as const)
    show(channel, { keyChanges: [], withdrawals: [] });

  const trustFile = join(m.harness, "trust.json");
  const seen = (): Seen => JSON.parse(readFileSync(trustFile, "utf8"));
  return {
    ...m,
    main,
    spare,
    spareFile,
    web,
    origin,
    rig,
    /** Every path that was asked for, in order. */
    asked,
    publish,
    show,
    named,
    setFaults(next: readonly Fault[]) {
      faults = next;
    },
    /** Keeps a copy of both channels as they are now, and gives what puts it back. */
    copyOfChannels(): () => void {
      const copy = m.at(`channels-${asked.length}`);
      cpSync(join(web, RAW), copy, { recursive: true });
      return () => cpSync(copy, join(web, RAW), { recursive: true });
    },
    /** The first install from a folder, by the two keys, on `channel`. */
    async follow(
      release: string,
      channel: Channel = "stable",
      more: readonly string[] = [],
    ) {
      const ran = await m.install(release, [
        ...more,
        "--spare-key",
        spareFile,
        "--channel",
        channel,
      ]);
      if (ran.exitCode !== 0) return ran;
      // The install script asked the channel; an install from a folder did not.
      writeFileSync(
        trustFile,
        JSON.stringify({ ...seen(), checkedAtMs: currentMs() }),
      );
      return ran;
    },
    trustFile,
    seen,
    /** What is installed: every file of the home but what the machine remembers of the channel. */
    installed: () =>
      Object.fromEntries(
        Object.entries(m.contents()).filter(
          ([name]) => !/\/(?:trust\.json|downloads(?:\/.*)?)$/.test(name),
        ),
      ),
    downloads: () =>
      existsSync(join(m.harness, "downloads"))
        ? readdirSync(join(m.harness, "downloads")).filter(
            (name) => name !== "install.lock",
          )
        : [],
    [Symbol.dispose]: () => {
      server.stop(true);
      rmSync(m.scratch, { recursive: true, force: true });
    },
  };
}
export type TrustMachine = ReturnType<typeof trustMachine>;
