// Scope: the program inside the install script. It trusts two keys, the ones
// at the top of that script, reads the channel's key changes and withdrawals
// by them, and checks the signed list and every file. Only then does it start
// the `jig` that it downloaded, which does the rest (set-up.ts). What it
// downloaded is removed in any case, and a refusal leaves no trace.
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { digestOf } from "../digest.ts";
import { programFile, type ReleaseManifest } from "../manifest.ts";
import { harnessDir, jigHome, recordPath } from "../record.ts";
import {
  declined,
  errorName,
  exitCodeOf,
  ok,
  type Outcome,
  refuse,
} from "../refusal.ts";
import {
  holdInstallLock,
  installLockFile,
  startLockFile,
} from "../switch/lock.ts";
import { removeEmpty } from "../switch/remove.ts";
import { type SignedList, signedList } from "../trust/believe.ts";
import {
  KEY_CHANGES_FILE,
  newestList,
  numberedList,
  publishedIn,
  publishedOn,
  WITHDRAWALS_FILE,
} from "../trust/channel.ts";
import { downloadsDir, withDownloaded } from "../trust/fetch-release.ts";
import { withdrawnProblem } from "../trust/keys.ts";
import {
  CHANNELS,
  type Channel,
  firstDay,
  learn,
  type Published,
} from "../trust/seen.ts";
import { FIRST_INSTALL_COMMAND } from "./command.ts";

interface Asked {
  readonly mainKey: string;
  readonly spareKey: string;
  readonly channel: Channel;
  readonly sequence: number | undefined;
  /** A folder that somebody carried here, read in the channel's place. */
  readonly from: string | undefined;
  /** What goes to `jig` as it is. */
  readonly rest: readonly string[];
}

function asked(args: readonly string[]): Asked | undefined {
  const { values } = parseArgs({
    args: [...args],
    options: {
      "main-key": { type: "string", default: "" },
      "spare-key": { type: "string", default: "" },
      channel: { type: "string", default: "stable" },
      release: { type: "string" },
      from: { type: "string" },
      bun: { type: "string" },
      "new-bun": { type: "string" },
      yes: { type: "boolean", default: false },
    },
  });
  const channel = CHANNELS.find((each) => each === values.channel);
  const sequence =
    values.release === undefined ? undefined : Number(values.release);
  if (
    channel === undefined ||
    (sequence !== undefined &&
      !(Number.isSafeInteger(sequence) && sequence > 0))
  )
    return undefined;
  return {
    mainKey: values["main-key"],
    spareKey: values["spare-key"],
    channel,
    sequence,
    from: values.from === undefined ? undefined : resolve(values.from),
    rest: [
      ...(values.bun === undefined ? [] : ["--bun", values.bun]),
      ...(values["new-bun"] === undefined
        ? []
        : ["--new-bun", values["new-bun"]]),
      ...(values.yes ? ["--yes"] : []),
    ],
  };
}

/** The signed list that is asked for, when nothing the channel or the folder says speaks against it. */
async function believed({
  mainKey,
  spareKey,
  channel,
  sequence,
  from,
}: Asked): Promise<
  Outcome<{ readonly list: SignedList; readonly published: Published }>
> {
  const first = firstDay({ mainKey, spareKey }, channel);
  if (!first.ok)
    return declined(
      `this install script does not hold the keys of Jig's releases (${first.reason})`,
    );
  const bytes =
    from !== undefined
      ? fileIn(from, "manifest.json")
      : await (sequence === undefined
          ? newestList(channel)
          : numberedList(sequence));
  if (!bytes.ok) return bytes;
  const published =
    from === undefined ? await publishedOn(channel) : publishedIn(from);
  if (!published.ok) return published;
  const known = learn(first.value, published.value, "channel");
  if (!known.ok) return known;
  const list = signedList(bytes.value, known.value);
  if (!list.ok) return list;
  const { trust, withdrawals } = known.value;
  const { release } = list.value;
  if (sequence !== undefined && release.sequence !== sequence)
    return declined(
      `release ${sequence} was asked for, and the list is of release ${release.sequence}`,
    );
  return (
    withdrawnProblem(trust, withdrawals, release) ??
    ok({ list: list.value, published: published.value })
  );
}

function fileIn(folder: string, name: string): Outcome<Buffer> {
  try {
    return ok(readFileSync(join(folder, name)));
  } catch (error) {
    return refuse(
      "invalid-request",
      `${join(folder, name)} could not be read (${errorName(error)})`,
    );
  }
}

/**
 * A copy of the program in a carried folder, held to the list. What is checked
 * is what runs: others may be able to write to that folder, and this script's
 * own is private. The program checks the other files when it installs them.
 */
function programFrom(
  folder: string,
  manifest: ReleaseManifest,
  platform: string,
): Outcome<string> {
  const file = programFile(manifest, platform);
  if (!file.ok) return file;
  const bytes = fileIn(folder, file.value.name);
  if (!bytes.ok) return bytes;
  if (digestOf(bytes.value) !== file.value.digest)
    return declined(
      `${file.value.name} was changed: it is not the file that the signed list names`,
    );
  const copy = resolve("jig");
  writeFileSync(copy, bytes.value, { flag: "wx", mode: 0o755 });
  return ok(copy);
}

/** Has the checked `program` ask its questions and install the release in `folder`. */
async function hand(
  program: string,
  folder: string,
  { mainKey, spareKey, channel, from, rest }: Asked,
): Promise<number> {
  const started = Bun.spawn(
    [
      program,
      FIRST_INSTALL_COMMAND,
      ...["--release", folder, "--channel", channel],
      ...["--main-key", mainKey, "--spare-key", spareKey],
      ...(from === undefined ? [] : ["--carried"]),
      ...rest,
    ],
    { stdio: ["inherit", "inherit", "inherit"] },
  );
  return started.exited;
}

/** Takes away the empty folders of a first install that came to nothing. One that another command holds stays, with its lock. */
async function sweep(home: string): Promise<void> {
  for (const dir of [downloadsDir(home), harnessDir(home)]) {
    if (dir === harnessDir(home) && existsSync(recordPath(home))) return;
    const found = lstatSync(dir, { throwIfNoEntry: false });
    if (found === undefined) continue;
    if (!found.isDirectory()) return;
    const lock = await holdInstallLock(dir);
    if (!lock.ok) return;
    using _held = lock.value;
    for (const file of [startLockFile(dir), installLockFile(dir)])
      rmSync(file, { force: true });
    removeEmpty(dir);
  }
  removeEmpty(home);
}

const STOPS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

async function main(args: readonly string[]): Promise<number> {
  const request = asked(args);
  if (request === undefined) {
    process.stderr.write(
      "jig: --channel is stable or latest, and --release is a release number\n",
    );
    return 2;
  }
  const home = jigHome(process.env.JIG_HOME);
  const platform = `${process.platform}-${process.arch}`;
  const found = await believed(request);
  const refused = (reason: string) =>
    process.stderr.write(`jig: ${reason}. Nothing was installed\n`);
  if (!found.ok) {
    refused(found.reason);
    return exitCodeOf(found.code);
  }
  const { list, published } = found.value;
  const { manifest, bytes, release } = list;
  process.stderr.write(
    `jig: release ${release.sequence} is signed with a key that counts, and is not withdrawn\n`,
  );
  const { from } = request;
  if (from !== undefined) {
    const program = programFrom(from, manifest, platform);
    if (program.ok) {
      const code = await hand(program.value, from, request);
      await sweep(home);
      return code;
    }
    refused(program.reason);
    return exitCodeOf(program.code);
  }
  // Ends by the same signal once nothing is left, so that the script sees it.
  // Only for as long as this process holds the folder: it may be another's.
  const stop = (signal: NodeJS.Signals) => {
    rmSync(downloadsDir(home), { recursive: true, force: true });
    void sweep(home).finally(() => process.kill(process.pid, signal));
  };
  const begin = () => {
    for (const signal of STOPS) process.once(signal, stop);
  };
  const end = () => {
    for (const signal of STOPS) {
      process.removeListener(signal, stop);
      process.on(signal, () => undefined);
    }
  };
  const done = await withDownloaded(
    { home, platform, installed: undefined, whenHeld: begin },
    { bytes, manifest },
    async (folder) => {
      // From here on the other program decides what an interruption leaves.
      end();
      // It learns its first key changes and withdrawals from beside the release.
      writeFileSync(
        join(folder, KEY_CHANGES_FILE),
        published.keyChanges.join(""),
      );
      writeFileSync(
        join(folder, WITHDRAWALS_FILE),
        published.withdrawals.join(""),
      );
      const program = join(folder, `jig-${platform}`);
      chmodSync(program, 0o755);
      return ok(await hand(program, folder, request));
    },
  );
  end();
  await sweep(home);
  if (done.ok) return done.value;
  process.stderr.write(`jig: ${done.reason}\n`);
  return exitCodeOf(done.code);
}

process.exitCode = await main(process.argv.slice(2));
