import type { Host, Scope } from "./shared";
type Sample = {
  host: Host;
  busy: number | null;
  slots: number | null;
  age: string;
  merges: number[];
};
const hosts: Sample[] = [
  {
    host: "Cedar",
    busy: 4,
    slots: 6,
    age: "14s",
    merges: [6, 5, 8, 7, 5, 2, 4, 4, 6, 5, 10, 7, 4, 9],
  },
  {
    host: "Elm",
    busy: 2,
    slots: 4,
    age: "8s",
    merges: [5, 3, 4, 4, 2, 3, 5, 3, 4, 3, 6, 5, 2, 5],
  },
  {
    host: "Pine",
    busy: null,
    slots: null,
    age: "32m",
    merges: [4, 3, 2, 4, 2, 5, 4, 4, 3, 5, 3, 4, 4, 2],
  },
];
export const sum = (values: number[]) => values.reduce((s, n) => s + n, 0);
export function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}
export function time(minutes: number) {
  const n = Math.round(minutes);
  return `${Math.floor(n / 60)}h ${n % 60}m`;
}
// One entry per agent slot, marking where each next host's group begins.
export function capacitySlots(
  reports: Pick<Sample, "host" | "busy" | "slots">[],
) {
  return reports
    .flatMap((h) =>
      Array.from({ length: h.slots ?? 0 }, (_, i) => ({
        key: h.host + i,
        host: h.host,
        used: (h.busy ?? 0) > i,
      })),
    )
    .map((slot, i, all) => ({
      ...slot,
      groupStart: i > 0 && all[i - 1].host !== slot.host,
    }));
}
// Synthetic history. Each host in the sample has a distinct set of merges.
export function healthData(scope: Scope, days: 7 | 14) {
  const reports = hosts.filter((h) => scope === "All" || h.host === scope);
  const included = reports.filter((h) => scope !== "All" || h.busy !== null);
  const current = reports.filter((h) => h.busy !== null);
  const series = Array.from({ length: days }, (_, k) => {
    const i = 14 - days + k;
    const records = included.flatMap((h) =>
      Array.from(
        { length: h.merges[i] },
        (_, j) =>
          70 + ((i * 73 + j * 59 + hosts.indexOf(h) * 17) % 199) + (i % 3) * 15,
      ),
    );
    const hours = sum(
      included.map((h) => h.merges[i] * 1.5 + ((i * 7 + hosts.indexOf(h)) % 6)),
    );
    const stalled = sum(
      included.map(
        (h) =>
          [1, 2, 3, 1, 1, 2, 0, 1, 1, 2, 3, 0, 2, 1][
            (i + hosts.indexOf(h)) % 14
          ],
      ),
    );
    return {
      day: i + 1,
      records,
      counts: included.map((h) => h.merges[i]),
      hours,
      stalled,
      cycle: median(records),
    };
  });
  const records = series.flatMap((d) => d.records);
  return {
    reports,
    included,
    series,
    total: records.length,
    cycle: median(records),
    hours: sum(series.map((d) => d.hours)),
    stalled: sum(series.map((d) => d.stalled)),
    busy: current.length ? sum(current.map((h) => h.busy ?? 0)) : null,
    slots: current.length ? sum(current.map((h) => h.slots ?? 0)) : null,
  };
}
