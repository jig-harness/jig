/**
 * The machine file's change-probe settings: `change_probe: true` and
 * `false` read as before; a map of service to a duration or a boolean is
 * read and validated, an unknown service named in the error; `probe_share`
 * defaults to a tenth and is refused outside (0, 1].
 */
import { describe, expect, it } from "bun:test";
import { parseMachineConfigText } from "../lib/machine-config.ts";
import { forgeProbeMs } from "../lib/probe-config.ts";

const read = (body: string) => parseMachineConfigText(body, "dispatch.yaml");

/** The probe settings `body` reads as, or the reason it is refused. */
function probes(body: string) {
  const config = read(body);
  if (!config.ok) return config.failure.reason;
  const { changeProbe, probeIntervals, probeShare } = config.value;
  return { changeProbe, probeIntervals, probeShare };
}

describe("change_probe", () => {
  it("reads true and false as before: every service at its default, or none", () => {
    const on = {
      changeProbe: true,
      probeIntervals: { forge: 60_000, linear: 60_000, jira: 300_000 },
      probeShare: 0.1,
    };
    expect(probes("repositories: []\n")).toEqual(on);
    expect(probes("change_probe: true\n")).toEqual(on);
    expect(probes("change_probe: false\n")).toEqual({
      changeProbe: false,
      probeIntervals: { forge: null, linear: null, jira: null },
      probeShare: 0.1,
    });
  });

  it("reads a map of service to duration, a service left out at its default", () => {
    expect(probes("change_probe:\n  forge: 2m\n  linear: false\n")).toEqual({
      changeProbe: true,
      probeIntervals: { forge: 120_000, linear: null, jira: 300_000 },
      probeShare: 0.1,
    });
    const off = probes("change_probe:\n  forge: false\n  jira: 10m\n");
    expect(off).toMatchObject({
      changeProbe: false,
      probeIntervals: { forge: null, linear: 60_000, jira: 600_000 },
    });
  });

  it("names an unknown service, and refuses a value that is not a duration", () => {
    expect(probes("change_probe:\n  gitlab: 1m\n")).toBe(
      "dispatch.yaml: change_probe names an unknown service: gitlab (known: forge, linear, jira)",
    );
    expect(probes("change_probe:\n  forge: soon\n")).toContain(
      "change_probe.forge must be a positive duration",
    );
    expect(probes("change_probe: [forge]\n")).toContain(
      "change_probe must be true, false or a map of service to interval",
    );
  });

  it("gives the forge's interval to a configuration written before the map", () => {
    expect(forgeProbeMs({ changeProbe: true })).toBe(60_000);
    expect(forgeProbeMs({ changeProbe: false })).toBeNull();
  });
});

describe("probe_share", () => {
  it("is a tenth unless the file says otherwise, above 0 and at most 1", () => {
    expect(probes("probe_share: 0.25\n")).toMatchObject({ probeShare: 0.25 });
    expect(probes("probe_share: 1\n")).toMatchObject({ probeShare: 1 });
    for (const bad of ["0", "1.5", "a lot"])
      expect(probes(`probe_share: ${bad}\n`)).toContain(
        "probe_share must be a number above 0 and at most 1",
      );
  });
});
