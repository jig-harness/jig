/**
 * A stand-in for `mise settings get trusted_config_paths`: it prints, as a
 * TOML array, the paths mise would trust, `MISE_TRUSTED_CONFIG_PATHS` when
 * set (it replaces the configuration's), else `FIXTURE_MISE_GLOBAL_TRUST`,
 * which stands for the global configuration's. Any other call fails.
 *
 * Usage: bun fake-mise.ts settings get trusted_config_paths
 */
import { delimiter } from "node:path";

if (process.env.FIXTURE_MISE_STALL === "1") await Bun.sleep(2_000);
if (process.argv.slice(2).join(" ") !== "settings get trusted_config_paths") {
  console.error(`fake mise: unexpected ${process.argv.slice(2).join(" ")}`);
  process.exit(2);
}
const paths = (
  process.env.MISE_TRUSTED_CONFIG_PATHS ??
  process.env.FIXTURE_MISE_GLOBAL_TRUST ??
  ""
)
  .split(delimiter)
  .filter((path) => path !== "");
console.log(JSON.stringify(paths));
