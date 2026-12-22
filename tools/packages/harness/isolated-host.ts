// Scope: whether this host can isolate a managed agent, for the suites that
// start one. Elsewhere those tests are skipped, and JIG_REQUIRE_CONFINEMENT=1
// makes them run, and fail, instead.
const probe = (): string | undefined => {
  if (process.platform !== "linux") return `this is ${process.platform}`;
  try {
    const ran = Bun.spawnSync(
      [
        ..."/usr/bin/bwrap --unshare-all --unshare-user --disable-userns".split(
          " ",
        ),
        ..."--ro-bind / / --proc /proc -- /bin/true".split(" "),
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    return ran.exitCode === 0 ? undefined : ran.stderr.toString().trim();
  } catch (error) {
    return String(error);
  }
};

/** Whether the tests that start an isolated agent are skipped here, saying why. */
export function skipsIsolation(suite: string): boolean {
  if (process.env.JIG_REQUIRE_CONFINEMENT === "1") return false;
  const problem = probe();
  if (problem === undefined) return false;
  console.warn(
    `${suite}: skipped, no agent can be isolated here (${problem}). Set JIG_REQUIRE_CONFINEMENT=1 to make this an error.`,
  );
  return true;
}
