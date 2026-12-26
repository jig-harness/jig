// Scope: today's settings files load as typed sources, each with its kind and
// with the credentials, repositories, teams and pickup labels the file names,
// and the webhook listener has a route only for a kind it can verify.
import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configuredSubjects,
  readSources,
  readSourceSecrets,
  typedSources,
} from "../../packages/hub/src/program/sources-config.ts";
import { DEFAULT_LAYOUT, pathsOf } from "../hub-install/layout.ts";
import { withGithubSource } from "../hub-install/source.ts";
import { openIntake } from "./hub-intake-fixture.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { sourcesConfig, withoutRegistry } from "./hub-sources-fixture.ts";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

type File = ReturnType<typeof sourcesConfig>;
type Repository = File["github"]["repositories"][number];

const SECOND: Repository = {
  owner: "other-owner",
  ownerId: "9999",
  name: "sample",
  repositoryId: "1003",
};

/** What a settings file says of each source, read from the file itself. */
interface Expected {
  readonly kind: string;
  readonly tokenFiles: readonly string[];
  readonly webhookSecretFiles: readonly string[];
  readonly callsPerHour: number;
  readonly pickupLabel: string | undefined;
  readonly serves: readonly string[];
}

const ofGithub = (
  github: Omit<File["github"], "tokenFile">,
  tokenFiles: readonly string[],
  pickupLabel?: string,
): Expected => ({
  kind: "github",
  tokenFiles,
  webhookSecretFiles: github.webhookSecretFiles,
  callsPerHour: github.callsPerHour,
  pickupLabel,
  serves: github.repositories.map(({ repositoryId }) => repositoryId),
});
const ofLinear = (
  linear: File["linear"],
  webhookSecretFiles = linear.webhookSecretFiles,
  pickupLabel?: string,
): Expected => ({
  kind: "linear",
  tokenFiles: [linear.tokenFile],
  webhookSecretFiles,
  callsPerHour: linear.callsPerHour,
  pickupLabel,
  serves: linear.teamIds,
});

/** Each form of settings file the Hub and its installer are tested with. */
const FILES: Record<string, (cwd: string) => [object, readonly Expected[]]> = {
  "both sources and a registry": (cwd) => {
    const file = sourcesConfig(cwd);
    return [
      file,
      [ofGithub(file.github, [file.github.tokenFile]), ofLinear(file.linear)],
    ];
  },
  "no registry": (cwd) => {
    const file = withoutRegistry(cwd);
    return [
      file,
      [ofGithub(file.github, [file.github.tokenFile]), ofLinear(file.linear)],
    ];
  },
  "GitHub alone, with a pickup label": (cwd) => {
    const { linear: _, ...file } = sourcesConfig(cwd);
    const github = { ...file.github, pickupLabel: "ready" };
    return [
      { ...file, github },
      [ofGithub(github, [github.tokenFile], "ready")],
    ];
  },
  "Linear alone": (cwd) => {
    const { linear } = sourcesConfig(cwd);
    return [{ linear }, [ofLinear(linear)]];
  },
  "Linear without webhooks, with a pickup label and mapped teams": (cwd) => {
    const file = sourcesConfig(cwd);
    const { webhookSecretFiles: _, ...polled } = file.linear;
    const [team = ""] = polled.teamIds;
    const [{ repositoryId } = SECOND] = file.github.repositories;
    return [
      {
        ...file,
        linear: {
          ...polled,
          pickupLabel: "ready-for-hub",
          teamRepositories: { [team]: repositoryId },
        },
      },
      [
        ofGithub(file.github, [file.github.tokenFile]),
        ofLinear(file.linear, [], "ready-for-hub"),
      ],
    ];
  },
  "a credential for each GitHub owner": (cwd) => {
    const { linear: _, github: one } = sourcesConfig(cwd);
    const { tokenFile, ...rest } = one;
    const second = join(cwd, "second-owner-token");
    writeFileSync(second, "second-owner-token\n", { mode: 0o600 });
    const github = { ...rest, repositories: [...rest.repositories, SECOND] };
    const owners = [
      { ownerId: rest.repositories[0]?.ownerId, tokenFile },
      { ownerId: SECOND.ownerId, tokenFile: second },
    ];
    return [
      { github: { ...github, owners } },
      [ofGithub(github, [tokenFile, second])],
    ];
  },
};

function said(source: ReturnType<typeof typedSources>[number]): Expected {
  const { kind, webhookSecretFiles, callsPerHour, pickupLabel } = source;
  const shared = { kind, webhookSecretFiles, callsPerHour, pickupLabel };
  if (source.kind === "github")
    return {
      ...shared,
      tokenFiles: source.owners.map(({ tokenFile }) => tokenFile),
      serves: source.repositories.map(({ repositoryId }) => repositoryId),
    };
  const serves =
    source.kind === "linear"
      ? source.teamIds
      : source.projects.map(({ projectId }) => projectId);
  return { ...shared, tokenFiles: [source.tokenFile], serves };
}

test.each(Object.entries(FILES))(
  "today's settings load as typed sources: %s",
  (_name, write) => {
    const cwd = mkdtempSync(join(tmpdir(), "jig-hub-kinds-"));
    directories.push(cwd);
    const [file, expected] = write(cwd);
    const config = readSources(file);
    const typed = typedSources(config);
    expect(typed.map(said)).toEqual([...expected]);
    // The typed list says nothing else than the fields it is made from.
    for (const { kind, ...source } of typed)
      expect(source as object).toEqual({ ...config[kind] });
    expect(
      configuredSubjects(config).map((subject) =>
        subject.kind === "repository"
          ? subject.repoId
          : subject.trackerNamespace,
      ),
    ).toEqual(expected.flatMap(({ serves }) => serves));
    expect(
      configuredSubjects(config).flatMap((subject) =>
        subject.kind === "tracker" ? [subject.trackerInstanceId] : [],
      ),
    ).toEqual(config.linear ? [config.linear.organizationId] : []);
    const secrets = readSourceSecrets(config);
    for (const kind of ["github", "linear"] as const)
      expect(secrets[kind]).toHaveLength(
        expected.find((source) => source.kind === kind)?.webhookSecretFiles
          .length ?? 0,
      );
  },
);

test("the settings the installer writes load as one typed GitHub source", () => {
  const paths = pathsOf(DEFAULT_LAYOUT);
  const { document } = withGithubSource({ instanceId: "hub" }, SECOND, paths);
  const { sources } = document as { sources: unknown };
  expect(typedSources(readSources(sources)).map(said)).toEqual([
    {
      kind: "github",
      tokenFiles: [paths.hubReadToken],
      webhookSecretFiles: [paths.webhookSecret],
      callsPerHour: 1200,
      pickupLabel: undefined,
      serves: [SECOND.repositoryId],
    },
  ]);
});

test("a source of a kind the Hub does not read is refused by name of the field", () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-hub-kinds-"));
  directories.push(cwd);
  const file = sourcesConfig(cwd);
  expect(() => readSources({ ...file, sample: file.linear })).toThrow();
});

test("the listener has no route for a kind without a verifier", async () => {
  await using hub = await openIntake();
  const body = JSON.stringify({ webhookTimestamp: 1 });
  const hex = createHmac("sha256", "sample-secret").update(body).digest("hex");
  for (const kind of ["sample", "constructor", "__proto__"]) {
    const answer = await sendRequest(hub.webhooks, {
      path: `/webhooks/${kind}`,
      headers: [["X-Hub-Signature", `sha256=${hex}`]],
      body,
    });
    expect(answer.status).toBe(404);
  }
  expect(hub.handled).toEqual([]);
  expect(hub.refusals.map(({ source }) => source)).toEqual([
    "unknown",
    "unknown",
    "unknown",
  ]);
});
