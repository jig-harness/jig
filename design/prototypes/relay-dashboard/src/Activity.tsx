import Picker from "./Picker";
import { useState } from "react";
import { ChartNoAxesColumn, ChevronDown } from "lucide-react";
import type { Scope, Host } from "./shared";

// Synthetic host.capacity reports. Pine has no current metrics.
const hosts = [
  {
    name: "Cedar",
    age: "14s",
    metrics: { attempts: [22, 4, 2], utilization: 76, median: 26 },
  },
  {
    name: "Elm",
    age: "8s",
    metrics: { attempts: [14, 2, 1], utilization: 58, median: 34 },
  },
  { name: "Pine", age: "32m", metrics: null },
] as const;
const outcomes = ["Completed", "Failed", "Aborted"];
const states = ["Done", "In progress", "Queued", "Blocked", "Cancelled"];
const colors = ["mint", "blue", "muted", "amber", "red"];
const attemptColors = ["mint", "red", "amber"];
// Distinct child counts in the loaded work.list pages, including unclaimed work.
type Group = Record<Host | "Unclaimed", number[]>;
const epics: Record<string, Group> = {
  "Account access": {
    Cedar: [7, 2, 1, 1, 0],
    Elm: [5, 1, 1, 0, 1],
    Pine: [1, 1, 0, 0, 0],
    Unclaimed: [0, 0, 1, 0, 0],
  },
  "Data import": {
    Cedar: [2, 1, 1, 0, 0],
    Elm: [1, 1, 1, 0, 0],
    Pine: [1, 0, 1, 1, 0],
    Unclaimed: [0, 0, 2, 0, 0],
  },
};
function sum(ns: readonly number[]) {
  return ns.reduce((a, b) => a + b, 0);
}
function keyItem(label: string, color: string, value?: number) {
  return (
    <span key={label}>
      <i style={{ background: `var(--${color})` }} />
      {label} {value !== undefined && <b>{value}</b>}
    </span>
  );
}
export default function Activity({ scope }: { scope: Scope }) {
  const [open, setOpen] = useState(false);
  const [metric, setMetric] = useState("Attempts");
  const [epic, setEpic] = useState("Account access");
  const rows = hosts.filter((h) => scope === "All" || h.name === scope);
  const attempts = metric === "Attempts";
  const values = rows.map((h) =>
    h.metrics
      ? attempts
        ? sum(h.metrics.attempts)
        : h.metrics.utilization
      : 0,
  );
  const peak = attempts ? Math.max(...values, 1) : 100;
  const counts = states.map((_, i) =>
    scope === "All"
      ? sum(Object.values(epics[epic]).map((row) => row[i]))
      : epics[epic][scope][i],
  );
  const partial = epic === "Data import";
  return (
    <section className="act" aria-label="Activity and epic progress">
      <button
        type="button"
        className="act-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ChartNoAxesColumn size={18} />
        Activity &amp; epic progress
        <ChevronDown size={16} />
      </button>
      <div className="act-panels" data-open={open}>
        <section>
          <div className="act-top">
            <h3>Last 24 hours</h3>
            <Picker
              aria-label="Host metric"
              value={metric}
              onChange={(e) => setMetric(e.target.value)}
            >
              <option>Attempts</option>
              <option>Slot use</option>
            </Picker>
          </div>
          <div className="act-chart" aria-live="polite">
            {rows.map(({ name, age, metrics }, i) => (
              <div className="act-row" key={name}>
                <b>{name}</b>
                {metrics ? (
                  <>
                    <div
                      className="act-track"
                      role="img"
                      aria-label={
                        attempts
                          ? outcomes
                              .map((o, j) => `${o} ${metrics.attempts[j]}`)
                              .join(", ")
                          : `Slot utilization ${metrics.utilization}%`
                      }
                    >
                      {(attempts
                        ? metrics.attempts
                        : [metrics.utilization]
                      ).map((v, j) => (
                        <i
                          key={j}
                          style={{
                            width: `${(v * 100) / peak}%`,
                            background:
                              "var(--" +
                              (attempts ? attemptColors[j] : "blue") +
                              ")",
                          }}
                        />
                      ))}
                    </div>
                    <strong>
                      {values[i]}
                      {!attempts && "%"}
                    </strong>
                    <span>
                      {attempts ? metrics.attempts.join(" / ") : `${age} ago`}
                    </span>
                  </>
                ) : (
                  <span className="act-stale">
                    Unavailable · last report {age} ago
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="act-key">
            {scope === "Pine"
              ? "No current report"
              : attempts
                ? outcomes.map((label, j) => keyItem(label, attemptColors[j]))
                : "Average slot utilization · last report"}
          </div>
          <details>
            <summary>Duration and reporting age</summary>
            <ul>
              {rows.map(({ name, age, metrics }) => (
                <li key={name}>
                  {name} ·{" "}
                  {metrics
                    ? `${metrics.median} min median attempt`
                    : "Duration unavailable"}{" "}
                  · reported {age} ago
                </li>
              ))}
            </ul>
          </details>
        </section>
        <section>
          <div className="act-top">
            <h3>Epic progress</h3>
            <Picker
              aria-label="Select epic"
              value={epic}
              onChange={(e) => setEpic(e.target.value)}
            >
              {Object.keys(epics).map((name) => (
                <option key={name}>{name}</option>
              ))}
            </Picker>
          </div>
          <div aria-live="polite">
            <div className="act-note">
              <strong>{sum(counts)}</strong>{" "}
              {partial ? <b>children loaded · partial</b> : "visible children"}{" "}
              <span>Closed in last 14 days included</span>
            </div>
            <div className="act-blocks" aria-hidden="true">
              {counts.map((n, j) =>
                Array.from({ length: n }, (_, i) => (
                  <i
                    key={`${j}-${i}`}
                    style={{ background: `var(--${colors[j]})` }}
                  />
                )),
              )}
            </div>
            <div className="act-key">
              {states.map((s, j) => keyItem(s, colors[j], counts[j]))}
            </div>
          </div>
          <details>
            <summary>Dependencies{partial && " · partial"}</summary>
            <ul>
              {scope !== "All" ? (
                <li>
                  Switch to All dispatches to see dependencies across hosts.
                </li>
              ) : partial ? (
                <>
                  <li>
                    Core #57 must finish before #483 can resume contact imports.
                  </li>
                  <li>
                    Core #65 must finish before #487 can explain skipped rows.
                  </li>
                  <li>
                    Other dependencies remain unknown until all pages load.
                  </li>
                </>
              ) : (
                <>
                  <li>
                    Core #79 must finish before #96 can migrate team roles.
                  </li>
                  <li>
                    Core #83 must finish before #99 can verify migrated
                    permissions.
                  </li>
                </>
              )}
            </ul>
          </details>
        </section>
      </div>
    </section>
  );
}
