// Scope: Jig's mark and the icons, drawn as in the dashboard's design. Icon
// paths are Lucide's (lucide-react 1.66.0); license.third-party.txt carries its licence.
import { svg } from "./dom.ts";

const shield =
  "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z";

/** Each shape is a path, or a circle as "cx cy r". */
const shapes = {
  account: [[12, 8, 5], "M20 21a8 8 0 0 0-16 0"],
  arrow: ["M5 12h14", "m12 5 7 7-7 7"],
  back: ["m15 18-6-6 6-6"],
  below: ["M12 5v14", "m19 12-7 7-7-7"],
  branch: ["M15 6a9 9 0 0 0-9 9V3", [18, 6, 3], [6, 18, 3]],
  chart: ["M5 21v-6", "M12 21V3", "M19 21V9"],
  check: ["M20 6 9 17l-5-5"],
  checked: [shield, "m9 12 2 2 4-4"],
  clock: [[12, 12, 10], "M12 6v6h4"],
  close: ["M18 6 6 18", "m6 6 12 12"],
  dark: [
    "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401",
  ],
  down: ["m6 9 6 6 6-6"],
  filters: [
    "M10 5H3",
    "M12 19H3",
    "M14 3v4",
    "M16 17v4",
    "M21 12h-9",
    "M21 19h-5",
    "M21 5h-7",
    "M8 10v4",
    "M8 12H3",
  ],
  from: ["m15 10 5 5-5 5", "M4 4v7a4 4 0 0 0 4 4h12"],
  grip: [
    [9, 12, 1],
    [9, 5, 1],
    [9, 19, 1],
    [15, 12, 1],
    [15, 5, 1],
    [15, 19, 1],
  ],
  health: [
    "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2",
  ],
  inbox: [
    "M22 12h-6l-2 3h-4l-2-3H2",
    "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z",
  ],
  inspect: ["M7 7h10v10", "M7 17 17 7"],
  key: [
    "M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z",
    [16.5, 7.5, 0.5],
  ],
  light: [
    [12, 12, 4],
    "M12 2v2",
    "M12 20v2",
    "m4.93 4.93 1.41 1.41",
    "m17.66 17.66 1.41 1.41",
    "M2 12h2",
    "M20 12h2",
    "m6.34 17.66-1.41 1.41",
    "m19.07 4.93-1.41 1.41",
  ],
  merge: [[18, 18, 3], [6, 6, 3], "M6 21V9a9 9 0 0 0 9 9"],
  open: ["m9 18 6-6-6-6"],
  order: ["m3 16 4 4 4-4", "M7 20V4", "M11 4h10", "M11 8h7", "M11 12h4"],
  paused: [[12, 12, 10], "M10 15V9", "M14 15V9"],
  question: [
    "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
  ],
  queue: [
    "M11 5h10",
    "M11 12h10",
    "M11 19h10",
    "M4 4h1v5",
    "M4 9h2",
    "M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02",
  ],
  ready: [[12, 12, 10], "m16 9-5.5 5.5L8 12"],
  reset: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
  search: ["m21 21-4.34-4.34", [11, 11, 8]],
  sort: ["m21 16-4 4-4-4", "M17 20V4", "m3 8 4-4 4 4", "M7 4v16"],
  system: [
    "M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2",
    "M8 21h8",
    "M12 17v4",
  ],
  topics: [
    "M2 6h4",
    "M2 10h4",
    "M2 14h4",
    "M2 18h4",
    "M6 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2",
    "M16 2v20",
  ],
  up: ["m5 12 7-7 7 7", "M12 19V5"],
  warning: [shield, "M12 8v4", "M12 16h.01"],
  work: [
    "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z",
    "M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12",
    "M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17",
  ],
} as const satisfies Record<
  string,
  readonly (string | readonly [cx: number, cy: number, r: number])[]
>;
export type IconName = keyof typeof shapes;

/** Always beside text or in a control that has a name, so it has none. */
export function icon(name: IconName, size: number): SVGSVGElement {
  const node = svg("svg", {
    class: "icon",
    viewBox: "0 0 24 24",
    width: size,
    height: size,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 2,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
  for (const shape of shapes[name])
    node.append(
      typeof shape === "string"
        ? svg("path", { d: shape })
        : svg("circle", { cx: shape[0], cy: shape[1], r: shape[2] }),
    );
  return node;
}

/** Capitals in the icons' own line, each in a box of 8 by 12. */
const capitals = new Map(
  Object.entries({
    A: "M0 12 4 0l4 12M1.5 8h5",
    B: "M0 0v12h5a3.2 3.2 0 0 0 0-6.4H0h4.5a2.8 2.8 0 0 0 0-5.6z",
    C: "M8 2.5A4 4 0 0 0 0 4v4a4 4 0 0 0 8 1.5",
    D: "M0 0v12h3a5 5 0 0 0 5-5V5a5 5 0 0 0-5-5z",
    E: "M8 0H0v12h8M0 6h6",
    F: "M8 0H0v12M0 6h6",
    G: "M8 2.5A4 4 0 0 0 0 4v4a4 4 0 0 0 8 0V7H5",
    H: "M0 0v12M8 0v12M0 6h8",
    I: "M4 0v12M1 0h6M1 12h6",
    J: "M7 0v8.5a3.5 3.5 0 0 1-7 0",
    K: "M0 0v12M8 0 0 7M3 4.5 8 12",
    L: "M0 0v12h8",
    M: "M0 12V0l4 6 4-6v12",
    N: "M0 12V0l8 12V0",
    O: "M4 0a4 4 0 0 1 4 4v4a4 4 0 0 1-8 0V4a4 4 0 0 1 4-4z",
    P: "M0 12V0h4.5a3.4 3.4 0 0 1 0 6.8H0",
    Q: "M4 0a4 4 0 0 1 4 4v4a4 4 0 0 1-8 0V4a4 4 0 0 1 4-4zM5 9l3 3",
    R: "M0 12V0h4.5a3.4 3.4 0 0 1 0 6.8H0M4 6.8 8 12",
    S: "M8 2.5A3.5 3 0 0 0 4.5 0h-1a3 3 0 0 0 0 6h1a3 3 0 0 1 0 6h-1A3.5 3 0 0 1 0 9.5",
    T: "M0 0h8M4 0v12",
    U: "M0 0v8a4 4 0 0 0 8 0V0",
    V: "m0 0 4 12L8 0",
    W: "m0 0 2 12 2-8 2 8L8 0",
    X: "m0 0 8 12M8 0 0 12",
    Y: "m0 0 4 6 4-6M4 6v6",
    Z: "M0 0h8L0 12h8",
  }),
);

export const capital = (letter: string): string => capitals.get(letter) ?? "";

/** One or two capitals in a tile, for a provider. Drawn, so that they are no
 * words of the name beside it. */
export function letterMark(text: string): SVGSVGElement {
  const drawn = [...text.toUpperCase()].filter((c) => capitals.has(c));
  const node = svg("svg", {
    class: "provider-mark",
    viewBox: "0 0 30 24",
    width: 20,
    height: 16,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 2,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    "data-letters": drawn.join(""),
  });
  node.append(
    svg("rect", {
      x: 1,
      y: 1,
      width: 28,
      height: 22,
      rx: 5,
      "stroke-opacity": 0.4,
    }),
    ...drawn.map((c, index) =>
      svg("path", {
        d: capitals.get(c) ?? "",
        transform: `translate(${17 - drawn.length * 6 + index * 12} 6)`,
      }),
    ),
  );
  return node;
}

const letters = [
  "m18.67 26.33v4.99c0 0.23-0.19 0.41-0.42 0.41h-5.2c-0.6 0-1.07 0.42-1.07 0.99v5.21c0 0.29-0.22 0.51-0.51 0.51h-5.57c-0.25 0-0.43-0.18-0.43-0.43v-8.99c0-0.5 0.18-0.95 0.53-1.28l1.25-1.22c0.36-0.35 0.86-0.57 1.38-0.57h9.62c0.23 0 0.42 0.16 0.42 0.38z",
  "m21.03 26.33v4.99c0 0.23 0.19 0.41 0.42 0.41h5.16c0.6 0 1.09 0.42 1.09 0.99v5.15c0 0.32 0.23 0.57 0.55 0.57h5.55c0.24 0 0.41-0.15 0.41-0.39v-9.03c0-0.5-0.18-0.95-0.53-1.28l-1.25-1.22c-0.36-0.35-0.86-0.57-1.38-0.57h-9.6c-0.23 0-0.42 0.16-0.42 0.38z",
  "m18.67 53.29v-4.92c0-0.24-0.19-0.42-0.42-0.42h-5.17c-0.61 0-1.1-0.49-1.1-1.1v-5.07c0-0.26-0.2-0.44-0.45-0.44h-5.61c-0.25 0-0.45 0.18-0.45 0.44v8.76c0 0.52 0.21 1.02 0.58 1.39l1.2 1.18c0.38 0.37 0.93 0.6 1.48 0.6h9.52c0.23 0 0.42-0.19 0.42-0.42z",
  "m21.03 53.29v-4.92c0-0.24 0.19-0.42 0.42-0.42h5.16c0.62 0 1.11-0.46 1.11-1.07v-5.07c0-0.26 0.19-0.47 0.45-0.47h5.62c0.24 0 0.42 0.15 0.42 0.4v8.8c0 0.52-0.21 1.02-0.58 1.39l-1.2 1.21c-0.36 0.37-0.88 0.57-1.4 0.57h-9.58c-0.23 0-0.42-0.19-0.42-0.42z",
  "m46.76 28.42v13.57c0 1.79-0.9 2.6-1.98 2.6-1.11 0-1.76-0.79-1.69-2.1h-4.37c-0.38 3.82 1.57 6.48 5.9 6.48 4.23 0 7.14-2.52 7.14-6.73v-13.82h-5z",
  "m53.58 33.84h4.763v14.77h-4.763z",
  "m70.71 33.84v1.33c-0.95-1.13-2.39-1.75-4.07-1.75-3.88 0-6.79 3.06-6.79 7.34 0 4.57 3.32 7.51 6.98 7.51 1.61 0 3.02-0.64 3.85-1.58v1.13c0 1.87-1.54 3.17-3.14 3.17-1.31 0-2.35-0.69-2.65-1.55l-4.56 0.7c0.43 2.61 3.58 4.81 7.14 4.81 4.34 0 7.9-2.64 7.9-7.28v-13.83h-4.66zm-3.11 10.2c-1.8 0-3.12-1.45-3.12-3.28 0-1.85 1.37-3.21 3.12-3.21 1.73 0 3.16 1.36 3.16 3.21 0 1.86-1.4 3.28-3.16 3.28z",
];

/** Jig's mark and name. The text colour is the ink. */
export function logo(): SVGSVGElement {
  const node = svg("svg", {
    class: "logo",
    viewBox: "0 20.47 81 40.05",
    width: 90,
    height: 45,
    fill: "currentColor",
    "aria-hidden": "true",
  });
  node.append(
    ...letters.map((d) => svg("path", { d })),
    svg("circle", { cx: 55.86, cy: 29.63, r: 2.683 }),
    svg("rect", {
      class: "logo-core",
      x: 14.16,
      y: 34.07,
      width: 11.42,
      height: 11.52,
      rx: 0.6523,
    }),
  );
  return node;
}
