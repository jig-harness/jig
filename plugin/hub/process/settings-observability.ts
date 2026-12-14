/**
 * The hub's optional observability settings: an OpenTelemetry collector
 * that receives its logs and metrics over OTLP, an external heartbeat
 * monitor, and one host's daily GitHub spend per repository that `health`
 * holds the hub's own spend against
 * ([design/control-plane.md § Observability](../../../design/control-plane.md#observability)).
 *
 * ```yaml
 * observability:
 *   collector:
 *     endpoint: https://otel.example.com   # /v1/logs and /v1/metrics are added
 *     headers: { authorization: "Bearer …" }
 *   monitor:
 *     url: https://heartbeat.example.com/ping/abc
 *   spend_baseline:                         # GitHub requests a day
 *     owner/name: 2400
 * ```
 *
 * Each is off when absent; no collector or monitor is needed to run a
 * hub. An address is one the governed transport sends to
 * (`shared/outbound/http.ts`): `https:` to a public host, or `http:` on
 * the loopback host, and the collector's with no credentials, query or
 * fragment in it, since its headers carry them. The settings file is the
 * hub user's alone, so a header's value or a monitor's address, which is
 * often its credential, sits there and nowhere else.
 */
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { httpAddress } from "../../shared/outbound/http.ts";
import { type Checked, invalid, section } from "./settings-sections.ts";

export interface CollectorSettings {
  /** The OTLP over HTTP base address. */
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ObservabilitySettings {
  readonly collector: CollectorSettings | null;
  readonly monitor: { readonly url: string } | null;
  /** One host's GitHub requests a day, per repository `owner/name`. */
  readonly spendBaseline: Readonly<Record<string, number>>;
}

/** No collector, no monitor, no baseline. */
export const NO_OBSERVABILITY: ObservabilitySettings = {
  collector: null,
  monitor: null,
  spendBaseline: {},
};

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** An address the governed transport sends to; never repeated in a reason. */
function address(value: unknown, where: string, file: string): Checked<URL> {
  if (typeof value !== "string" || value === "")
    return invalid(file, `${where} must be an address`);
  const url = httpAddress(value);
  return url.ok
    ? url
    : invalid(
        file,
        `${where} is not an address the hub sends to: ${url.failure.reason}`,
      );
}

const oneLineHeader = ([name, text]: [string, unknown]) =>
  HEADER_NAME.test(name) && typeof text === "string" && !/[\r\n]/.test(text);

function headers(
  value: unknown,
  file: string,
): Checked<Record<string, string>> {
  if (value === undefined || value === null) return ok({});
  if (!isMapping(value))
    return invalid(file, "observability.collector.headers must be a mapping");
  const entries = Object.entries(value);
  const bad = entries.find((entry) => !oneLineHeader(entry));
  return bad === undefined
    ? ok(Object.fromEntries(entries) as Record<string, string>)
    : invalid(
        file,
        `observability.collector.headers: ${HEADER_NAME.test(bad[0]) ? bad[0] : "a header"} must be a name with a one-line text value`,
      );
}

function collector(
  value: Record<string, unknown>,
  file: string,
): Checked<CollectorSettings | null> {
  if (Object.keys(value).length === 0) return ok(null);
  const url = address(value.endpoint, "observability.collector.endpoint", file);
  if (!url.ok) return url;
  const { username, password, search, hash } = url.value;
  if (username || password || search || hash)
    return invalid(
      file,
      "observability.collector.endpoint carries no credentials, query or fragment; put a credential in its headers",
    );
  const held = headers(value.headers, file);
  if (!held.ok) return held;
  return ok({
    endpoint: url.value.href.replace(/\/+$/, ""),
    headers: held.value,
  });
}

function monitor(
  value: Record<string, unknown>,
  file: string,
): Checked<{ url: string } | null> {
  if (Object.keys(value).length === 0) return ok(null);
  const url = address(value.url, "observability.monitor.url", file);
  return url.ok ? ok({ url: url.value.href }) : url;
}

const positive = (requests: unknown): requests is number =>
  typeof requests === "number" && Number.isFinite(requests) && requests > 0;

function baseline(
  value: Record<string, unknown>,
  file: string,
): Checked<Record<string, number>> {
  const entries = Object.entries(value);
  const bad = entries.find(
    ([repository, requests]) =>
      !REPOSITORY.test(repository) || !positive(requests),
  );
  if (bad !== undefined)
    return invalid(
      file,
      `observability.spend_baseline: ${REPOSITORY.test(bad[0]) ? bad[0] : "an entry"} must be owner/name with a positive number of requests a day`,
    );
  return ok(
    Object.fromEntries(
      entries.map(([repository, requests]) => [
        repository.toLowerCase(),
        requests as number,
      ]),
    ),
  );
}

/** The `observability` section of the settings `values` from `file`; all off when absent. */
export function parseObservability(
  values: Record<string, unknown>,
  file: string,
): Checked<ObservabilitySettings> {
  const where = "observability";
  const top = section(
    values,
    where,
    ["collector", "monitor", "spend_baseline"],
    file,
  );
  if (!top.ok) return top;
  const part = (key: string, known: readonly string[]) =>
    section(top.value, key, known, file, `${where}.${key}`);
  const sink = part("collector", ["endpoint", "headers"]);
  const sinkSettings = sink.ok ? collector(sink.value, file) : sink;
  if (!sinkSettings.ok) return sinkSettings;
  const watcher = part("monitor", ["url"]);
  const watcherSettings = watcher.ok ? monitor(watcher.value, file) : watcher;
  if (!watcherSettings.ok) return watcherSettings;
  const spend = top.value.spend_baseline;
  if (spend !== undefined && spend !== null && !isMapping(spend))
    return invalid(
      file,
      `${where}.spend_baseline must map owner/name to requests a day`,
    );
  const spent = baseline(isMapping(spend) ? spend : {}, file);
  if (!spent.ok) return spent;
  return ok({
    collector: sinkSettings.value,
    monitor: watcherSettings.value,
    spendBaseline: spent.value,
  });
}
