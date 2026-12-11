/**
 * A host file and a repository file for one test, and the merged
 * configuration the two make, read the way the skills read it: `layered()`
 * writes the files the test names and returns the values, and `home` and
 * `repo` are the paths for a test that writes a third file or reads one
 * layer itself.
 *
 * The directory is made before every test and removed after it, so each test
 * starts with no files, and the environment is passed to the reader rather
 * than set on this process.
 */
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLayeredConfig } from "../../../shared/config-layers.ts";

/** The two configuration files one test reads: a host's and a repository's. */
export interface LayeredConfigFixture {
  /** The host's directory, which holds `jig.yaml` (`JIG_HOME`). */
  home: string;
  /** The repository's checkout, which holds `.config/jig.yaml`. */
  repo: string;
  /**
   * The merged configuration of the `host` and `repository` files, written
   * only where each is not null, read as the skills read it.
   */
  layered(
    host: string | null,
    repository: string | null,
  ): Record<string, unknown>;
}

/**
 * A fixture whose directory is made before each test and removed after it.
 * `prefix` names that directory, for the message of a failure.
 */
export function useLayeredConfig(prefix: string): LayeredConfigFixture {
  let dir = "";
  const fixture: LayeredConfigFixture = {
    home: "",
    repo: "",
    layered(host, repository) {
      if (host !== null) writeFileSync(join(fixture.home, "jig.yaml"), host);
      if (repository !== null)
        writeFileSync(join(fixture.repo, ".config", "jig.yaml"), repository);
      return loadLayeredConfig(fixture.repo, {
        JIG_HOME: fixture.home,
      }).values;
    },
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), prefix));
    fixture.home = join(dir, "home");
    fixture.repo = join(dir, "repo");
    mkdirSync(fixture.home);
    mkdirSync(join(fixture.repo, ".config"), { recursive: true });
    mkdirSync(join(fixture.repo, ".git"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  return fixture;
}
