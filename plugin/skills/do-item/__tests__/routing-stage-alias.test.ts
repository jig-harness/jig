/** `routing.stages.drive`: a configuration-only name for the `rearm` stage's row, within one layer and across the merged layers. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLayeredConfig } from "../../../shared/config-layers.ts";
import { parseRoutingModels } from "../scripts/lib/routing.ts";
import { RoutingError } from "../scripts/lib/routing-fields.ts";
import { parseModels, parseStages } from "../scripts/lib/routing-models.ts";

let dir = "";
let home = "";
let repo = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "routing-stage-alias-"));
  home = join(dir, "home");
  repo = join(dir, "repo");
  mkdirSync(home);
  mkdirSync(join(repo, ".config"), { recursive: true });
  mkdirSync(join(repo, ".git"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The merged configuration of a host file and a repository file, read as the skills read it. */
function layered(host: string | null, repository: string | null) {
  if (host !== null) writeFileSync(join(home, "jig.yaml"), host);
  if (repository !== null)
    writeFileSync(join(repo, ".config", "jig.yaml"), repository);
  return loadLayeredConfig(repo, { JIG_HOME: home }).values;
}

const DRIVE_ROW = `routing:
  stages:
    drive:
      models:
        claude-code:
          standard: opus
`;

describe("routing.stages.drive", () => {
  it("is stored as the rearm row", () => {
    const stages = parseStages({
      drive: { models: { "claude-code": { standard: "opus" } } },
    });
    expect(Object.keys(stages)).toEqual(["rearm"]);
    expect(stages.rearm).toEqual({ "claude-code": { standard: "opus" } });
  });

  it("routes the rearm stage on the model it names", () => {
    const config = layered(null, DRIVE_ROW);
    expect(parseRoutingModels(config, "rearm")["claude-code"]?.standard).toBe(
      "opus",
    );
    expect(parseRoutingModels(config, "pickup")["claude-code"]?.standard).toBe(
      "sonnet",
    );
  });

  it("names a drive row's cell errors by the key the configuration wrote", () => {
    const { reported } = parseModels(
      undefined,
      {},
      {
        drive: { models: { "claude-code": { complex: "fable" } } },
      },
    );
    expect(
      reported.some((line) =>
        line.startsWith("routing.stages.drive.models.claude-code.complex"),
      ),
    ).toBe(true);
    expect(
      reported.some((line) => line.startsWith("routing.stages.rearm.")),
    ).toBe(false);
  });

  it("runs the same model checks as a rearm row", () => {
    expect(() =>
      parseRoutingModels(
        layered(
          null,
          `routing:
  stages:
    drive:
      models:
        claude-code:
          standard: "-bad"
`,
        ),
        "rearm",
      ),
    ).toThrow(RoutingError);
  });

  it("is refused beside rearm in one file", () => {
    expect(() =>
      parseStages({
        rearm: { models: { "claude-code": { standard: "opus" } } },
        drive: { models: { "claude-code": { complex: "opus" } } },
      }),
    ).toThrow(
      "routing.stages names both rearm and drive, one stage: drive is a configuration name for rearm; keep one",
    );
  });

  it("is refused beside rearm once the layers merge", () => {
    const config = layered(
      DRIVE_ROW,
      `routing:
  stages:
    rearm:
      models:
        claude-code:
          complex: opus
`,
    );
    expect(() => parseRoutingModels(config, "rearm")).toThrow(
      "routing.stages names both",
    );
  });
});
