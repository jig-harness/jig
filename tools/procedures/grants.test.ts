import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isoFromMs } from "../../plugin/shared/time.ts";
import { CEILINGS } from "./contract.ts";
import {
  currentAuthority,
  hostSources,
  POLICY_MAX_AGE,
  placeProblem,
  preparedAuthority,
} from "./grants.ts";
import {
  type GrantsDoc,
  INSTANCE,
  type MachineDoc,
  MODEL,
  REPOSITORY,
  type TestHost,
  testHost,
} from "./test-host.ts";

let host: TestHost;

beforeEach(() => {
  host = testHost();
});
afterEach(() => host.cleanup());

const authority = () => currentAuthority(host.request, host.sources);

/** The reason the host's files deny the request, or that they do not. */
function denial(): string {
  const read = authority();
  if (read.ok) return "granted";
  expect(read.failure.code).toBe("denied");
  return read.failure.reason;
}

function binding(): string {
  const read = authority();
  expect(read.ok ? "granted" : read.failure.reason).toBe("granted");
  return read.ok ? read.value.binding : "";
}

const repository = (doc: GrantsDoc) =>
  doc.repositories[REPOSITORY] as NonNullable<
    GrantsDoc["repositories"][string]
  >;
const instance = (doc: GrantsDoc) =>
  repository(doc).instances[INSTANCE] as NonNullable<
    GrantsDoc["repositories"][string]["instances"][string]
  >;
const profile = (doc: GrantsDoc) =>
  doc.profiles.investigator as NonNullable<GrantsDoc["profiles"][string]>;
const account = (doc: MachineDoc) => doc.accounts[0] as Record<string, unknown>;

describe("a host that grants everything the procedure asks", () => {
  test("answers the route, its price and the ceilings", () => {
    const read = authority();
    expect(read.ok ? "granted" : read.failure.reason).toBe("granted");
    if (!read.ok) return;
    expect(read.value.limits).toEqual({ ...CEILINGS });
    expect(read.value.route).toMatchObject({
      account: "judge",
      provider: "anthropic",
      url: "http://127.0.0.1:9/v1/messages",
      scheme: "api-key",
      model: MODEL,
      effort: "medium",
      price: { input: 4_000_000, output: 20_000_000 },
      cap: { daily: 5_000_000, perRun: null, zone: "UTC" },
    });
    expect(read.value.route.identity).toStartWith("provider:anthropic:");
    expect(read.value.binding).toMatch(/^[0-9a-f]{64}$/);
  });

  test("keeps both files under the Jig home", () => {
    const sources = hostSources({ JIG_HOME: host.dir });
    expect(sources).toMatchObject({
      grantsFile: host.sources.grantsFile,
      machineFile: host.sources.machineFile,
    });
    expect(currentAuthority(host.request, sources).ok).toBe(true);
  });

  test("takes the lowest of the ceiling, the grant and the request", () => {
    host.grant((doc) => {
      instance(doc).limits = { judge_ms: 90_000, output_tokens: 1_000 };
    });
    const read = currentAuthority(
      { ...host.request, limits: { judgeMs: 120_000, inputTokens: 2_000 } },
      host.sources,
    );
    expect(read.ok && read.value.limits).toEqual({
      ...CEILINGS,
      judgeMs: 90_000,
      outputTokens: 1_000,
      inputTokens: 2_000,
    });
  });

  test("is read from disk again at every call", () => {
    expect(denial()).toBe("granted");
    host.grant((doc) => {
      instance(doc).access = ["snapshot.read"];
    });
    expect(denial()).toContain("judge.send");
    host.grant();
    expect(denial()).toBe("granted");
    rmSync(host.sources.machineFile);
    expect(denial()).toContain("machine file");
  });
});

describe("a grants file this host cannot rely on", () => {
  test("is denied when it is absent, not YAML or of another version", () => {
    writeFileSync(host.sources.grantsFile, "version: [1\n");
    expect(denial()).toContain("YAML");
    host.grant((doc) => {
      doc.version = 2;
    });
    expect(denial()).toContain("version");
    rmSync(host.sources.grantsFile);
    expect(denial()).toContain("grants nothing");
  });

  test("is denied when group or others may write it", () => {
    for (const mode of [0o620, 0o602]) {
      chmodSync(host.sources.grantsFile, mode);
      expect(denial()).toContain("writable by group or others");
    }
    chmodSync(host.sources.grantsFile, 0o644);
    expect(denial()).toBe("granted");
  });

  test("is denied when it is not a regular file, or another user's", () => {
    const at = (grantsFile: string) => {
      const read = currentAuthority(host.request, {
        ...host.sources,
        grantsFile,
      });
      return read.ok ? "granted" : read.failure.reason;
    };
    expect(at(join(host.dir, "procedures"))).toContain("not a regular file");
    // A file only root owns; root itself has no other user's file to name.
    if (process.getuid?.() !== 0)
      expect(at("/etc/passwd")).toContain("not owned by this user");
  });

  test("is denied inside a Git working tree, named there or resolved to there", () => {
    const tree = join(host.dir, "checkout");
    mkdirSync(join(tree, ".git"), { recursive: true });
    const inside = join(tree, "host.yaml");
    renameSync(host.sources.grantsFile, inside);
    symlinkSync(inside, host.sources.grantsFile);
    expect(denial()).toContain("Git working tree");
    // A link that a checkout carries can be turned by a commit, wherever it points.
    rmSync(host.sources.grantsFile);
    host.grant();
    rmSync(inside);
    symlinkSync(host.sources.grantsFile, inside);
    const named = currentAuthority(host.request, {
      ...host.sources,
      grantsFile: inside,
    });
    expect(named.ok ? "granted" : named.failure.reason).toContain(
      "Git working tree",
    );
  });

  test("is read through a link that stays outside every working tree", () => {
    const real = join(host.dir, "grants.yaml");
    renameSync(host.sources.grantsFile, real);
    symlinkSync(real, host.sources.grantsFile);
    expect(denial()).toBe("granted");
  });

  test("a directory lies in a working tree by its name, and by where its links lead", () => {
    const tree = join(host.dir, "checkout");
    mkdirSync(join(tree, ".git"), { recursive: true });
    mkdirSync(join(tree, "inner"));
    const [outward, inward] = [join(tree, "link"), join(host.dir, "link")];
    symlinkSync(join(host.dir, "procedures"), outward);
    symlinkSync(join(tree, "inner"), inward);
    for (const directory of [outward, inward]) {
      expect(placeProblem(directory)).toContain("Git working tree");
      // One that does not exist yet is judged by the nearest above it that does.
      expect(placeProblem(join(directory, "a", "b"))).toContain(
        "Git working tree",
      );
    }
    expect(placeProblem(join(host.dir, "a", "b"))).toBeNull();
  });

  test("a directory whose links lead nowhere that can be told is not taken for a safe place", () => {
    const loop = join(host.dir, "loop");
    symlinkSync(loop, loop);
    expect(placeProblem(join(loop, "a"))).toContain("ELOOP");
    const named = currentAuthority(host.request, {
      ...host.sources,
      grantsFile: join(loop, "host.yaml"),
    });
    expect(named).toMatchObject({ failure: { code: "denied" } });
  });

  test("is denied when it is longer than any grants file", () => {
    const text = readFileSync(host.sources.grantsFile, "utf8");
    const filler = `# ${"x".repeat(256 * 1024)}\n`;
    writeFileSync(host.sources.grantsFile, `${filler}${text}`);
    expect(denial()).toContain("too large");
  });

  const unknownKeys: [string, (doc: GrantsDoc) => void][] = [
    [
      "the file",
      (doc) => {
        doc.extra = 1;
      },
    ],
    [
      "a repository",
      (doc) => {
        repository(doc).extra = 1;
      },
    ],
    [
      "an instance",
      (doc) => {
        instance(doc).extra = 1;
      },
    ],
    [
      "its limits",
      (doc) => {
        instance(doc).limits = { extra: 1 };
      },
    ],
    [
      "a profile",
      (doc) => {
        profile(doc).extra = 1;
      },
    ],
  ];
  test.each(unknownKeys)(
    "is denied for a key it does not know in %s",
    (_, edit) => {
      host.grant(edit);
      expect(denial()).toContain("extra");
    },
  );

  const malformed: [string, (doc: GrantsDoc) => void][] = [
    [
      "a short revision",
      (doc) => {
        repository(doc).revision = "0123abc";
      },
    ],
    [
      "an unquoted time",
      (doc) => {
        repository(doc).recorded_at = 5;
      },
    ],
    [
      "a time that is none",
      (doc) => {
        repository(doc).recorded_at = "now";
      },
    ],
    [
      "an unknown access",
      (doc) => {
        instance(doc).access = ["shell"];
      },
    ],
    [
      "a remote report",
      (doc) => {
        instance(doc).destination = "example.com";
      },
    ],
    [
      "an unknown effort",
      (doc) => {
        profile(doc).effort = "most";
      },
    ],
    [
      "an empty model",
      (doc) => {
        profile(doc).model = "";
      },
    ],
    [
      "a limit of nothing",
      (doc) => {
        instance(doc).limits = { judge_ms: null };
      },
    ],
    [
      "a limit of zero",
      (doc) => {
        instance(doc).limits = { judge_ms: 0 };
      },
    ],
    [
      "a limit over its ceiling",
      (doc) => {
        instance(doc).limits = {
          output_tokens: CEILINGS.outputTokens + 1,
        };
      },
    ],
    [
      "an error in an entry nobody asked for",
      (doc) => {
        doc.profiles.other = {
          account: "judge",
          model: MODEL,
          effort: "most",
          destination: "127.0.0.1",
        };
      },
    ],
  ];
  test.each(malformed)("is denied for %s", (_, edit) => {
    host.grant(edit);
    expect(denial()).not.toBe("granted");
  });
});

describe("the copy of the repository's provider list", () => {
  const recorded = (at: number) =>
    host.grant((doc) => {
      repository(doc).recorded_at = isoFromMs(at);
    });
  const NOW = 1_800_000_000_000;

  test("is good for seven days and never from the future", () => {
    host.sources.now = () => NOW;
    recorded(NOW - POLICY_MAX_AGE);
    expect(denial()).toBe("granted");
    recorded(NOW - POLICY_MAX_AGE - 1);
    expect(denial()).toContain("older than 7 days");
    recorded(NOW + 1);
    expect(denial()).toContain("future");
    host.grant((doc) => {
      repository(doc).recorded_at = "The day before";
    });
    expect(denial()).toContain("no instant");
  });

  test("denies a provider the repository does not allow, and a list it never gave", () => {
    host.grant((doc) => {
      repository(doc).allowed_providers = ["openai"];
    });
    expect(denial()).toContain("provider-not-allowed");
    host.grant((doc) => {
      repository(doc).allowed_providers = null;
    });
    expect(denial()).toContain("provider-not-allowed");
  });
});

describe("a request the host's grant does not cover", () => {
  test("is denied for another repository, instance or access", () => {
    const ask = (change: Partial<TestHost["request"]>) => {
      const read = currentAuthority(
        { ...host.request, ...change },
        host.sources,
      );
      return read.ok ? "granted" : read.failure.reason;
    };
    expect(ask({ repository: "example/other" })).toContain("example/other");
    expect(ask({ instance: "other" })).toContain("other");
    expect(ask({ repository: "constructor" })).toContain("constructor");
    expect(ask({ limits: { judgeMs: CEILINGS.judgeMs + 1 } })).toContain(
      "judgeMs",
    );
    expect(ask({ limits: { judgeMs: Number.NaN } })).toContain("judgeMs");
    expect(ask({})).toBe("granted");
  });

  test("is denied for a profile the file does not name", () => {
    host.grant((doc) => {
      instance(doc).profile = "other";
    });
    expect(denial()).toContain("other");
  });
});

describe("the machine file's account", () => {
  test("is denied when another user may write the file, or it is not a file of this user's", () => {
    for (const mode of [0o620, 0o602]) {
      chmodSync(host.sources.machineFile, mode);
      expect(denial()).toContain("writable by group or others");
    }
    chmodSync(host.sources.machineFile, 0o644);
    expect(denial()).toBe("granted");
    rmSync(host.sources.machineFile);
    mkdirSync(host.sources.machineFile);
    expect(denial()).toContain("not a regular file");
    if (process.getuid?.() === 0) return;
    rmSync(host.sources.machineFile, { recursive: true });
    symlinkSync("/etc/passwd", host.sources.machineFile);
    expect(denial()).toContain("not owned by this user");
  });

  const refused: [string, (entry: Record<string, unknown>) => void, string][] =
    [
      [
        "another name",
        (entry) => {
          entry.name = "other";
        },
        "judge",
      ],
      [
        "a flat-rate plan",
        (entry) => {
          entry.billing = "flat-rate";
          delete entry.spend_cap;
        },
        "worst case",
      ],
      ["no model list", (entry) => void delete entry.models, "price"],
      [
        "a model with no price",
        (entry) => {
          entry.models = [{ id: MODEL }];
        },
        "price",
      ],
      [
        "a model with a price of nothing",
        (entry) => {
          entry.models = [
            { id: MODEL, price: { input: "0", output: "20.00" } },
          ];
        },
        "price",
      ],
      [
        "a model spelled another way",
        (entry) => {
          entry.models = [
            {
              id: `anthropic/${MODEL}`,
              price: { input: "4.00", output: "20.00" },
            },
          ];
        },
        "price",
      ],
      [
        "a harness that speaks another protocol",
        (entry) => {
          entry.harness = "opencode";
          entry.provider = "openrouter";
          entry.base_url = "https://openrouter.ai/api/v1";
        },
        "protocol",
      ],
      [
        "a pair the routing table lacks",
        (entry) => {
          entry.provider = "openai";
          entry.base_url = "https://api.openai.com";
        },
        "not admitted",
      ],
    ];
  test.each(refused)("is denied for %s", (_, edit, reason) => {
    host.machine((doc) => edit(account(doc)));
    host.grant((doc) => {
      repository(doc).allowed_providers = ["anthropic", "openai", "openrouter"];
      profile(doc).destination = "127.0.0.1";
    });
    expect(denial()).toContain(reason);
  });

  test("holds built-in Codex OpenAI with an explicit base URL", () => {
    host.machine((doc) => {
      Object.assign(account(doc), {
        harness: "codex",
        provider: "openai",
        base_url: "https://api.openai.com",
      });
    });
    host.grant((doc) => {
      repository(doc).allowed_providers = ["openai"];
    });
    expect(denial()).toContain(
      "configured, not admitted: built-in Codex OpenAI with base_url",
    );
  });

  test("holds default-route Anthropic when Claude Code settings override its endpoint", () => {
    host.machine((doc) => {
      delete account(doc).base_url;
    });
    host.grant((doc) => {
      profile(doc).destination = "api.anthropic.com";
    });
    expect(denial()).toBe("granted");
    writeFileSync(
      join(host.dir, "account", "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      }),
    );
    const reason = denial();
    expect(reason).toContain(
      "configured, not admitted: settings.json env.ANTHROPIC_BASE_URL",
    );
    expect(reason).not.toContain("https://api.anthropic.com");
  });

  test("is denied when its endpoint is on another host than the approved one", () => {
    host.grant((doc) => {
      profile(doc).destination = "api.example.com";
    });
    expect(denial()).toContain("api.example.com");
  });

  test("a compatible endpoint is reached with a bearer token", () => {
    host.machine((doc) => {
      doc.provider_profiles = {
        example: {
          protocol: "anthropic-messages",
          credential_env: "ANTHROPIC_AUTH_TOKEN",
          allowed_hosts: ["127.0.0.1"],
        },
      };
      Object.assign(account(doc), {
        provider: "example",
        base_url: "http://127.0.0.1:9/api",
      });
    });
    host.grant((doc) => {
      repository(doc).allowed_providers = ["example"];
    });
    const read = authority();
    expect(read.ok ? "granted" : read.failure.reason).toBe("granted");
    expect(read.ok && read.value.route).toMatchObject({
      scheme: "bearer",
      url: "http://127.0.0.1:9/api/v1/messages",
    });
  });
});

describe("the binding", () => {
  test("is the same for the same route, whenever the policy copy was refreshed", () => {
    const before = binding();
    host.grant((doc) => {
      repository(doc).revision = "f".repeat(40);
      repository(doc).recorded_at = isoFromMs(host.sources.now() - 5_000);
    });
    expect(binding()).toBe(before);
  });

  const drifts: [
    string,
    (doc: GrantsDoc) => void,
    (entry: Record<string, unknown>) => void,
  ][] = [
    [
      "the effort",
      (doc) => {
        profile(doc).effort = "high";
      },
      () => undefined,
    ],
    [
      "the model",
      (doc) => {
        profile(doc).model = "example-model-2";
      },
      (entry) => {
        entry.models = [
          { id: "example-model-2", price: { input: "4.00", output: "20.00" } },
        ];
      },
    ],
    [
      "the limits",
      (doc) => {
        instance(doc).limits = { output_tokens: 3_999 };
      },
      () => undefined,
    ],
    [
      "the price",
      () => undefined,
      (entry) => {
        entry.models = [
          { id: MODEL, price: { input: "4.00", output: "20.01" } },
        ];
      },
    ],
    [
      "the base URL",
      () => undefined,
      (entry) => {
        entry.base_url = "http://127.0.0.1:10";
      },
    ],
    [
      "the credential reference",
      () => undefined,
      (entry) => {
        entry.credential = "op://example/other/credential";
      },
    ],
    [
      "the daily cap",
      () => undefined,
      (entry) => {
        entry.spend_cap = { daily: "5.01", timezone: "UTC" };
      },
    ],
    [
      "the cap's day",
      () => undefined,
      (entry) => {
        entry.spend_cap = {
          daily: "5.00",
          timezone: "Europe/Amsterdam",
        };
      },
    ],
    [
      "the cap of one launch",
      () => undefined,
      (entry) => {
        entry.spend_cap = {
          daily: "5.00",
          per_run: "1.00",
          timezone: "UTC",
        };
      },
    ],
  ];
  test.each(drifts)("changes with %s", (_, grants, machine) => {
    const before = binding();
    host.grant(grants);
    host.machine((doc) => machine(account(doc)));
    expect(binding()).not.toBe(before);
  });

  test("tells a run prepared with another one that its route drifted", () => {
    const before = binding();
    const now = () => {
      const read = preparedAuthority(host.request, host.sources, before);
      return read.ok ? "the same" : read.failure.code;
    };
    expect(now()).toBe("the same");
    host.grant((doc) => {
      profile(doc).effort = "high";
    });
    expect(now()).toBe("route-drift");
    rmSync(host.sources.grantsFile);
    expect(now()).toBe("denied");
  });
});
