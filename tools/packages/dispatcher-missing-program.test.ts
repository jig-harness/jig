// The generated unit: its text, and in a real systemd user manager what it does
// when the installed program is missing or damaged and when the dispatcher ends.
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { CLAUDE_SIGN_IN } from "../../packages/dispatcher/src/host/runners.ts";
import { hostUnit, REPLACED } from "../../packages/dispatcher/src/host/unit.ts";
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import {
  fixtureUnitLimits,
  startGuardedUnit,
} from "./package-test-unit-owner.ts";

const directory = realpathSync(mkdtempSync(join(tmpdir(), "jig-missing-")));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// The unit has to name this path as it is, and `echo` would change it.
const folder = join(directory, "a\\tb");
mkdirSync(folder);
const program = join(folder, "main.js");
const runtime = join(directory, "sh");
const errors = join(directory, "errors");
const waits = join(directory, "waits");
const starts = join(directory, "starts");
const name = `jig-unit-test-${crypto.randomUUID()}.service`;

/** Put the program in place whole, as an installer does. A shell of the unit may
 * be reading the one before it: written into that file, the new text would
 * reach the shell from its middle on, and the unit would never say it began. */
function install() {
  const next = `${program}.new`;
  writeFileSync(next, `echo "$$" >> '${starts}'\nexec /bin/sleep 300\n`);
  renameSync(next, program);
}

/** What the unit is doing now, for a wait that ends in vain. */
function unitNow() {
  const keys = ["ActiveState", "SubState", "NRestarts", "MainPID"];
  const shown = Bun.spawnSync(
    ["systemctl", "--user", "show", "-p", keys.join(","), name],
    { timeout: 5_000 },
  );
  const state = shown.stdout.toString().trim();
  const pid = Number(/^MainPID=(\d+)$/m.exec(state)?.[1]);
  const read = (file: string) =>
    existsSync(file) ? readFileSync(file, "utf8") : "";
  // The process may end between the two looks.
  let main = "none";
  try {
    if (pid > 0)
      main = readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .replaceAll("\0", " ")
        .slice(0, 200);
  } catch {
    main = "gone";
  }
  return [
    state.replaceAll("\n", " ") || "systemctl did not answer",
    `main process: ${main}`,
    `starts written: ${read(starts).split("\n").length - 1}`,
    `last errors: ${JSON.stringify(read(errors).trimEnd().split("\n").slice(-4))}`,
  ].join("\n");
}

/** Wait for the unit, and say what it was doing if the wait ends in vain. */
async function unitReaches<T>(
  what: string,
  read: () => T | undefined | false,
): Promise<T> {
  try {
    return await eventually(what, read);
  } catch (cause) {
    throw new Error(`${(cause as Error).message}\n${unitNow()}`, { cause });
  }
}

/** Wait until the unit wrote `text`. */
const said = (text: string) =>
  unitReaches(
    text,
    () => existsSync(errors) && readFileSync(errors, "utf8").includes(text),
  );

/** Wait until the unit looked for its program three more times. */
async function looksOn() {
  const looks = () =>
    existsSync(waits) ? readFileSync(waits, "utf8").split("\n").length : 0;
  const before = looks();
  await unitReaches("three more looks", () => looks() >= before + 3);
}

/** The process of one start, the first being 1, once it wrote its number. */
const startOf = (count: number) =>
  unitReaches(`start ${count}`, () => {
    if (!existsSync(starts)) return undefined;
    const lines = readFileSync(starts, "utf8").split("\n").slice(0, -1);
    const pid = Number(lines[count - 1]);
    return pid > 1 && pid;
  });

function systemctl(...args: string[]) {
  const ran = Bun.spawnSync(["systemctl", "--user", ...args]);
  expectSpawnExit(ran, 0, `systemctl ${args[0]}`);
  return ran.stdout.toString().trim();
}
const property = (key: string) => systemctl("show", "-p", key, "--value", name);
const restarts = () => Number(property("NRestarts"));

const units = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "user");
const unitFile = join(units, name);
const dropIn = join(units, `${name}.d`);

const signInFile = join(directory, "agent.env");
const writeSignIn = (value: string) =>
  writeFileSync(signInFile, `${CLAUDE_SIGN_IN}=${value}\n`);

/** The sign-in of the program that one start became. */
async function signInOf(count: number) {
  const pid = await startOf(count);
  const read = (file: string) => readFileSync(`/proc/${pid}/${file}`, "utf8");
  // Both are empty for a moment while the process becomes `sleep`.
  const environment = await unitReaches(
    `the program of start ${count}`,
    () =>
      (read("cmdline").startsWith("/bin/sleep") && read("environ")) ||
      undefined,
  );
  const prefix = `${CLAUDE_SIGN_IN}=`;
  const found = environment.split("\0").find((each) => each.startsWith(prefix));
  return found?.slice(prefix.length);
}

/** Install the unit as `unit` prints it. */
function installUnit() {
  const command = [runtime, program];
  writeFileSync(unitFile, hostUnit({ command, program, signInFile }));
  systemctl("daemon-reload");
}

function startUnit() {
  return startGuardedUnit(
    name,
    { directory, installedUnitFiles: [unitFile, dropIn] },
    (dependencies) => {
      mkdirSync(dropIn, { recursive: true });
      // The `sleep` of the unit is short and notes the sign-in that it can read.
      const bin = join(directory, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "sleep"),
        `#!/bin/sh\necho "sign-in: $${CLAUDE_SIGN_IN}" >> '${waits}'\nexec /bin/sleep 0.05\n`,
        { mode: 0o755 },
      );
      const lines = ["[Unit]", ...dependencies, "[Service]"];
      lines.push(...fixtureUnitLimits, "RestartSec=100ms");
      lines.push(`Environment="PATH=${bin}:/usr/bin:/bin"`);
      lines.push(`StandardError=append:${errors}`, "");
      writeFileSync(join(dropIn, "test.conf"), lines.join("\n"));
      installUnit();
      systemctl("start", name);
    },
  );
}

test("the unit starts exactly the command it is given", () => {
  const unit = hostUnit({
    command: ["/opt/a b/bun", 'x"y', "50%", "$HOME", "a\\b"],
    program: "/opt/a b/main.js",
    signInFile: "/home/a b/50%/agent.env",
  });
  expect(unit).toContain("EnvironmentFile=-/home/a b/50%%/agent.env\n");
  expect(unit).toContain(
    '"/opt/a b/main.js" "/opt/a b/bun" "x\\"y" "50%%" "$$HOME" "a\\\\b"\n',
  );
});

test.skipIf(!hasUserManager)(
  "a missing or empty program is waited for, and only a stop or a replacement ends the unit",
  async () => {
    using _owner = startUnit();
    try {
      await said(`${runtime} is missing, empty or closed to this user`);
      // A copy onto a full disk leaves an empty file with its execute bit.
      writeFileSync(runtime, "", { mode: 0o755 });
      install();
      await looksOn();
      rmSync(program);
      rmSync(runtime);
      symlinkSync("/bin/sh", runtime);
      await said(`${program} is missing, empty or closed to this user`);
      writeFileSync(program, "");
      await looksOn();
      // One line for sixty looks.
      const lines = readFileSync(errors, "utf8").split("\n").length;
      const looks = readFileSync(waits, "utf8").split("\n").length;
      expect(lines).toBeLessThanOrEqual(looks / 60 + 2);

      // All of this was one start.
      expect(restarts()).toBe(0);
      // The sign-in comes with the program, as on a disk that is mounted late.
      // Nobody has to start the unit, and a new start reads the sign-in.
      writeSignIn("sign-in-1");
      install();
      expect(await signInOf(1)).toBe("sign-in-1");
      const first = await startOf(1);
      // Long enough to see a restart after an end of its own.
      await Bun.sleep(1_000);
      expect(property("MainPID")).toBe(String(first));
      expect(restarts()).toBe(1);
      expect(readFileSync(errors, "utf8").split("program-back")).toHaveLength(
        2,
      );

      // The program goes and comes back ten times, each time with a new sign-in.
      // That makes two restarts each time, and no start limit ends them.
      for (let round = 1; round <= 10; round++) {
        const pid = await startOf(round);
        expect(property("MainPID")).toBe(String(pid));
        rmSync(program);
        process.kill(pid, "SIGKILL");
        await looksOn();
        writeSignIn(`sign-in-${round + 1}`);
        install();
        expect(await signInOf(round + 1)).toBe(`sign-in-${round + 1}`);
        expect(restarts()).toBe(1 + 2 * round);
      }
      // The wait itself never had the sign-in, which its unit had read.
      expect(new Set(readFileSync(waits, "utf8").split("\n"))).toEqual(
        new Set(["sign-in: ", ""]),
      );

      // A program of blanks ends with success, which nobody asked for.
      const last = await startOf(11);
      const before = restarts();
      writeFileSync(program, "  \n");
      process.kill(last, "SIGKILL");
      await unitReaches(
        "restarts after a clean end",
        () => restarts() >= before + 3,
      );
      install();
      await startOf(12);

      // A restart would come after 0.1 s.
      systemctl("stop", name);
      await Bun.sleep(1_000);
      expect(property("ActiveState")).toBe("inactive");
      writeFileSync(program, `exit ${REPLACED}\n`);
      systemctl("start", name);
      await unitReaches(
        "the replaced dispatcher's end",
        () => property("ActiveState") === "failed",
      );
      await Bun.sleep(1_000);
      expect(property("ActiveState")).toBe("failed");
      expect(property("ExecMainStatus")).toBe(String(REPLACED));
    } finally {
      Bun.spawnSync(["systemctl", "--user", "stop", name]);
      Bun.spawnSync(["systemctl", "--user", "reset-failed", name]);
    }
  },
  90_000,
);
