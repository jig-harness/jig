import { runRooted } from "./child.ts";

/** Print how the servers of `start-hub-postgres.sh` are and what they said
 * last. A test only sees that one gave no answer. */
export async function showPostgresServers(cwd: string): Promise<void> {
  for (const server of ["primary", "standby"]) {
    const name = `jig-hub-postgres-${server}`;
    for (const command of [
      ["ps", "--all", "--filter", `name=^${name}$`],
      ["logs", "--tail", "100", name],
    ]) {
      const { output } = await runRooted(["docker", ...command], {
        cwd,
        timeoutSec: 10,
      });
      console.error(output.trim());
    }
  }
}
