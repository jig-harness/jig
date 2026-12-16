/**
 * Hub health beside its enrolled hosts, shown on Running and surfaced as
 * banners when the hub is degraded/stale/red or an enrolled host is stale
 * ([design/control-plane.md § One view of every host](../../design/control-plane.md#one-view-of-every-host)).
 */
import {
  AlertTriangle,
  CheckCircle2,
  Clock as ClockIcon,
  Server,
  XCircle,
} from "lucide-react";
import type {
  HubHealth,
  LineHost,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { ago } from "./format.ts";
import { RepoIcon } from "./pr.tsx";
import { GutterFold } from "./gutter.tsx";
import type { Clock } from "./view.ts";

export interface HubBanner {
  key: string;
  title: string;
  body: string;
}

function HealthBadge({
  level,
  label,
}: {
  level: "green" | "degraded" | "stale" | "red";
  label?: string;
}) {
  const Icon =
    level === "green"
      ? CheckCircle2
      : level === "red"
        ? XCircle
        : level === "stale"
          ? ClockIcon
          : AlertTriangle;
  return (
    <span className={`chip hubState hubState-${level}`}>
      <Icon aria-hidden="true" className="ic" />
      {label ?? level}
    </span>
  );
}

/** Banners for a hub whose own health is not green or whose enrolled hosts are stale. */
export function hubBanners(
  line: LineSnapshot | null,
  clock: Clock,
): HubBanner[] {
  if (line === null) return [];
  const out: HubBanner[] = [];
  const health = line.hubHealth;
  if (health !== undefined && health.class !== "green") {
    const failingJobs = health.jobs
      .filter((j) => j.class !== "green" && j.class !== "running")
      .map((j) => `${j.job} (${j.class})`);
    const failingThresholds = health.thresholds
      .filter((t) => t.class !== "green")
      .map((t) => `${t.signal} (${t.class})`);
    const reasons = [...failingJobs, ...failingThresholds];
    out.push({
      key: `hub-health-${health.class}`,
      title: `Hub health is ${health.class}`,
      body:
        reasons.length > 0
          ? `Signals needing attention: ${reasons.join(", ")}.`
          : `Hub reported ${health.class} at ${ago(Date.parse(health.at), clock.nowMs)}.`,
    });
  }
  const staleHosts = (line.hosts ?? []).filter((h) => h.health === "stale");
  if (staleHosts.length > 0) {
    out.push({
      key: `hub-hosts-stale-${staleHosts.map((h) => h.host).join(",")}`,
      title:
        staleHosts.length === 1
          ? `Host ${staleHosts[0]?.name} is stale`
          : `${staleHosts.length} hosts are stale`,
      body: staleHosts
        .map((h) =>
          h.lastReportAt === null
            ? `${h.name}: no report yet`
            : `${h.name}: last reported ${ago(Date.parse(h.lastReportAt), clock.nowMs)}`,
        )
        .join(" · "),
    });
  }
  return out;
}

function HubDetails({
  health,
  clock,
  fleetResourcesVisible,
}: {
  health: HubHealth;
  clock: Clock;
  fleetResourcesVisible: boolean;
}) {
  return (
    <div className="hubDetails">
      {!fleetResourcesVisible || health.jobs.length === 0 ? null : (
        <div className="hubGroup">
          <h4 className="sm">Scheduled jobs</h4>
          <dl className="kv sm">
            {health.jobs.map((job) => (
              <div key={job.job} style={{ display: "contents" }}>
                <dt className="m">{job.job}</dt>
                <dd>
                  {job.class}
                  {job.lastRunAt === null
                    ? " · no run yet"
                    : ` · last ${ago(Date.parse(job.lastRunAt), clock.nowMs)}`}
                  {job.consecutiveFailures > 0
                    ? ` · ${job.consecutiveFailures} failed`
                    : ""}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {health.thresholds.length === 0 ? null : (
        <div className="hubGroup">
          <h4 className="sm">Thresholds</h4>
          <dl className="kv sm">
            {health.thresholds.map((t) => (
              <div key={t.signal} style={{ display: "contents" }}>
                <dt className="m">{t.signal}</dt>
                <dd>
                  {t.class}
                  {t.value === null ? " · no sample" : ` · ${t.value}`}
                  {t.detail ? ` (${t.detail})` : ""}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {fleetResourcesVisible ? (
        <div className="hubGroup sm mut">
          Change feed: {health.changes.wakeups} wake-ups ·{" "}
          {health.changes.cursorsExpired} expired cursors
        </div>
      ) : null}
    </div>
  );
}

function HostRow({ host, clock }: { host: LineHost; clock: Clock }) {
  const seen =
    host.lastReportAt === null
      ? "no report yet"
      : `reported ${ago(Date.parse(host.lastReportAt), clock.nowMs)}`;
  return (
    <li className="hubHostRow">
      <div className="hubHostHead">
        <span className="m hubHostName">
          <Server aria-hidden="true" className="ic" />
          {host.name}
        </span>
        <HealthBadge level={host.health} />
        {host.version === null ? null : (
          <span className="m sm mut">{host.version}</span>
        )}
        <span className="m sm mut end nowrap">{seen}</span>
      </div>
      {host.repositories.length === 0 ? null : (
        <div className="sm mut hubHostRepos">
          {host.repositories.map((repo, index) => (
            <span key={repo} className="hubHostRepo">
              {index === 0 ? null : ", "}
              <span className="repoName">
                <RepoIcon repo={repo} host={host.host} size={14} />
                <span>{repo}</span>
              </span>
            </span>
          ))}
        </div>
      )}
    </li>
  );
}

/** Hub health shown beside its enrolled hosts on the Running panel. */
export function HubHealthPanel({
  line,
  clock,
  fleetResourcesVisible: fleetOverride,
}: {
  line: LineSnapshot | null;
  clock: Clock;
  fleetResourcesVisible?: boolean | undefined;
}) {
  if (line === null) return null;
  const health = line.hubHealth;
  const hosts = line.hosts ?? [];
  const fleetResourcesVisible =
    fleetOverride !== undefined
      ? fleetOverride
      : line.health?.fleetResourcesVisible !== false;
  if (health === undefined && hosts.length === 0) return null;

  return (
    <section className="hubOverview" aria-label="Hub health and enrolled hosts">
      {health === undefined ? null : (
        <GutterFold
          className="hubFold"
          label="Hub health details"
          defaultOpen={health.class !== "green"}
          head={
            <div className="hubHead">
              <h3 className="sm">Hub health</h3>
              <HealthBadge level={health.class} />
              <span className="m sm mut end nowrap">
                checked {ago(Date.parse(health.at), clock.nowMs)}
              </span>
            </div>
          }
        >
          <HubDetails
            health={health}
            clock={clock}
            fleetResourcesVisible={fleetResourcesVisible}
          />
        </GutterFold>
      )}
      {hosts.length === 0 ? null : (
        <GutterFold
          className="hubFold"
          label="Enrolled hosts"
          defaultOpen
          head={
            <div className="hubHead">
              <h3 className="sm">Hosts · {hosts.length}</h3>
            </div>
          }
        >
          <ul className="hubHosts">
            {hosts.map((host) => (
              <HostRow key={host.host} host={host} clock={clock} />
            ))}
          </ul>
        </GutterFold>
      )}
    </section>
  );
}
